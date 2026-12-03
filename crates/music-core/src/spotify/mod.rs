//! Importing playlists and liked songs from Spotify.
//!
//! Spotify only allows apps like this one in "Development Mode": the user
//! registers their own app on developer.spotify.com (whose owner must have
//! Premium) and gives us its Client ID. We log in with PKCE, keep the tokens
//! in a session file (`<app data>/spotify.json` on the desktop), and read
//! playlists and liked songs. Matching
//! and downloading happens in the frontend through the online module.

mod api;
mod auth;

use std::{
    path::PathBuf,
    sync::Mutex as StdMutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tokio::sync::{oneshot, Mutex};

use crate::storage::atomic_write;
pub use api::{SpotifyLibrary, SpotifyPlaylist, SpotifyTrack, SpotifyUser};
use api::{ApiItemWrapper, ApiPlaylist, ApiUser, Page, API_BASE};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Refresh this long before the access token actually expires.
const EXPIRY_MARGIN_SECS: u64 = 60;
const MAX_RATE_LIMIT_RETRIES: usize = 5;

/// Errors sent to the frontend as `{ kind, message }`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum SpotifyError {
    NotConnected,
    Cancelled,
    Auth(String),
    /// 403: in Development Mode this usually means the app owner lost
    /// Premium, or the user isn't on the app's allowlist.
    Forbidden(String),
    Network(String),
    Api(String),
}

impl From<reqwest::Error> for SpotifyError {
    fn from(error: reqwest::Error) -> Self {
        SpotifyError::Network(error.to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Session {
    client_id: String,
    access_token: String,
    refresh_token: String,
    /// Unix seconds.
    expires_at: u64,
    user: Option<SpotifyUser>,
}

/// A Spotify login, as handed from the device that made it to the server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyGrant {
    pub client_id: String,
    pub refresh_token: String,
    #[serde(default)]
    pub access_token: Option<String>,
    /// Seconds the access token stays valid.
    #[serde(default)]
    pub expires_in: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyStatus {
    connected: bool,
    client_id: Option<String>,
    user: Option<SpotifyUser>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TrackSource {
    Liked,
    Playlist { id: String },
}

/// A Spotify account connection: login, token refresh and reading the
/// user's playlists and liked songs.
pub struct SpotifyClient {
    http: reqwest::Client,
    path: PathBuf,
    session: Mutex<Option<Session>>,
    /// Cancels the login that's waiting for the browser, if any.
    pending_login: StdMutex<Option<oneshot::Sender<()>>>,
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn is_valid_client_id(client_id: &str) -> bool {
    client_id.len() == 32 && client_id.chars().all(|c| c.is_ascii_alphanumeric())
}

#[derive(Debug, Deserialize)]
struct ApiErrorBody {
    error: ApiErrorDetail,
}

#[derive(Debug, Deserialize)]
struct ApiErrorDetail {
    #[serde(default)]
    message: String,
}

impl SpotifyClient {
    /// Loads the session saved at `path`, if any; logins are saved there.
    pub fn new(path: PathBuf) -> Result<Self, String> {
        let session = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Session>(&bytes).ok());

        let http = crate::http::client_builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|error| error.to_string())?;

        Ok(Self {
            http,
            path,
            session: Mutex::new(session),
            pending_login: StdMutex::new(None),
        })
    }

    fn save(&self, session: Option<&Session>) -> Result<(), SpotifyError> {
        match session {
            Some(session) => {
                let bytes = serde_json::to_vec_pretty(session).map_err(|e| SpotifyError::Api(e.to_string()))?;
                atomic_write(&self.path, &bytes).map_err(SpotifyError::Api)
            }
            None => match std::fs::remove_file(&self.path) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(SpotifyError::Api(error.to_string())),
                _ => Ok(()),
            },
        }
    }

    /// A valid access token, refreshing it when it's (nearly) expired or
    /// when `force_refresh` is set after a 401.
    async fn access_token(&self, force_refresh: bool) -> Result<String, SpotifyError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(SpotifyError::NotConnected)?;

        if !force_refresh && session.expires_at > now_secs() + EXPIRY_MARGIN_SECS {
            return Ok(session.access_token.clone());
        }

        let refreshed = auth::request_token(
            &self.http,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", session.refresh_token.as_str()),
                ("client_id", session.client_id.as_str()),
            ],
        )
        .await;

        let token = match refreshed {
            Ok(token) => token,
            Err(SpotifyError::Auth(_)) => {
                // Refresh token revoked or the app deleted: log out.
                *guard = None;
                let _ = self.save(None);
                return Err(SpotifyError::Auth(
                    "Your Spotify login expired. Connect again to continue.".into(),
                ));
            }
            Err(error) => return Err(error),
        };

        session.access_token = token.access_token;
        session.expires_at = now_secs() + token.expires_in;
        if let Some(refresh_token) = token.refresh_token {
            session.refresh_token = refresh_token;
        }

        let access_token = session.access_token.clone();
        let snapshot = session.clone();
        drop(guard);

        self.save(Some(&snapshot))?;

        Ok(access_token)
    }

