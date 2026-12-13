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
//!
//! `natord` was **not** a drop-in replacement for the hand-written comparator
//! this module used to carry, and any future swap faces the same traps: the
//! tie-breaker (`natord::compare(..).then_with(|| a.cmp(b))`) is what restores
//! a total order, and `natord`'s tie-break between equal numbers (`"2"` sorts
//! *after* `"02"`) is the reverse of the old `compare_numeric`'s. The tests at
//! the bottom assert the properties callers rely on — no two distinct names
//! comparing `Equal`, antisymmetry, transitivity — so a swap that breaks one
//! fails here rather than as a list that reshuffles between runs.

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

    /// The module docs used to describe a hand-written comparator
    /// (`compare_numeric`) that skipped *only* runs of ASCII digits. The
    /// implementation is now `natord` plus the tie-breaker, and `natord`
    /// tokenizes differently in ways that are hard to see from a handful of
    /// path-shaped examples — which is exactly how a "drop-in" swap goes wrong
    /// (DEV-101). These pin the behavioural properties the callers rely on,
    /// whatever the implementation.
    #[test]
    fn every_distinct_pair_compares_unequal_both_ways() {
        // A total order over distinct names is the property that matters most:
        // `sort_by` with an `Equal` for distinct inputs is not a stable,
        // reproducible ordering. Compare every pair in both directions, plus
        // `Ordering::Equal` exactly when the strings are equal.
        let names = [
            "a", "a b", "ab", "a1", "a01", "a001", "a2", "a 2", "a10", "a", "B", "b", "b.txt",
            "a.txt", "10", "9", "010", "x-1.2.3", "x-1.10.1", "", "-", "_", ".hidden",
        ];
        for a in names {
            for b in names {
                let ab = compare(a, b);
                let ba = compare(b, a);
                assert_eq!(
                    ab == Ordering::Equal,
                    a == b,
                    "{a:?} vs {b:?} compared {ab:?} — distinct names must never be Equal"
                );
                // Antisymmetry: whichever way round, the answer flips.
                assert_eq!(
                    ab.reverse(),
                    ba,
                    "{a:?} vs {b:?}: {ab:?} then {ba:?} is not antisymmetric"
                );
            }
        }
    }

    #[test]
    fn every_distinct_triple_sorts_consistently() {
        // Transitivity over a small alphabet of the shapes that trip
        // comparators up (digit runs with leading zeros, separators, case).
        let names = [
            "a", "a0", "a00", "a1", "a01", "a2", "a10", "ab", "a b", "A", "a",
        ];
        for a in names {
            for b in names {
                for c in names {
                    if compare(a, b) == Ordering::Less && compare(b, c) == Ordering::Less {
                        assert_eq!(
                            compare(a, c),
                            Ordering::Less,
                            "{a:?} < {b:?} < {c:?} but {a:?} vs {c:?} is {:?}",
                            compare(a, c)
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn semver_shaped_names_sort_by_each_number() {
        // A checklist version — the case a digit-run comparator is for, and
        // where leading zeros / separators change the tokenization.
        assert_eq!(
            sorted(vec!["v1.10.0", "v1.9.0", "v1.9.10", "v1.9.2", "v2.0.0"]),
            vec!["v1.9.0", "v1.9.2", "v1.9.10", "v1.10.0", "v2.0.0"]
        );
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
