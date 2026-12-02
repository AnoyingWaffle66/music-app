//! Spotify login with the Authorization Code + PKCE flow.
//!
//! No client secret is involved: the user registers their own Spotify app
//! and gives us its Client ID. Spotify redirects the browser to a loopback
//! address, where a one-shot HTTP listener picks up the code.

use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::Url;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::oneshot,
};
use uuid::Uuid;

use super::SpotifyError;

pub const REDIRECT_PORT: u16 = 43821;
pub const REDIRECT_URI: &str = "http://127.0.0.1:43821/callback";
const AUTHORIZE_URL: &str = "https://accounts.spotify.com/authorize";
pub const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
const SCOPES: &str = "playlist-read-private playlist-read-collaborative user-library-read";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

/// A 64-character verifier (uuids are random v4, hex is in the allowed set)
/// and its S256 challenge.
pub fn pkce() -> Pkce {
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = challenge_for(&verifier);

    Pkce { verifier, challenge }
}

pub fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub fn authorize_url(client_id: &str, challenge: &str, state: &str) -> String {
    Url::parse_with_params(
        AUTHORIZE_URL,
        &[
            ("client_id", client_id),
            ("response_type", "code"),
            ("redirect_uri", REDIRECT_URI),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge),
            ("scope", SCOPES),
            ("state", state),
        ],
    )
    .expect("static URL is valid")
    .to_string()
}

/// Binds the callback port, retrying briefly so a just-cancelled login has
/// time to release it.
pub async fn bind_callback() -> Result<TcpListener, SpotifyError> {
    let mut last_error = None;

    for _ in 0..10 {
        match TcpListener::bind(("127.0.0.1", REDIRECT_PORT)).await {
            Ok(listener) => return Ok(listener),
            Err(error) => {
                last_error = Some(error);
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }

    Err(SpotifyError::Auth(format!(
        "Couldn't listen on port {} for the Spotify login ({}). Close any other app using it and try again.",
        REDIRECT_PORT,
        last_error.map(|e| e.to_string()).unwrap_or_default()
    )))
}

/// Waits for Spotify's redirect and returns the authorization code.
pub async fn wait_for_code(
    listener: TcpListener,
    expected_state: &str,
    cancel: oneshot::Receiver<()>,
) -> Result<String, SpotifyError> {
    tokio::select! {
        result = accept_loop(&listener, expected_state) => result,
        _ = tokio::time::sleep(LOGIN_TIMEOUT) => Err(SpotifyError::Auth("The Spotify login timed out.".into())),
        _ = cancel => Err(SpotifyError::Cancelled),
    }
}

async fn accept_loop(listener: &TcpListener, expected_state: &str) -> Result<String, SpotifyError> {
    loop {
        let (mut socket, _) = listener
            .accept()
            .await
            .map_err(|error| SpotifyError::Auth(error.to_string()))?;

        let mut buffer = vec![0u8; 8192];
        let mut read = 0;

        // Only the request line matters; read until the headers end.
        while read < buffer.len() {
            match socket.read(&mut buffer[read..]).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    read += n;
                    if buffer[..read].windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
            }
        }

        let request = String::from_utf8_lossy(&buffer[..read]);
        let target = request
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .unwrap_or("");

        let Some(outcome) = parse_callback(target, expected_state) else {
            let _ = socket
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            continue;
        };

        let (title, body) = match &outcome {
            Ok(_) => ("Connected to Spotify", "You can close this tab and return to the music player."),
            Err(_) => ("Spotify login failed", "Return to the music player for details."),
        };

        let html = format!(
            "<!doctype html><meta charset=utf-8><title>{title}</title>\
             <body style=\"font-family:system-ui;background:#0a0a0a;color:#eee;display:grid;place-items:center;height:100vh;margin:0\">\
             <div style=\"text-align:center\"><h1>{title}</h1><p>{body}</p></div>"
        );
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = socket.write_all(response.as_bytes()).await;
        let _ = socket.shutdown().await;

        return outcome;
    }
}

/// None when `target` isn't the callback (e.g. /favicon.ico).
fn parse_callback(target: &str, expected_state: &str) -> Option<Result<String, SpotifyError>> {
    let url = Url::parse(&format!("http://127.0.0.1{}", target)).ok()?;

    if url.path() != "/callback" {
        return None;
    }

    let param = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };

    if param("state").as_deref() != Some(expected_state) {
        return Some(Err(SpotifyError::Auth("The Spotify login response didn't match; try again.".into())));
    }

    if let Some(error) = param("error") {
        let message = if error == "access_denied" {
            "Spotify access was denied.".to_string()
        } else {
            format!("Spotify login failed: {}", error)
        };
        return Some(Err(SpotifyError::Auth(message)));
    }

    Some(param("code").ok_or_else(|| SpotifyError::Auth("Spotify didn't return a login code.".into())))
}

#[derive(Debug, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub expires_in: u64,
    #[serde(default)]
    pub refresh_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenError {
    #[serde(default)]
    error: String,
    #[serde(default)]
    error_description: Option<String>,
}

pub async fn request_token(
    http: &reqwest::Client,
    form: &[(&str, &str)],
) -> Result<TokenResponse, SpotifyError> {
    let response = http.post(TOKEN_URL).form(form).send().await?;

    if response.status().is_success() {
        return response
            .json::<TokenResponse>()
            .await
            .map_err(|error| SpotifyError::Api(format!("Unexpected token response: {}", error)));
    }

    let status = response.status();
    let error = response.json::<TokenError>().await.ok();
    let detail = error
        .map(|e| e.error_description.unwrap_or(e.error))
        .unwrap_or_else(|| status.to_string());

    if detail.to_lowercase().contains("invalid_client") || detail.to_lowercase().contains("invalid client") {
        return Err(SpotifyError::Auth(
            "Spotify didn't recognise that Client ID. Check it in your Spotify developer dashboard.".into(),
        ));
    }

    Err(SpotifyError::Auth(format!("Spotify login failed: {}", detail)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_matches_rfc7636_example() {
        // RFC 7636 appendix B.
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifier_has_valid_length_and_charset() {
        let pkce = pkce();
        assert_eq!(pkce.verifier.len(), 64);
        assert!(pkce.verifier.chars().all(|c| c.is_ascii_alphanumeric()));
    }

    #[test]
    fn parses_callback() {
        assert!(parse_callback("/favicon.ico", "s").is_none());
        assert_eq!(parse_callback("/callback?code=abc&state=s", "s").unwrap().unwrap(), "abc");
        assert!(parse_callback("/callback?code=abc&state=x", "s").unwrap().is_err());
        assert!(parse_callback("/callback?error=access_denied&state=s", "s").unwrap().is_err());
    }
}
