//! Fetch a remote image referenced from markdown (a PR body, a review comment,
//! a rendered file preview) so the webview can show it from a `data:` URL.
//!
//! The PR tab renders GitHub markdown (descriptions, review comments, bot
//! bodies) that routinely embeds screenshots: `github.com/user-attachments/...`
//! uploads, `private-user-images.githubusercontent.com/...` for private
//! repos, `github.com/<owner>/<repo>/assets/...`, and `camo.githubusercontent.com`
//! proxies. Most of those URLs either require the viewer's GitHub session
//! (private repos) or are served with response headers that make the webview's
//! direct `<img src>` load fail — and a third-party image host is equally
//! unusable from inside the webview. So every remote image goes through here:
//! GitHub-hosted URLs are fetched with `gh api` (which carries the user's
//! `gh` auth, the same login `gh pr view` already uses), anything else with a
//! plain `GET` through `ureq`.
//!
//! Everything is size-capped and type-sniffed: an image is only returned when
//! the first bytes look like one of the raster formats or SVG, so a URL that
//! answers with an HTML login page is rejected rather than handed to the
//! webview as a broken `data:` image. Results are cached per URL (bounded, so
//! scrolling through large reviews doesn't grow memory without limit).

use std::io::Read as _;
use std::path::Path;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

use crate::error::{Error, Result};

/// Hard cap on image bytes, mirroring `files::MAX_IMAGE_BYTES` (the size a
/// worktree image preview may read). Bigger than any screenshot a comment
/// carries; small enough that a few of them fit comfortably in one IPC reply.
pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

/// How many fetched URLs are remembered before the cache is cleared. Small:
/// the images a pane shows at once are few, and re-fetching one is cheap.
const CACHE_CAP: usize = 64;

/// One image, encoded for a `data:` URL.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FetchedImage {
    pub mime: String,
    pub data: String,
}

impl FetchedImage {
    /// The `data:` URL the frontend can put straight into `<img src>`.
    pub fn data_url(&self) -> String {
        format!("data:{};base64,{}", self.mime, self.data)
    }
}

fn cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, FetchedImage>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, FetchedImage>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// The cached answer for `url`, if this process already fetched it.
pub fn cached(url: &str) -> Option<FetchedImage> {
    cache().lock().ok()?.get(url).cloned()
}

/// Fetch `url` (or return its cached copy) as a `data:`-ready image.
///
/// `dir` is the worktree whose repo `gh api` runs in, so `gh` resolves the
/// same host/account a `gh pr view` in that repo would.
pub fn fetch_image(dir: &Path, url: &str) -> Result<FetchedImage> {
    if let Some(image) = cached(url) {
        return Ok(image);
    }
    let (bytes, header_mime): (Vec<u8>, Option<String>) = if is_github_image_url(url) {
        fetch_github_image(dir, url)?
    } else {
        fetch_remote_image(url)?
    };
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(Error::Other(format!(
            "image is larger than {} bytes",
            MAX_IMAGE_BYTES
        )));
    }
    let mime = sniff_image_mime(&bytes, header_mime.as_deref()).ok_or_else(|| {
        Error::Other(format!(
            "{url} did not return an image (Content-Type: {})",
            header_mime.as_deref().unwrap_or("none")
        ))
    })?;
    let image = FetchedImage {
        mime: mime.to_string(),
        data: STANDARD.encode(&bytes),
    };
    if let Ok(mut cache) = cache().lock() {
        if cache.len() >= CACHE_CAP {
            cache.clear();
        }
        cache.insert(url.to_string(), image.clone());
    }
    Ok(image)
}

/// Whether `url` is a GitHub-hosted image worth asking `gh api` for. Scoped
/// to the hosts GitHub serves user/repo images from; every other host goes
/// through a plain `ureq` GET (no reason to hand a third-party URL to `gh`,
/// which would also refuse hosts outside its configured API endpoints).
pub fn is_github_image_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    match host.as_str() {
        "github.com" | "www.github.com" => {
            let path = parsed.path();
            path.starts_with("/user-attachments/")
                || path.contains("/assets/")
                || path.starts_with("/screenshot")
        }
        "private-user-images.githubusercontent.com"
        | "user-images.githubusercontent.com"
        | "objects.githubusercontent.com"
        | "camo.githubusercontent.com"
        | "raw.githubusercontent.com"
        | "github.com.cnpmjs.org"
        | "ghproxy.com" => true,
        _ => host.ends_with(".githubusercontent.com"),
    }
}

/// Sniff a raster image or SVG from the first bytes, falling back to the
/// response's Content-Type only when the bytes are inconclusive. `None`
/// means "not an image" (an HTML error page, JSON, a zip, …).
pub fn sniff_image_mime(bytes: &[u8], content_type: Option<&str>) -> Option<String> {
    // Magic numbers first: a mislabeled Content-Type shouldn't make an image
    // invisible, and an HTML login page labeled `image/png` shouldn't pass.
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png".into());
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg".into());
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif".into());
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp".into());
    }
    if bytes.len() >= 2 && &bytes[0..2] == b"BM" {
        return Some("image/bmp".into());
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if brand == b"avif" || brand == b"avis" {
            return Some("image/avif".into());
        }
    }
    let head = &bytes[..bytes.len().min(512)];
    if let Ok(text) = std::str::from_utf8(head) {
        let trimmed = text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("<svg") || (lower.starts_with("<?xml") && lower.contains("<svg")) {
            return Some("image/svg+xml".into());
        }
        // A body that opens with markup is not an image whatever the label.
        if lower.starts_with('<') || lower.starts_with('{') || lower.starts_with('[') {
            return None;
        }
    }
    // Nothing conclusive in the bytes: trust a Content-Type only when it is
    // an image type we can display. SVG is never accepted on the label alone
    // — a mislabeled `<svg>` would have matched the sniff above.
    let ct = content_type?.split(';').next()?.trim().to_ascii_lowercase();
    if !ct.starts_with("image/") || ct == "image/svg+xml" {
        return None;
    }
    Some(ct)
}

