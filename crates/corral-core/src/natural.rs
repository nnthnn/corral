//! Natural (numeric-aware) string ordering, so `icon-2.png` sorts before
//! `icon-10.png` instead of after it — the plain lexicographic order git and
//! a naive `sort` produce.
//!
//! Shared by the Changes pane (`git::branch_changes`) and the Files tab
//! (`files::list_dir`) so both list numbered files in numeric order.
//!
//! The numeric-aware comparison is `natord`'s; this module only adds the
//! tie-breaker that makes it a *total* order over file paths. `natord` skips
//! whitespace (so `"a b"` and `"ab"` compare `Equal`) and can report `Equal`
//! for distinct numeric spellings; here such inputs fall back to their raw
//! byte order, so two different names never compare `Equal` and `sort_by`
//! stays deterministic.

use std::cmp::Ordering;

/// Compare two strings with runs of digits compared as numbers:
/// `"icon-2.png"` < `"icon-10.png"`. Every other character compares by
/// `char` order (case-sensitive, matching git's own path ordering), so this
/// only changes the relative position of digit runs.
pub fn compare(a: &str, b: &str) -> Ordering {
    natord::compare(a, b).then_with(|| a.cmp(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sorted(mut items: Vec<&str>) -> Vec<&str> {
        items.sort_by(|a, b| compare(a, b));
        items
    }

    #[test]
    fn orders_digit_runs_numerically() {
        assert_eq!(
            sorted(vec![
                "assets/icon-128.png",
                "assets/icon-16.png",
                "assets/icon-24.png",
                "assets/icon-256.png",
                "assets/icon-32.png",
                "assets/icon-48.png",
                "assets/icon-512.png",
                "assets/icon-64.png",
            ]),
            vec![
                "assets/icon-16.png",
                "assets/icon-24.png",
                "assets/icon-32.png",
                "assets/icon-48.png",
                "assets/icon-64.png",
                "assets/icon-128.png",
                "assets/icon-256.png",
                "assets/icon-512.png",
            ]
        );
    }

    #[test]
    fn shorter_digit_run_sorts_first_within_the_same_prefix() {
        assert_eq!(compare("icon-2.png", "icon-10.png"), Ordering::Less);
        assert_eq!(compare("icon-10.png", "icon-2.png"), Ordering::Greater);
    }

    #[test]
    fn equal_values_with_different_spellings_stay_ordered() {
        // `natord` compares these by value and says Equal; the fallback to raw
        // byte order is what keeps them distinct, so `sort_by` over two such
        // names can't reorder them from run to run.
        assert_ne!(compare("a2", "a02"), Ordering::Equal);
        assert_ne!(compare("a02", "a2"), Ordering::Equal);
    }

    #[test]
    fn whitespace_is_not_skipped_into_equality() {
        // `natord` skips spaces, so both of these are Equal from it alone.
        // Distinct paths must never compare Equal (see the module docs).
        assert_eq!(compare("a b", "ab"), Ordering::Less);
        // Space sorts before `1` in raw byte order, so the spaced form is Less.
        assert_eq!(compare("x 1", "x1"), Ordering::Less);
    }

    #[test]
    fn equal_orders_are_a_total_order() {
        assert_eq!(compare("a", "a"), Ordering::Equal);
        assert_eq!(compare("a", "ab"), Ordering::Less);
        assert_eq!(compare("a0", "a0"), Ordering::Equal);
    }

    #[test]
    fn plain_alpha_and_case_order_are_preserved() {
        assert_eq!(
            sorted(vec!["b.txt", "a.txt", "c.txt"]),
            vec!["a.txt", "b.txt", "c.txt"]
        );
        // Case-sensitive, like git's path ordering (uppercase before lowercase).
        assert_eq!(compare("README.md", "assets/icon.svg"), Ordering::Less);
    }
}
