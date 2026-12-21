//! Response readers that stop at a byte limit while streaming, so neither a
//! huge body nor a small one that decompresses to gigabytes is ever held.

use anyhow::{bail, Context, Result};
use serde::de::DeserializeOwned;

/// Room for an error message taken from a failed response.
pub const ERROR_BODY_BYTES: usize = 8 * 1024;

/// Read at most `cap` bytes. Returns `(body, bytes seen, cut short)`.
pub async fn read_prefix(
    mut resp: reqwest::Response,
    cap: usize,
) -> Result<(Vec<u8>, u64, bool), reqwest::Error> {
    let mut out = Vec::new();
    let mut seen = 0u64;
    while let Some(chunk) = resp.chunk().await? {
        seen += chunk.len() as u64;
        let room = cap - out.len();
        if chunk.len() > room {
            out.extend_from_slice(&chunk[..room]);
            return Ok((out, seen, true));
        }
        out.extend_from_slice(&chunk);
    }
    Ok((out, seen, false))
}

/// Read a whole body, failing once it passes `max` bytes.
pub async fn read_limited(resp: reqwest::Response, max: usize) -> Result<Vec<u8>> {
    let (body, _, cut) = read_prefix(resp, max).await.context("response body read")?;
    if cut {
        bail!("response exceeds {max} bytes");
    }
    Ok(body)
}

/// Parse a JSON body, failing once it passes `max` bytes.
pub async fn read_json_capped<T: DeserializeOwned>(
    resp: reqwest::Response,
    max: usize,
) -> Result<T> {
    serde_json::from_slice(&read_limited(resp, max).await?).context("response JSON parse")
}

/// Text of an error body, cut at `max` bytes. Never fails.
pub async fn read_text_capped(mut resp: reqwest::Response, max: usize) -> String {
    let mut out: Vec<u8> = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        let room = max - out.len();
        out.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if chunk.len() >= room {
            break;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Blocking [`read_json_capped`].
pub fn read_json_capped_blocking<T: DeserializeOwned>(
    resp: reqwest::blocking::Response,
    max: usize,
) -> Result<T> {
    use std::io::Read;
    let mut body = Vec::new();
    resp.take(max as u64 + 1)
        .read_to_end(&mut body)
        .context("response body read")?;
    if body.len() > max {
        bail!("response exceeds {max} bytes");
    }
    serde_json::from_slice(&body).context("response JSON parse")
}

/// Blocking [`read_text_capped`].
pub fn read_text_capped_blocking(resp: reqwest::blocking::Response, max: usize) -> String {
    use std::io::Read;
    let mut body = Vec::new();
    let _ = resp.take(max as u64).read_to_end(&mut body);
    String::from_utf8_lossy(&body).into_owned()
}
