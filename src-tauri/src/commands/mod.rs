pub mod fonts;
pub mod linear;
pub mod project_settings;
pub mod projects;
pub mod provision;
pub mod pty_process;
pub mod run;
pub mod run_detect;
pub mod run_targets;
pub mod session;
pub mod settings;
pub mod system;
pub mod worktrees;

/// Every Tauri command surfaces errors as `String` (the IPC boundary has no
/// use for `corral_core::Error`'s typed variants), so this replaces the
/// `.map_err(|e| e.to_string())` repeated at nearly every call site.
pub(crate) trait StrErr<T> {
    fn str_err(self) -> Result<T, String>;
}

impl<T, E: std::fmt::Display> StrErr<T> for Result<T, E> {
    fn str_err(self) -> Result<T, String> {
        self.map_err(|e| e.to_string())
    }
}

/// Cap for PTY output retained in memory, shared by both Setup (provisioning)
/// and Run processes. These are one-shot/long-lived commands, so this is
/// generous, but it still bounds growth the way `session::Session`'s PTY
/// scrollback already does for `write_session` — before this existed, a long
/// or noisy command's buffer grew without limit. Raised well past the old
/// 2MB cap, which could silently drop the head of a verbose build's log on
/// reattach.
pub(crate) const MAX_PTY_OUTPUT_BUFFER: usize = 32 * 1024 * 1024;

/// Bounded byte buffer that retains the most recent `max_len` bytes. Shared
/// by `session::Session`'s PTY scrollback and the one-shot Run/Setup output
/// buffers — both keep "recent output" in memory so a UI panel can reattach
/// after navigating away and back.
///
/// Appending to a `Vec<u8>` and `drain(0..excess)`-ing the front is O(cap)
/// per chunk once the buffer is saturated, because `drain` memmoves the whole
/// tail; steady-state scrollback was therefore O(cap²). At the 32 MB
/// Run/Setup cap that was multiple seconds of pure `memmove` per 2,000
/// chunks, stalling the Run tab. Here the front is trimmed by advancing
/// `head`, and the dead prefix is compacted once it reaches a quarter of
/// `max_len`: a quarter-cap of appends then pays for one cap's worth of
/// `memmove`, so each appended byte moves a constant ~4 bytes in the
/// amortized sense, and `as_slice` stays one contiguous slice.
///
/// Trimming happens *before* appending (and the dead prefix is flushed in the
/// same call), so the backing `Vec`'s length stays within
/// `max_len + max_len/4` rather than transiently doubling. Its *capacity* is
/// less tidy: `Vec` grows by doubling the first time the length crosses
/// `max_len`, and an oversized single chunk can overshoot that point first, so
/// expect up to roughly `2 × max_len` plus a chunk that large — that's the
/// price of keeping the retained bytes contiguous.
pub(crate) struct CappedBuffer {
    bytes: Vec<u8>,
    /// Index of the first live byte in `bytes`; everything before it is dead.
    head: usize,
    max_len: usize,
}

impl CappedBuffer {
    pub(crate) fn new(max_len: usize) -> Self {
        assert!(
            max_len > 0,
            "CappedBuffer needs a nonzero cap to retain anything"
        );
        Self {
            bytes: Vec::new(),
            head: 0,
            max_len,
        }
    }

    /// Append `chunk`, dropping the oldest bytes so the live length never
    /// exceeds `max_len`. An oversized chunk keeps only its tail.
    pub(crate) fn push(&mut self, chunk: &[u8]) {
        let chunk = if chunk.len() > self.max_len {
            &chunk[chunk.len() - self.max_len..]
        } else {
            chunk
        };

        // Trim from the front *before* appending. Appending first would let
        // the backing `Vec` grow by a whole chunk past `max_len` before the
        // excess is dropped, and it is never shrunk again afterwards.
        let live = self.bytes.len() - self.head;
        if live + chunk.len() > self.max_len {
            self.head += live + chunk.len() - self.max_len;
        }

        // Compact once the dead prefix reaches a quarter of the cap. Moving
        // the live tail then costs at most a constant ~4 bytes per appended
        // byte, and bounds the prefix this buffer carries around at a quarter
        // cap (see the type's docs).
        if self.head >= self.max_len / 4 {
            self.bytes.drain(..self.head);
            self.head = 0;
        }

        self.bytes.extend_from_slice(chunk);
    }

    /// The retained bytes, oldest first.
    pub(crate) fn as_slice(&self) -> &[u8] {
        &self.bytes[self.head..]
    }

    /// A contiguous copy of the retained bytes, for serialized snapshots.
    pub(crate) fn to_vec(&self) -> Vec<u8> {
        self.as_slice().to_vec()
    }
}