    async fn get_json<T: DeserializeOwned>(&self, url: &str) -> Result<T, SpotifyError> {
        let mut refreshed = false;
        let mut rate_limited = 0;

        loop {
            let token = self.access_token(false).await?;
            let response = self.http.get(url).bearer_auth(&token).send().await?;
            let status = response.status();

            if status.is_success() {
                return response
                    .json::<T>()
                    .await
                    .map_err(|error| SpotifyError::Api(format!("Unexpected Spotify response: {}", error)));
            }

            if status == reqwest::StatusCode::UNAUTHORIZED && !refreshed {
                refreshed = true;
                self.access_token(true).await?;
                continue;
            }

            if status == reqwest::StatusCode::TOO_MANY_REQUESTS && rate_limited < MAX_RATE_LIMIT_RETRIES {
                rate_limited += 1;
                let wait = response
                    .headers()
                    .get(reqwest::header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.trim().parse::<u64>().ok())
                    .unwrap_or(2)
                    .clamp(1, 60);
                tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }

            let message = response
                .json::<ApiErrorBody>()
                .await
                .map(|body| body.error.message)
                .ok()
                .filter(|message| !message.is_empty())
                .unwrap_or_else(|| status.to_string());

            return Err(match status {
                reqwest::StatusCode::FORBIDDEN => SpotifyError::Forbidden(format!(
                    "Spotify refused the request ({}). The account that owns your Spotify developer app needs an active Premium subscription, and your Spotify account must be added under User Management in that app.",
                    message
                )),
                reqwest::StatusCode::TOO_MANY_REQUESTS => {
                    SpotifyError::Api("Spotify is rate limiting requests. Try again in a few minutes.".into())
                }
                _ => SpotifyError::Api(format!("Spotify returned an error: {}", message)),
            });
        }
    }

    /// Follows `next` links until the last page.
    async fn get_all<T: DeserializeOwned>(&self, first: String) -> Result<Vec<T>, SpotifyError> {
        let mut items = Vec::new();
        let mut url = Some(first);

        while let Some(current) = url {
            let page: Page<T> = self.get_json(&current).await?;
            items.extend(page.items);
            url = page.next.filter(|next| next.starts_with(API_BASE));
        }

        Ok(items)
    }

    async fn current_user_id(&self) -> Result<String, SpotifyError> {
        if let Some(user) = self.session.lock().await.as_ref().and_then(|s| s.user.clone()) {
            return Ok(user.id);
        }

        let me: ApiUser = self.get_json(&format!("{}/me", API_BASE)).await?;
        Ok(me.id)
    }
}

impl SpotifyClient {
    pub async fn status(&self) -> Result<SpotifyStatus, SpotifyError> {
        let session = self.session.lock().await;

        Ok(SpotifyStatus {
            connected: session.is_some(),
            client_id: session.as_ref().map(|s| s.client_id.clone()),
            user: session.as_ref().and_then(|s| s.user.clone()),
        })
    }

    /// Opens the Spotify login in the browser with `open_url`, waits (up to
    /// 5 minutes) for the user to approve, and returns the tokens without
    /// keeping them. For handing a login to another client (the server);
    /// [`Self::connect`] logs this client in.
    pub async fn authorize(
        &self,
        client_id: String,
        open_url: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<SpotifyGrant, SpotifyError> {
        let client_id = client_id.trim().to_string();

        if !is_valid_client_id(&client_id) {
            return Err(SpotifyError::Auth(
                "That doesn't look like a Client ID. It's the 32-character code on your app's Settings page in the Spotify developer dashboard.".into(),
            ));
        }

        let (cancel_tx, cancel_rx) = oneshot::channel();

        if let Some(previous) = self.pending_login.lock().unwrap().replace(cancel_tx) {
            let _ = previous.send(());
        }

        let result: Result<SpotifyGrant, SpotifyError> = async {
            let listener = auth::bind_callback().await?;
            let pkce = auth::pkce();
            let login_state = uuid::Uuid::new_v4().simple().to_string();
            let url = auth::authorize_url(&client_id, &pkce.challenge, &login_state);

            open_url(&url).map_err(|error| SpotifyError::Auth(format!("Couldn't open the browser: {}", error)))?;

            let code = auth::wait_for_code(listener, &login_state, cancel_rx).await?;

            let token = auth::request_token(
                &self.http,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", code.as_str()),
                    ("redirect_uri", auth::REDIRECT_URI),
                    ("client_id", client_id.as_str()),
                    ("code_verifier", pkce.verifier.as_str()),
                ],
            )
            .await?;

            let refresh_token = token
                .refresh_token
                .ok_or_else(|| SpotifyError::Auth("Spotify didn't return a refresh token.".into()))?;

            Ok(SpotifyGrant {
                client_id: client_id.clone(),
                refresh_token,
                access_token: Some(token.access_token),
                expires_in: Some(token.expires_in),
            })
        }
        .await;

        self.pending_login.lock().unwrap().take();
        result
    }

