//! Text normalization shared by MusicBrainz ranking and YouTube matching.

use unicode_normalization::UnicodeNormalization;

/// Accents on Latin, Greek and Cyrillic letters. Other combining marks are
/// part of the letter (Japanese dakuten: ド is not ト), so they're kept.
fn is_accent(c: char) -> bool {
    ('\u{0300}'..='\u{036F}').contains(&c)
}

/// Lowercase, strip accents and collapse everything that isn't a letter or
/// digit into single spaces, so "Tití Me Preguntó", "titi me pregunto" and
/// "AC/DC" vs "ac dc" compare equal.
pub fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;

    // Decompose to split accents off, drop them, then recompose whatever is
    // left (kana with dakuten, Hangul syllables).
    for c in text.nfkd().filter(|c| !is_accent(*c)).nfc() {
        if c.is_alphanumeric() {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.extend(c.to_lowercase());
        } else {
            pending_space = true;
        }
    }

    out
}

/// The normalized words of `text`.
pub fn words(text: &str) -> Vec<String> {
    normalize(text).split(' ').filter(|w| !w.is_empty()).map(String::from).collect()
}

/// Fraction of `needle`'s words that appear as whole words in `haystack`.
/// An empty needle counts as fully matched.
pub fn word_coverage(needle: &str, haystack: &str) -> f64 {
    let needle = words(needle);

    if needle.is_empty() {
        return 1.0;
    }

    let haystack = words(haystack);
    let hits = needle.iter().filter(|w| haystack.contains(w)).count();

    hits as f64 / needle.len() as f64
}

/// Words that mark a recording or video as something other than the studio
/// version. Matched as whole normalized words or word pairs.
const VARIANT_MARKERS: &[&str] = &[
    "live", "demo", "karaoke", "instrumental", "acapella", "a cappella", "remix",
    "cover", "sped up", "slowed", "nightcore", "8d", "reaction",
];

/// The variant markers present in `text`.
pub fn variant_markers(text: &str) -> Vec<&'static str> {
    let normalized = format!(" {} ", normalize(text));

    VARIANT_MARKERS
        .iter()
        .copied()
        .filter(|marker| normalized.contains(&format!(" {} ", marker)))
        .collect()
}

/// Markers in `candidate` that `reference` doesn't also have, e.g. a "live"
/// video when the user asked for the studio recording.
pub fn unexpected_markers(candidate: &str, reference: &str) -> Vec<&'static str> {
    let allowed = variant_markers(reference);

    variant_markers(candidate)
        .into_iter()
        .filter(|marker| !allowed.contains(marker))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_accents_case_and_punctuation() {
        assert_eq!(normalize("Tití Me Preguntó"), "titi me pregunto");
        assert_eq!(normalize("AC/DC"), "ac dc");
        assert_eq!(normalize("  HUMBLE.  "), "humble");
        assert_eq!(normalize("Sigur Rós – Hoppípolla"), "sigur ros hoppipolla");
        assert_eq!(normalize("アイドル"), "アイドル");
        assert_eq!(normalize("방탄소년단"), "방탄소년단");
        // Folds like an accent (й → и). Fine for matching: both sides fold.
        assert_eq!(normalize("Мумий Тролль"), "мумии тролль");
    }

    #[test]
    fn coverage_counts_whole_words() {
        assert_eq!(word_coverage("beyonce halo", "Halo Beyoncé"), 1.0);
        assert_eq!(word_coverage("beyonce halo", "Diva Beyoncé"), 0.5);
        assert_eq!(word_coverage("lucky", "Get Luckyyy"), 0.0);
    }

    #[test]
    fn markers_respect_the_reference() {
        assert_eq!(unexpected_markers("Creep (Live at Glastonbury)", "Creep"), vec!["live"]);
        assert!(unexpected_markers("Old Town Road (Remix)", "Old Town Road (remix)").is_empty());
        assert_eq!(unexpected_markers("Espresso (Sped Up)", "Espresso"), vec!["sped up"]);
        // "live" inside another word is not a marker.
        assert!(variant_markers("Oliver Tree - Alive").is_empty());
    }
}
