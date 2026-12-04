use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use axum::{
    extract::{ConnectInfo, State},
    http::HeaderMap,
    Extension, Json,
};
use serde::{Deserialize, Serialize};

use crate::{
    auth::{self, CurrentDevice},
    db::Device,
    error::{ApiError, ApiResult},
    now_ms, AppState,
};

/// Wrong codes one address may send within [`FAILURE_WINDOW_MS`] before it
/// is refused for the rest of the window. Other addresses can still pair,
/// so one guesser can't stop everyone from pairing.
pub const MAX_FAILED_PER_CLIENT: usize = 20;
/// Wrong codes from all addresses together within the window before every
/// code is cancelled: caps guessing spread over many addresses. With 31^8
/// possible codes, this many guesses have about one chance in four billion.
pub const MAX_FAILED_TOTAL: usize = 200;
const FAILURE_WINDOW_MS: i64 = 10 * 60 * 1000;
/// Slows down each wrong guess (not in tests, which make many on purpose).
const FAILURE_DELAY: Duration = if cfg!(test) { Duration::ZERO } else { Duration::from_millis(300) };
const MAX_DEVICE_NAME_CHARS: usize = 64;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    code: String,
    device_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    device_id: String,
    /// Sent once; the server only keeps its hash.
    token: String,
    server_id: String,
    server_name: String,
}

pub fn check_device_name(name: &str) -> ApiResult<String> {
    let name = name.trim();

    if name.is_empty() || name.chars().count() > MAX_DEVICE_NAME_CHARS {
        return Err(ApiError::invalid(
            "deviceName",
            format!("Name this device (up to {} characters).", MAX_DEVICE_NAME_CHARS),
        ));
    }

    Ok(name.to_string())
}

/// Recent wrong pairing codes (Unix ms), by the address that sent them and
/// in all.
#[derive(Default)]
pub struct PairingFailures {
    by_client: HashMap<String, Vec<i64>>,
    total: Vec<i64>,
}

/// What a wrong code led to.
#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    WrongCode,
    /// This address sent too many; it waits.
    ClientLockedOut,
    /// Too many from everywhere: every code is cancelled.
    CodesCancelled,
}

impl PairingFailures {
    fn forget_old(&mut self, now: i64) {
        let recent = |at: &i64| now - at < FAILURE_WINDOW_MS;
        self.total.retain(recent);
        self.by_client.retain(|_, times| {
            times.retain(recent);
            !times.is_empty()
        });
    }

    /// Whether `client` must wait before trying again.
    fn locked_out(&mut self, client: &str, now: i64) -> bool {
        self.forget_old(now);
        self.by_client.get(client).is_some_and(|times| times.len() >= MAX_FAILED_PER_CLIENT)
    }

    fn record(&mut self, client: &str, now: i64) -> Verdict {
        self.forget_old(now);
        self.total.push(now);
        let times = self.by_client.entry(client.to_string()).or_default();
        times.push(now);

        if self.total.len() >= MAX_FAILED_TOTAL {
            *self = Self::default();
            Verdict::CodesCancelled
        } else if times.len() >= MAX_FAILED_PER_CLIENT {
            Verdict::ClientLockedOut
        } else {
            Verdict::WrongCode
        }
    }
}

/// Who is pairing, for counting wrong codes: the peer's address (behind a
/// proxy, the one it forwarded). IPv6 counts by /64, the block one machine
/// usually has to itself.
fn client_key(peer: Option<SocketAddr>, headers: &HeaderMap, behind_proxy: bool) -> String {
    // The last X-Forwarded-For entry is the one our proxy added; earlier
    // ones come from the client and can be made up.
    let forwarded = behind_proxy
        .then(|| headers.get("x-forwarded-for")?.to_str().ok()?.rsplit(',').next()?.trim().parse::<IpAddr>().ok())
        .flatten();

    match forwarded.or(peer.map(|peer| peer.ip())) {
        Some(IpAddr::V6(ip)) => match ip.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => {
                let s = ip.segments();
                format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
            }
        },
        Some(ip) => ip.to_string(),
        None => "unknown".into(),
    }
}

