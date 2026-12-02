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

/// Words that join artists and are written many ways ("and" / "&" / "+",
/// "feat." / "ft."), so a query doesn't have to match them.
const FILLER_WORDS: &[&str] = &["feat", "ft", "featuring", "and", "x", "vs"];

/// What `normalize` leaves of contraction endings ("don't" → "don t").
const CONTRACTION_FRAGMENTS: &[&str] = &["t", "s", "m", "ll", "re", "ve", "d"];

/// Shorter words must match exactly; one typo in them is a different word.
pub const FUZZY_MIN_CHARS: usize = 3;

pub fn is_filler(word: &str) -> bool {
    FILLER_WORDS.contains(&word)
}

/// The query words worth matching: normalized, without filler words or
/// contraction fragments.
pub fn significant_words(query: &str) -> Vec<String> {
    words(query)
        .into_iter()
        .filter(|w| !is_filler(w) && !CONTRACTION_FRAGMENTS.contains(&w.as_str()))
        .collect()
}

/// True when `a` becomes `b` with at most one insertion, deletion or
/// substitution.
pub fn within_one_edit(a: &str, b: &str) -> bool {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let (short, long) = if a.len() <= b.len() { (&a, &b) } else { (&b, &a) };

    if long.len() - short.len() > 1 {
        return false;
    }

    let prefix = short.iter().zip(long.iter()).take_while(|(x, y)| x == y).count();

    if prefix == short.len() {
        // Identical, or `long` has one extra char at the end.
        true
    } else if short.len() == long.len() {
        short[prefix + 1..] == long[prefix + 1..]
    } else {
        short[prefix..] == long[prefix + 1..]
    }
}

/// How badly `haystack` misses the `query_words` (from `significant_words`):
/// 1 per missing word, 0.25 per word matched only loosely. Loose matches
/// are a typo (one edit, words of 3+ letters) or, for the last word, a
/// prefix, since searches run while the user is still typing.
pub fn miss_score(query_words: &[String], haystack: &str) -> f64 {
    let haystack = words(haystack);
    let last = query_words.len().saturating_sub(1);

    query_words
        .iter()
        .enumerate()
        .map(|(i, word)| {
            if haystack.contains(word) {
                0.0
            } else if haystack.iter().any(|h| {
                (i == last && h.starts_with(word.as_str()))
                    || (word.chars().count() >= FUZZY_MIN_CHARS && within_one_edit(word, h))
            }) {
                0.25
            } else {
                1.0
            }
        })
        .sum()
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
    fn one_edit_distance() {
        assert!(within_one_edit("ovr", "over"));
        assert!(within_one_edit("over", "ovr"));
        assert!(within_one_edit("creep", "creap"));
        assert!(within_one_edit("creep", "creep"));
        assert!(within_one_edit("creep", "creeps"));
        assert!(!within_one_edit("creep", "crept s"));
        assert!(!within_one_edit("creep", "cheap"));
        assert!(!within_one_edit("ab", "abcd"));
    }

    #[test]
    fn significant_words_skip_filler_and_contractions() {
        assert_eq!(
            significant_words("Calvin Harris feat. Rihanna & I Don't"),
            vec!["calvin", "harris", "rihanna", "i", "don"]
        );
    }

    #[test]
    fn miss_score_tolerates_typos_and_unfinished_last_word() {
        let q = significant_words("dog days are ovr");
        assert_eq!(miss_score(&q, "Dog Days Are Over Florence + the Machine"), 0.25);

        let q = significant_words("red hot chili peppers under the brid");
        assert_eq!(miss_score(&q, "Under the Bridge Red Hot Chili Peppers"), 0.25);

        // Only the last word may be a prefix.
        let q = significant_words("brid under");
        assert_eq!(miss_score(&q, "Under the Bridge"), 1.0);

        let q = significant_words("aerosmith i don't want to miss a thing");
        assert_eq!(miss_score(&q, "I Don’t Want to Miss a Thing Aerosmith"), 0.0);

        let q = significant_words("radiohead creep");
        assert_eq!(miss_score(&q, "Lurgee Radiohead"), 1.0);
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