/// Serde adapter that serializes `Vec<u8>` as a base64 string instead of
/// serde_json's default array-of-numbers. The default inflates a 4KB PTY
/// chunk into `104, 105, ...` (up to ~4x the bytes, and thousands of JSON
/// number tokens to parse per event); base64 is ~1.33x and the frontend
/// decodes it in a single `atob` pass. Used by the `-output` event payloads
/// (the high-frequency streaming path) and by `PtyProcessState.output`, whose
/// 32 MB cap would otherwise reach the webview as a ~4x-larger JSON array on
/// every Run/Setup panel mount. `Attach.buffer` still stays an array: it is
/// the agent PTY's scrollback, read once per attach, and no larger than the
/// session's configured limit.
pub(crate) mod base64_bytes {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use serde::Serializer;

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&STANDARD.encode(bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capped_buffer_keeps_the_most_recent_bytes_under_growing_chunks() {
        let mut buffer = CappedBuffer::new(8);
        buffer.push(b"hello ");
        buffer.push(b"world");
        assert_eq!(buffer.as_slice().len(), 8);
        assert_eq!(buffer.as_slice(), b"lo world");
    }

    #[test]
    fn capped_buffer_is_a_noop_below_the_cap() {
        let mut buffer = CappedBuffer::new(100);
        buffer.push(b"hi");
        assert_eq!(buffer.as_slice(), b"hi");
    }

    #[test]
    fn capped_buffer_keeps_only_the_tail_of_an_oversized_chunk() {
        let mut buffer = CappedBuffer::new(4);
        buffer.push(b"0123456789");
        assert_eq!(buffer.as_slice(), b"6789");
    }

    #[test]
    fn capped_buffer_stays_correct_through_repeated_compaction() {
        let expected = |a: u32, b: u32| {
            let mut bytes = a.to_be_bytes().to_vec();
            bytes.extend_from_slice(&b.to_be_bytes());
            bytes
        };

        let mut buffer = CappedBuffer::new(8);
        for i in 0..10_000u32 {
            buffer.push(&i.to_be_bytes());
        }
        assert_eq!(buffer.as_slice(), expected(9_998, 9_999).as_slice());

        // Appending after a compaction must keep shifting the oldest value
        // out rather than keeping a stale compacted prefix.
        buffer.push(&10_000u32.to_be_bytes());
        assert_eq!(buffer.as_slice(), expected(9_999, 10_000).as_slice());
    }

    #[test]
    fn capped_buffer_with_zero_capacity_keeps_nothing() {
        // A zero cap is a programmer error, not a quiet "disable": every push
        // would drain the dead prefix (`head >= 0` always holds) for nothing.
        assert!(std::panic::catch_unwind(|| CappedBuffer::new(0)).is_err());
    }

    #[test]
    fn capped_buffer_matches_a_naive_reference_under_mixed_chunk_sizes() {
        let cap = 37;
        let mut buffer = CappedBuffer::new(cap);
        let mut expected: Vec<u8> = Vec::new();
        let mut seed = 0x2545_f491u32;
        for _ in 0..5_000 {
            // xorshift32, so the chunk sizes and contents are deterministic.
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            let len = (seed % 23) as usize;
            let chunk: Vec<u8> = (0..len)
                .map(|i| seed.wrapping_add(i as u32) as u8)
                .collect();

            expected.extend_from_slice(&chunk);
            if expected.len() > cap {
                let excess = expected.len() - cap;
                expected.drain(..excess);
            }
            buffer.push(&chunk);

            assert_eq!(buffer.as_slice(), expected.as_slice());
        }
    }

    #[test]
    fn capped_buffer_backing_store_stays_within_the_cap_plus_compaction_slack() {
        let cap = 64;
        let mut buffer = CappedBuffer::new(cap);
        for i in 0..2_000u32 {
            buffer.push(&i.to_be_bytes());
            assert!(buffer.as_slice().len() <= cap);
            // Pre-trimming bounds the Vec's *length*; the dead prefix it
            // carries ahead of the live tail is capped at a quarter cap.
            assert!(buffer.bytes.len() <= cap + cap / 4);
        }
    }

    #[test]
    fn base64_bytes_serializes_as_a_base64_string() {
        #[derive(serde::Serialize)]
        struct Wrapper {
            #[serde(with = "super::base64_bytes")]
            data: Vec<u8>,
        }

        let w = Wrapper {
            data: b"hi".to_vec(),
        };
        let json = serde_json::to_string(&w).unwrap();
        assert_eq!(json, r#"{"data":"aGk="}"#);
    }
}