    /// Logs this client in through the browser (see [`Self::authorize`])
    /// and keeps the session. Returns the connected account.
    pub async fn connect(
        &self,
        client_id: String,
        open_url: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<SpotifyUser, SpotifyError> {
        let grant = self.authorize(client_id, open_url).await?;
        self.adopt(grant).await
    }

    /// Takes over a login made elsewhere (by a device, for the server) and
    /// keeps it. Without an access token, one is fetched with the refresh
    /// token. Returns the connected account.
    pub async fn adopt(&self, grant: SpotifyGrant) -> Result<SpotifyUser, SpotifyError> {
        let client_id = grant.client_id.trim().to_string();

        if !is_valid_client_id(&client_id) {
            return Err(SpotifyError::Auth("Invalid Spotify Client ID.".into()));
        }

        let (access_token, expires_at) = match (grant.access_token, grant.expires_in) {
            (Some(token), Some(expires_in)) => (token, now_secs() + expires_in),
            // Expired at once: the first request refreshes it.
            _ => (String::new(), 0),
        };

        *self.session.lock().await = Some(Session {
            client_id,
            access_token,
            refresh_token: grant.refresh_token,
            expires_at,
            user: None,
        });

        let me: ApiUser = match self.get_json(&format!("{}/me", API_BASE)).await {
            Ok(me) => me,
            Err(error) => {
                *self.session.lock().await = None;
                return Err(match error {
                    SpotifyError::Auth(_) => SpotifyError::Auth(
                        "Spotify didn't accept this login. Connect again; if it keeps failing, check the Client ID.".into(),
                    ),
                    other => other,
                });
            }
        };

        let user = SpotifyUser { id: me.id, display_name: me.display_name };

        let snapshot = {
            let mut session = self.session.lock().await;
            let session = session.as_mut().ok_or(SpotifyError::NotConnected)?;
            session.user = Some(user.clone());
            session.clone()
        };

        self.save(Some(&snapshot))?;

        Ok(user)
    }

    /// Stops waiting for a login started with [`Self::connect`].
    pub fn cancel_connect(&self) {
        if let Some(cancel) = self.pending_login.lock().unwrap().take() {
            let _ = cancel.send(());
        }
    }

    pub async fn disconnect(&self) -> Result<(), SpotifyError> {
        *self.session.lock().await = None;
        self.save(None)
    }

    /// The user's playlists and the number of liked songs.
    pub async fn library(&self) -> Result<SpotifyLibrary, SpotifyError> {
        let me = self.current_user_id().await?;

        let playlists: Vec<SpotifyPlaylist> = self
            .get_all::<ApiPlaylist>(format!("{}/me/playlists?limit=50", API_BASE))
            .await?
            .into_iter()
            .map(|playlist| api::to_playlist(playlist, &me))
            .collect();

        let liked: Page<serde_json::Value> = self.get_json(&format!("{}/me/tracks?limit=1", API_BASE)).await?;

        Ok(SpotifyLibrary { liked_count: liked.total.unwrap_or(0), playlists })
    }

    /// Every track of the liked songs or of one playlist, in Spotify's order.
    pub async fn tracks(
        &self,
        source: TrackSource,
    ) -> Result<Vec<SpotifyTrack>, SpotifyError> {
        let url = match source {
            TrackSource::Liked => format!("{}/me/tracks?limit=50", API_BASE),
            TrackSource::Playlist { id } => {
                if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
                    return Err(SpotifyError::Api("Invalid playlist id".into()));
                }
                format!("{}/playlists/{}/items?limit=50", API_BASE, id)
            }
        };

        Ok(self
            .get_all::<ApiItemWrapper>(url)
            .await?
            .into_iter()
            .filter_map(api::to_track)
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_client_ids() {
        assert!(is_valid_client_id("0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_client_id("0123456789abcdef"));
        assert!(!is_valid_client_id("0123456789abcdef0123456789abcde/"));
    }
}
