//! Pairing a new device with a short code.
//!
//! A device already in the library shows a code; the new one types it. The
//! code is never sent: both run SPAKE2 with it, which gives them the same
//! key only if they used the same code, and an eavesdropper or a fake
//! device gets one guess per try (and tries are limited). Each side then
//! proves it has the key with a MAC over both device ids as it saw them in
//! TLS, so a device in the middle (which would show each side its own
//! certificate) is caught even if it passes the SPAKE2 messages along.

use std::time::{Duration, Instant};

use spake2::{Ed25519Group, Identity, Password, Spake2};

/// Easy to read aloud and type: no 0/O, 1/I/L (as the server's codes).
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH: usize = 8;
pub const CODE_TTL: Duration = Duration::from_secs(10 * 60);
/// Tries a code allows, right or wrong, before it's withdrawn.
pub const MAX_ATTEMPTS: u32 = 5;

const JOINER: &[u8] = b"music-peer joiner";
const MEMBER: &[u8] = b"music-peer member";

pub fn new_code() -> String {
    // 256 isn't a multiple of the alphabet's size: reject the top of the
    // range rather than favour the first letters.
    let limit = 256 - 256 % CODE_ALPHABET.len();
    let mut code = String::with_capacity(CODE_LENGTH);

    while code.len() < CODE_LENGTH {
        let mut byte = [0u8; 1];
        getrandom::fill(&mut byte).expect("the OS random number generator failed");
        if (byte[0] as usize) < limit {
            code.push(CODE_ALPHABET[byte[0] as usize % CODE_ALPHABET.len()] as char);
        }
    }

    code
}

/// `ABCD-EFGH`, for showing.
pub fn format_code(code: &str) -> String {
    format!("{}-{}", &code[..4], &code[4..])
}

/// What a person typed, as a code: case and separators don't matter.
pub fn normalize_code(input: &str) -> String {
    input.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

/// A code this device is showing.
pub struct Offer {
    pub code: String,
    pub expires: Instant,
    pub attempts_left: u32,
    /// The device that sent the first message, and the key agreed with it.
    pub pending: Option<Pending>,
}

pub struct Pending {
    pub device: String,
    pub name: String,
    pub key: [u8; 32],
}

impl Offer {
    pub fn new() -> Offer {
        Offer { code: new_code(), expires: Instant::now() + CODE_TTL, attempts_left: MAX_ATTEMPTS, pending: None }
    }

    pub fn usable(&self) -> bool {
        self.attempts_left > 0 && Instant::now() < self.expires
    }
}

impl Default for Offer {
    fn default() -> Self {
        Self::new()
    }
}

/// The joining side's first step: its message, and the state to finish with.
pub fn joiner_start(code: &str) -> (Spake2<Ed25519Group>, Vec<u8>) {
    Spake2::<Ed25519Group>::start_a(
        &Password::new(normalize_code(code).as_bytes()),
        &Identity::new(JOINER),
        &Identity::new(MEMBER),
    )
}

pub fn joiner_finish(state: Spake2<Ed25519Group>, member_message: &[u8]) -> Result<[u8; 32], String> {
    state
        .finish(member_message)
        .map(|key| derive(&key))
        .map_err(|_| "The other device sent a bad pairing message".to_string())
}

/// The member's answer to a joiner's message, and the agreed key.
pub fn member_respond(code: &str, joiner_message: &[u8]) -> Result<(Vec<u8>, [u8; 32]), String> {
    let (state, message) = Spake2::<Ed25519Group>::start_b(
        &Password::new(code.as_bytes()),
        &Identity::new(JOINER),
        &Identity::new(MEMBER),
    );
    let key = state.finish(joiner_message).map_err(|_| "Bad pairing message".to_string())?;
    Ok((message, derive(&key)))
}

fn derive(spake_key: &[u8]) -> [u8; 32] {
    blake3::derive_key("music-peer pairing v1", spake_key)
}

/// Proof that `role` ("joiner" or "member") has the key, tied to the two
/// devices' ids as that side saw them.
pub fn confirmation(key: &[u8; 32], role: &str, joiner: &str, member: &str) -> blake3::Hash {
    let mut hasher = blake3::Hasher::new_keyed(key);
    hasher.update(role.as_bytes());
    hasher.update(b"\0");
    hasher.update(joiner.as_bytes());
    hasher.update(b"\0");
    hasher.update(member.as_bytes());
    hasher.finalize()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_code_same_key() {
        let code = new_code();
        assert_eq!(code.len(), CODE_LENGTH);

        let (state, first) = joiner_start(&format_code(&code).to_lowercase());
        let (answer, member_key) = member_respond(&code, &first).unwrap();
        let joiner_key = joiner_finish(state, &answer).unwrap();
        assert_eq!(joiner_key, member_key);
        assert_eq!(confirmation(&joiner_key, "joiner", "a", "b"), confirmation(&member_key, "joiner", "a", "b"));
        assert_ne!(confirmation(&joiner_key, "joiner", "a", "b"), confirmation(&member_key, "joiner", "a", "x"));
    }

    #[test]
    fn wrong_code_different_key() {
        let (state, first) = joiner_start("AAAABBBB");
        let (answer, member_key) = member_respond("AAAABBBC", &first).unwrap();
        let joiner_key = joiner_finish(state, &answer).unwrap();
        assert_ne!(joiner_key, member_key);
    }
}
