//! Fractional positions: strings that sort in playlist order, where a new
//! one can always be made between any two others. Adding or moving a song
//! gives that one entry a new key instead of renumbering the rest, so two
//! devices reordering the same playlist offline both keep their moves.
//!
//! Keys are base-62 fractions (`0-9A-Za-z`, in ASCII order) with no
//! trailing `0`, compared as plain strings.

const DIGITS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE: usize = DIGITS.len();

fn digit_value(byte: u8) -> usize {
    DIGITS.iter().position(|&d| d == byte).unwrap_or(0)
}

/// Whether `key` is a usable position (non-empty, base 62, no trailing 0).
pub fn is_valid(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 256
        && key.bytes().all(|b| DIGITS.contains(&b))
        && !key.ends_with('0')
}

/// A key strictly between `a` and `b` (`None` meaning the start or the end
/// of the list). `a` must sort before `b` when both are given.
pub fn between(a: Option<&str>, b: Option<&str>) -> String {
    let a = a.unwrap_or("").as_bytes();
    let b = b.map(str::as_bytes);
    debug_assert!(b.is_none_or(|b| a < b), "positions out of order");

    String::from_utf8(midpoint(a, b)).expect("digits are ASCII")
}

/// `n` keys in order after `after` (or from the start).
pub fn after_n(after: Option<&str>, n: usize) -> Vec<String> {
    let mut keys = Vec::with_capacity(n);
    let mut last = after.map(str::to_string);

    for _ in 0..n {
        let key = between(last.as_deref(), None);
        last = Some(key.clone());
        keys.push(key);
    }

    keys
}

fn midpoint(a: &[u8], b: Option<&[u8]>) -> Vec<u8> {
    if let Some(b) = b {
        // Shared leading digits (a's missing ones count as 0) stay as they are.
        let mut n = 0;
        while n < b.len() && a.get(n).copied().unwrap_or(b'0') == b[n] {
            n += 1;
        }

        if n > 0 {
            let mut out = b[..n].to_vec();
            out.extend(midpoint(a.get(n..).unwrap_or(&[]), Some(&b[n..])));
            return out;
        }
    }

    let low = a.first().map_or(0, |&d| digit_value(d));
    let high = b.map_or(BASE, |b| digit_value(b[0]));

    if high - low > 1 {
        return vec![DIGITS[(low + high) / 2]];
    }

    // Adjacent first digits: b's first digit alone is between when b goes on.
    if let Some(b) = b {
        if b.len() > 1 {
            return vec![b[0]];
        }
    }

    let mut out = vec![DIGITS[low]];
    out.extend(midpoint(a.get(1..).unwrap_or(&[]), None));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(a: Option<&str>, b: Option<&str>) -> String {
        let key = between(a, b);
        assert!(is_valid(&key), "{key:?} is not a valid key");
        if let Some(a) = a {
            assert!(a < key.as_str(), "{a:?} < {key:?}");
        }
        if let Some(b) = b {
            assert!(key.as_str() < b, "{key:?} < {b:?}");
        }
        key
    }

    #[test]
    fn between_anything() {
        check(None, None);
        check(Some("V"), None);
        check(None, Some("V"));
        check(Some("V"), Some("W"));
        check(Some("V"), Some("V1"));
        check(Some("z"), None);
        check(Some("zzz"), None);
        check(None, Some("01"));
        check(None, Some("001"));
        check(Some("1"), Some("2"));
        check(Some("A"), Some("A01"));
    }

    #[test]
    fn many_inserts_stay_ordered() {
        // Always inserting at the front, then always just after the first.
        let mut keys = vec![between(None, None)];

        for _ in 0..200 {
            let key = check(None, Some(&keys[0]));
            keys.insert(0, key);
        }

        for _ in 0..200 {
            let key = check(Some(&keys[0]), Some(&keys[1]));
            keys.insert(1, key);
        }

        let mut sorted = keys.clone();
        sorted.sort();
        assert_eq!(keys, sorted);

        let appended = after_n(keys.last().map(String::as_str), 500);
        assert!(appended.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(keys.last().unwrap() < &appended[0]);
    }
}