const LOCKED_OUT: &str = "Too many wrong codes from this device. Wait 10 minutes, then try again.";

/// Trades a pairing code for a device token.
pub async fn pair(
    State(state): State<Arc<AppState>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(request): Json<PairRequest>,
) -> ApiResult<Json<PairResponse>> {
    let name = check_device_name(&request.device_name)?;
    let code = auth::normalize_code(&request.code);
    let client = client_key(peer.map(|Extension(ConnectInfo(addr))| addr), &headers, state.config.behind_proxy);
    let now = now_ms();

    // Checked before the code, so a locked-out address learns nothing more.
    if state.pairing_failures.lock().unwrap_or_else(|p| p.into_inner()).locked_out(&client, now) {
        return Err(ApiError::RateLimited(LOCKED_OUT.into()));
    }

    if !state.db.take_pairing_code(&auth::hash_secret(&code), now)? {
        let verdict = state.pairing_failures.lock().unwrap_or_else(|p| p.into_inner()).record(&client, now);

        match verdict {
            Verdict::CodesCancelled => {
                state.db.clear_pairing_codes()?;
                eprintln!("Too many wrong pairing codes from many addresses: all pairing codes were cancelled.");
                return Err(ApiError::RateLimited(
                    "Too many wrong codes. All pairing codes were cancelled; get a new one from the server.".into(),
                ));
            }
            Verdict::ClientLockedOut => {
                eprintln!("Too many wrong pairing codes from {}: refused for 10 minutes.", client);
                return Err(ApiError::RateLimited(LOCKED_OUT.into()));
            }
            Verdict::WrongCode => {}
        }

        tokio::time::sleep(FAILURE_DELAY).await;
        return Err(ApiError::InvalidPairingCode);
    }

    let token = auth::new_token();
    let device = Device {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        created_at: now,
        last_seen_at: now,
    };

    state.db.add_device(&device, &auth::hash_secret(&token))?;
    println!("Paired a new device: {}", device.name);

    Ok(Json(PairResponse {
        device_id: device.id,
        token,
        server_id: state.server_id.clone(),
        server_name: state.config.name.clone(),
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCode {
    code: String,
    /// Unix ms.
    expires_at: i64,
}

/// A paired device makes a code so another device can pair.
pub async fn create_code(_device: CurrentDevice, State(state): State<Arc<AppState>>) -> ApiResult<Json<PairingCode>> {
    let (code, expires_at) = auth::create_pairing_code(&state)?;
    Ok(Json(PairingCode { code, expires_at }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clients_are_told_apart_by_address() {
        let peer = |s: &str| Some(s.parse::<SocketAddr>().unwrap());
        let none = HeaderMap::new();

        assert_eq!(client_key(peer("203.0.113.7:1"), &none, false), "203.0.113.7");
        assert_eq!(client_key(peer("[2001:db8:1:2:3:4:5:6]:1"), &none, false), "2001:db8:1:2::/64");
        assert_eq!(client_key(peer("[::ffff:203.0.113.7]:1"), &none, false), "203.0.113.7");
        assert_eq!(client_key(None, &none, false), "unknown");

        // Behind a proxy, the address it forwarded (its own, last entry).
        let mut forwarded = HeaderMap::new();
        forwarded.insert("x-forwarded-for", "6.6.6.6, 198.51.100.9".parse().unwrap());
        assert_eq!(client_key(peer("127.0.0.1:1"), &forwarded, true), "198.51.100.9");
        // Not behind one, the header is anyone's to write: ignored.
        assert_eq!(client_key(peer("127.0.0.1:1"), &forwarded, false), "127.0.0.1");
    }

    #[test]
    fn failures_age_out() {
        let mut failures = PairingFailures::default();
        for _ in 0..MAX_FAILED_PER_CLIENT - 1 {
            assert_eq!(failures.record("a", 0), Verdict::WrongCode);
        }
        assert_eq!(failures.record("a", 0), Verdict::ClientLockedOut);
        assert!(failures.locked_out("a", 1));
        assert!(!failures.locked_out("b", 1));
        assert!(!failures.locked_out("a", FAILURE_WINDOW_MS), "free again after the window");
    }
}