fn fetch_github_image(dir: &Path, url: &str) -> Result<(Vec<u8>, Option<String>)> {
    // `gh api` writes the raw response body to stdout for binary endpoints
    // (verified against a GitHub user-attachment PNG), so nothing has to be
    // split out of headers here — the type sniff reads the bytes themselves.
    let (stdout, _) =
        crate::github::run_bounded(dir, &["api", url]).map_err(|err| err.into_error("gh api"))?;
    Ok((stdout.into_bytes(), None))
}

fn fetch_remote_image(url: &str) -> Result<(Vec<u8>, Option<String>)> {
    let parsed = url::Url::parse(url)
        .map_err(|err| Error::Other(format!("invalid image URL {url:?}: {err}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(Error::Other(format!(
            "unsupported image URL scheme: {}",
            parsed.scheme()
        )));
    }
    let agent = ureq::Agent::new_with_config(
        ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(5)))
            .timeout_recv_response(Some(Duration::from_secs(20)))
            .build(),
    );
    let mut response = agent
        .get(url)
        .header("User-Agent", "corral")
        .header(
            "Accept",
            "image/avif,image/webp,image/png,image/*;q=0.8,*/*;q=0.5",
        )
        .call()
        .map_err(|err| Error::Other(format!("could not fetch image: {err}")))?;
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    // Read at most MAX_IMAGE_BYTES + 1 so an oversized response can be
    // rejected without pulling an unbounded body into memory.
    let mut bytes: Vec<u8> = Vec::new();
    let mut reader = response.body_mut().as_reader();
    let mut limited = (&mut reader).take((MAX_IMAGE_BYTES + 1) as u64);
    limited
        .read_to_end(&mut bytes)
        .map_err(|err| Error::Other(format!("could not read image body: {err}")))?;
    Ok((bytes, content_type))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_attachment_urls_are_recognised() {
        assert!(is_github_image_url(
            "https://github.com/user-attachments/assets/596e307c-06ed-417b-a998-c875c7da2072"
        ));
        assert!(is_github_image_url(
            "https://private-user-images.githubusercontent.com/123/456.png"
        ));
        assert!(is_github_image_url(
            "https://github.com/o/r/assets/images/logo.png"
        ));
        assert!(is_github_image_url(
            "https://camo.githubusercontent.com/abc/687474703a2f2f"
        ));
        assert!(is_github_image_url(
            "https://raw.githubusercontent.com/o/r/main/a.png"
        ));
        assert!(!is_github_image_url("https://example.com/a.png"));
        assert!(!is_github_image_url("https://github.com/o/r/pull/1"));
        assert!(!is_github_image_url(
            "http://github.com/user-attachments/assets/x"
        ));
        assert!(!is_github_image_url("not a url"));
    }

    #[test]
    fn sniffs_common_raster_formats() {
        assert_eq!(
            sniff_image_mime(b"\x89PNG\r\n\x1a\nrest", None).as_deref(),
            Some("image/png")
        );
        assert_eq!(
            sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0], None).as_deref(),
            Some("image/jpeg")
        );
        assert_eq!(
            sniff_image_mime(b"GIF89a...", None).as_deref(),
            Some("image/gif")
        );
        assert_eq!(
            sniff_image_mime(b"RIFF\0\0\0\0WEBPVP8 ", None).as_deref(),
            Some("image/webp")
        );
        assert_eq!(
            sniff_image_mime(b"\0\0\0\x1cftypavif\0\0", None).as_deref(),
            Some("image/avif")
        );
    }

    #[test]
    fn sniffs_svg_but_not_xml_without_it() {
        assert_eq!(
            sniff_image_mime(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>", None).as_deref(),
            Some("image/svg+xml")
        );
        assert_eq!(
            sniff_image_mime(b"\xef\xbb\xbf  <?xml version=\"1.0\"?><svg></svg>", None).as_deref(),
            Some("image/svg+xml")
        );
        assert_eq!(
            sniff_image_mime(b"<?xml version=\"1.0\"?><html></html>", None),
            None
        );
    }

    #[test]
    fn rejects_html_and_non_images_even_when_mislabeled() {
        assert_eq!(
            sniff_image_mime(b"<!DOCTYPE html><html>sign in</html>", Some("text/html")),
            None
        );
        // An HTML login page served as image/png must not pass as a PNG.
        assert_eq!(sniff_image_mime(b"<html></html>", Some("image/png")), None);
        assert_eq!(
            sniff_image_mime(b"{\"message\":\"Not Found\"}", Some("application/json")),
            None
        );
        // An SVG label without SVG bytes is rejected too.
        assert_eq!(
            sniff_image_mime(b"<html></html>", Some("image/svg+xml")),
            None
        );
    }

    #[test]
    fn uses_an_image_content_type_as_a_fallback_only() {
        assert_eq!(
            sniff_image_mime(b"unrecognised bytes", Some("image/ico")).as_deref(),
            Some("image/ico")
        );
        assert_eq!(
            sniff_image_mime(b"unrecognised bytes", Some("image/png; charset=binary")).as_deref(),
            Some("image/png")
        );
        assert_eq!(sniff_image_mime(b"unrecognised bytes", None), None);
    }
}
