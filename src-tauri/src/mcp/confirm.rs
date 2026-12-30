//! Native yes/no questions the webview cannot answer for the user.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use tauri::Manager;

use crate::agent::covered::Cover;

/// Label of the safe choice. It is the first button, so Return picks it.
pub(crate) const CANCEL: &str = "Cancel";

/// Buttons for a risky question: Cancel first (the Return-key default), then
/// the accepting action.
fn buttons(accept: &str) -> rfd::MessageButtons {
    rfd::MessageButtons::OkCancelCustom(CANCEL.into(), accept.into())
}

/// Only a press of the accepting button counts as yes. The answer is read
/// straight from the alert, so a closed, cancelled, failed or unknown answer
/// (all `Cancel` there) is a no.
fn accepted(result: &rfd::MessageDialogResult, accept: &str) -> bool {
    matches!(result, rfd::MessageDialogResult::Custom(label) if label == accept && label != CANCEL)
}

/// Native questions on screen now.
static SHOWN: AtomicUsize = AtomicUsize::new(0);

/// Counts one question as on screen until dropped.
struct Shown;

impl Shown {
    fn start() -> Self {
        SHOWN.fetch_add(1, Ordering::SeqCst);
        Shown
    }
}

impl Drop for Shown {
    fn drop(&mut self) {
        SHOWN.fetch_sub(1, Ordering::SeqCst);
    }
}

/// True while a native question is waiting for its answer; desktop input the
/// agent asks for is refused meanwhile, so it cannot answer the question.
pub(crate) fn question_shown() -> bool {
    SHOWN.load(Ordering::SeqCst) > 0
}

/// Runs `f` (a native panel that grants something, such as a folder picker)
/// counted as a question on screen, so desktop input is refused until it ends.
pub(crate) async fn while_shown<T>(f: impl std::future::Future<Output = T>) -> T {
    let _shown = Shown::start();
    f.await
}

/// Alert geometry in points, measured from the system alert at its default
/// text size: a line of the message, the width of a line once the alert widens
/// for a long message, the alert around the message with a one-line title, the
/// tallest a short message's narrow alert gets with a two-line title, and a
/// further line of the bold title.
const LINE_HEIGHT: f32 = 16.5;
const LINE_WIDTH: f32 = 330.0;
const FRAME_HEIGHT: f32 = 134.0;
const NARROW_MOST: f32 = 442.0;
const TITLE_LINE: f32 = 17.0;
/// How much wider the title's bold, larger letters draw than the message's.
const TITLE_SCALE: f32 = 1.25;
/// Part of a screen's visible area (what the menu bar and the Dock leave)
/// that the alert's placement may leave unused.
const SCREEN_MARGIN: f32 = 16.0;
/// Visible screen height assumed when no screen can be read.
const FALLBACK_VISIBLE: f32 = 600.0;

/// Why a question is not asked.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Unfit {
    /// The question is taller than the screen can show.
    TooLong,
    /// Not even a one-line question fits on the screen.
    ScreenTooSmall,
}

impl Unfit {
    /// What the user is told; `too_long` says what was too long to show.
    pub(crate) fn reason(&self, too_long: &str) -> String {
        match self {
            Unfit::TooLong => too_long.to_string(),
            Unfit::ScreenTooSmall => "the screen is too small to show the confirmation \
                                      whole. Move Froglips to a larger screen and try again."
                .to_string(),
        }
    }
}

/// Whether the alert shows whole, buttons included, in `room` points of
/// height; it cannot scroll, so longer text is refused, never cut.
pub(crate) fn fits(title: &str, message: &str, room: f32) -> Result<(), Unfit> {
    if alert_height(title, "") > room {
        Err(Unfit::ScreenTooSmall)
    } else if alert_height(title, message) > room {
        Err(Unfit::TooLong)
    } else {
        Ok(())
    }
}

/// Height in points an alert may take: the shorter visible area of the two
/// screens it can appear on, the active window's and the menu bar's.
pub(crate) fn room(app: &tauri::AppHandle) -> f32 {
    let visible =
        |m: tauri::Monitor| (f64::from(m.work_area().size.height) / m.scale_factor()) as f32;
    let window = app
        .webview_windows()
        .into_values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| app.get_webview_window("main"));
    let shown_on: Vec<f32> = [
        window.and_then(|w| w.current_monitor().ok().flatten()),
        app.primary_monitor().ok().flatten(),
    ]
    .into_iter()
    .flatten()
    .map(visible)
    .collect();
    room_on(&shown_on, || {
        app.available_monitors()
            .unwrap_or_default()
            .into_iter()
            .map(visible)
            .collect()
    })
}

/// Room left on the shortest of `shown_on`, the visible heights of the
/// screens the alert may appear on, or of `attached` when none can be read.
fn room_on(shown_on: &[f32], attached: impl FnOnce() -> Vec<f32>) -> f32 {
    let least = |hs: &[f32]| {
        hs.iter()
            .copied()
            .filter(|h| h.is_finite() && *h > 0.0)
            .reduce(f32::min)
    };
    least(shown_on)
        .or_else(|| least(&attached()))
        .unwrap_or(FALLBACK_VISIBLE)
        - SCREEN_MARGIN
}

/// Room on a screen `height` points tall with a menu bar and a large Dock.
#[cfg(test)]
pub(crate) fn room_on_screen(height: f32) -> f32 {
    room_on(&[height - 25.0 - 80.0], Vec::new)
}

/// Height the alert takes at most, from the widest each character draws and
/// line breaks only at spaces.
fn alert_height(title: &str, message: &str) -> f32 {
    let title_extra = rows(title, LINE_WIDTH / TITLE_SCALE).saturating_sub(1) as f32 * TITLE_LINE;
    let body = FRAME_HEIGHT + rows(message, LINE_WIDTH) as f32 * LINE_HEIGHT;
    body.max(NARROW_MOST) + title_extra
}

/// Lines `text` takes in a column `width` points wide: each line break starts
/// one, a word moves down whole when it fits on a line, and a longer word
/// breaks between characters.
fn rows(text: &str, width: f32) -> usize {
    text.split('\n')
        .map(|para| {
            let mut rows = 1;
            // Width used on the current line, and of the unbroken run at its end.
            let (mut line, mut run) = (0.0f32, 0.0f32);
            for c in para.chars() {
                let w = glyph_width(c);
                if c == ' ' {
                    line += w;
                    run = 0.0;
                    continue;
                }
                if line > 0.0 && line + w > width {
                    rows += 1;
                    if line > run {
                        line = run;
                        if line + w > width {
                            rows += 1;
                            line = 0.0;
                            run = 0.0;
                        }
                    } else {
                        line = 0.0;
                        run = 0.0;
                    }
                }
                line += w;
                run += w;
            }
            rows
        })
        .sum()
}

/// Widest `c` draws in the alert's message font, in points, with a tenth to
/// spare. Text that [`shown`] leaves visible is covered by script; anything
/// else counts as the widest glyph there is.
fn glyph_width(c: char) -> f32 {
    let w = match c as u32 {
        _ if matches!(
            c,
            ' ' | '!' | '\'' | ',' | '.' | '/' | ':' | ';' | 'I' | 'i' | 'j' | 'l' | '|' | '\\'
        ) =>
        {
            3.5
        }
        _ if matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | 'f' | 'r' | 't') => 4.3,
        _ if matches!(c, '&' | 'C' | 'D' | 'G' | 'H' | 'N' | 'O' | 'Q' | 'U' | 'w') => 8.6,
        _ if matches!(c, '%' | '@' | 'M' | 'W' | 'm') => 10.8,
        _ if c.is_ascii_lowercase() || matches!(c, '_' | '-' | '"' | '*' | '?' | '`') => 6.9,
        _ if c.is_ascii_graphic() => 7.6,
        0x00C0..=0x024F | 0x1E00..=0x1EFF => 16.0,
        0x0370..=0x03FF | 0x1F00..=0x1FFF => 16.5,
        0x0400..=0x052F => 14.5,
        0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xAC00..=0xD7A3 => 11.0,
        _ if visible_letter(c) => 28.0,
        _ => 60.0,
    };
    w * 1.1
}

/// `s` in double quotes, every character that would not show as itself or
/// could pass for another escaped, and any word that mixes scripts or looks Latin.
pub(crate) fn shown(s: &str) -> String {
    use std::fmt::Write;
    let chars: Vec<char> = s.chars().collect();
    let mut keep = vec![false; chars.len()];
    let mut i = 0;
    while i < chars.len() {
        if !visible_letter(chars[i]) {
            keep[i] = chars[i] == ' ' || chars[i].is_ascii_graphic();
            i += 1;
            continue;
        }
        let end = (i..chars.len())
            .find(|&j| !visible_letter(chars[j]))
            .unwrap_or(chars.len());
        let run = &chars[i..end];
        let latin = run.iter().any(|&c| latin_letter(c));
        let other: Vec<char> = run.iter().copied().filter(|c| !c.is_ascii()).collect();
        // A word in one other script stays readable unless every letter of it
        // could pass for a Latin one.
        let readable = !latin
            && other
                .first()
                .is_some_and(|&f| other.iter().all(|&c| script(c) == script(f)))
            && !other.iter().all(|&c| looks_latin(c));
        for (j, &c) in run.iter().enumerate() {
            keep[i + j] = c.is_ascii() || if latin { latin_letter(c) } else { readable };
        }
        i = end;
    }
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for (c, keep) in chars.into_iter().zip(keep) {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if keep => out.push(c),
            c => {
                let _ = write!(out, "\\u{{{:x}}}", c as u32);
            }
        }
    }
    out.push('"');
    out
}

/// A variable name as shown: bare when it is plain ASCII, else [`shown`].
pub(crate) fn shown_name(name: &str) -> String {
    if !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        name.to_string()
    } else {
        shown(name)
    }
}

/// A letter or digit that draws as itself left to right and is no look-alike
/// form, digit outside ASCII, or letter of a script drawn mostly like Latin.
fn visible_letter(c: char) -> bool {
    let u = c as u32;
    c.is_alphanumeric()
        && u <= 0xFFFF
        && c.escape_debug().next() != Some('\\')
        && !draws_blank(c)
        && (c.is_ascii() || !c.is_numeric())
        && !imitates_ascii(c)
        && !matches!(
            u,
            0x00AA..=0x00BF
                | 0x0250..=0x02FF
                | 0x03E2..=0x03EF
                | 0x0590..=0x08FF
                | 0x13A0..=0x16FF
                | 0x18B0..=0x18FF
                | 0x1D00..=0x1DBF
                | 0x2070..=0x209F
                | 0x2100..=0x218F
                | 0x2460..=0x24FF
                | 0x2C00..=0x2CFF
                | 0x2D30..=0x2D7F
                | 0xA4D0..=0xA6FF
                | 0xA720..=0xA7FF
                | 0xAB30..=0xABBF
                | 0xFB00..=0xFDFF
                | 0xFE70..=0xFEFF
                | 0xFF00..=0xFFEF
        )
}

/// A letter of the Latin script.
fn latin_letter(c: char) -> bool {
    c.is_ascii_alphabetic()
        || (c.is_alphabetic() && matches!(c as u32, 0x00C0..=0x024F | 0x1E00..=0x1EFF))
}

/// Latin letters outside ASCII drawn like one or two ASCII letters, digits
/// or marks.
fn imitates_ascii(c: char) -> bool {
    matches!(
        c as u32,
        0x0131
            | 0x0132
            | 0x0133
            | 0x0138
            | 0x013F
            | 0x0140
            | 0x0141
            | 0x0142
            | 0x0149
            | 0x0152
            | 0x0153
            | 0x017F
            | 0x0184
            | 0x0185
            | 0x0186
            | 0x018E
            | 0x0192
            | 0x0196
            | 0x019A
            | 0x01A7
            | 0x01A8
            | 0x01B7
            | 0x01BC
            | 0x01BD
            | 0x01BF
            | 0x01C0..=0x01CC
            | 0x01DD
            | 0x01F1..=0x01F3
            | 0x01F7
            | 0x021C
            | 0x021D
            | 0x0222
            | 0x0223
            | 0x0237
            | 0x0241
            | 0x0242
            | 0x1E9C..=0x1E9F
            | 0x1EFA..=0x1EFF
    )
}

/// Greek, Cyrillic and Armenian letters drawn like a Latin letter or digit.
fn looks_latin(c: char) -> bool {
    matches!(
        c as u32,
        // Greek capitals, with and without accents and dots.
        0x037F
            | 0x0386
            | 0x0388..=0x038A
            | 0x038C
            | 0x038E
            | 0x0391
            | 0x0392
            | 0x0395..=0x0397
            | 0x0399
            | 0x039A
            | 0x039C
            | 0x039D
            | 0x039F
            | 0x03A1
            | 0x03A4
            | 0x03A5
            | 0x03A7
            | 0x03AA
            | 0x03AB
            | 0x03D2
            | 0x03F9
            // Greek small letters.
            | 0x0390
            | 0x03AC
            | 0x03AF
            | 0x03B0
            | 0x03B1
            | 0x03B3
            | 0x03B9
            | 0x03BA
            | 0x03BD
            | 0x03BF
            | 0x03C1
            | 0x03C4
            | 0x03C5
            | 0x03C7
            | 0x03C9
            | 0x03CA..=0x03CD
            | 0x03F2
            | 0x03F3
            | 0x03F5
            // Cyrillic capitals.
            | 0x0401
            | 0x0405..=0x0408
            | 0x0410
            | 0x0412
            | 0x0415
            | 0x0417
            | 0x041A
            | 0x041C..=0x041E
            | 0x0420..=0x0423
            | 0x0425
            | 0x042C
            | 0x0474
            | 0x04AE
            | 0x04BA
            | 0x04C0
            | 0x04E0
            | 0x050C
            | 0x051A
            | 0x051C
            // Cyrillic small letters.
            | 0x0430
            | 0x0433
            | 0x0435
            | 0x0437
            | 0x043A
            | 0x043E
            | 0x043F
            | 0x0440
            | 0x0441
            | 0x0443
            | 0x0445
            | 0x044C
            | 0x0451
            | 0x0455..=0x0458
            | 0x0475
            | 0x04AF
            | 0x04BB
            | 0x04CF
            | 0x04E1
            | 0x0501
            | 0x050D
            | 0x051B
            | 0x051D
            // Armenian.
            | 0x053C
            | 0x054D
            | 0x054F
            | 0x0555
            | 0x0561
            | 0x0566
            | 0x0570
            | 0x0575
            | 0x0578
            | 0x057D
            | 0x0581
            | 0x0584
            | 0x0585
    )
}

/// The script a letter outside Latin counts as: Greek, Cyrillic, Chinese,
/// Japanese and Korean together, or else its block of 128 code points.
fn script(c: char) -> u32 {
    match c as u32 {
        0x0370..=0x03FF | 0x1F00..=0x1FFF => 1,
        0x0400..=0x052F | 0x1C80..=0x1C8F => 2,
        0x1100..=0x11FF
        | 0x2E80..=0x2FDF
        | 0x3005..=0x3007
        | 0x3021..=0x303F
        | 0x3040..=0x31FF
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xA960..=0xA97F
        | 0xAC00..=0xD7FF
        | 0xF900..=0xFAFF => 3,
        u => 0x100 + (u >> 7),
    }
}

/// Letters and symbols that are printable but draw nothing visible.
fn draws_blank(c: char) -> bool {
    matches!(
        c,
        '\u{115F}' | '\u{1160}' | '\u{3164}' | '\u{FFA0}' | '\u{2800}' | '\u{17B4}' | '\u{17B5}'
    )
}

/// Shortest value read as a credential.
const CREDENTIAL_MIN: usize = 16;

/// Whether `v` is one opaque credential (key block, signed or known token,
/// base64, token run) that cannot name a file, host, option or code.
pub(crate) fn credential_shaped(v: &str) -> bool {
    private_key_body(v).is_some() || known_token(v) || token_shaped(v)
}

fn token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-')
}

/// Long enough, starting with a letter or digit, with both, and not a number.
fn token_like(v: &str) -> bool {
    v.len() >= CREDENTIAL_MIN
        && v.starts_with(|c: char| c.is_ascii_alphanumeric())
        && !v.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("0x"))
        && v.chars().any(|c| c.is_ascii_alphabetic())
        && v.chars().any(|c| c.is_ascii_digit())
}

/// A whole value of a shared token shape, of token characters and colons,
/// that cannot read as a scheme, a port or a top folder.
fn known_token(v: &str) -> bool {
    let parts: Vec<&str> = v.split(':').collect();
    let scheme = |p: &str| p.starts_with(|c: char| c.is_ascii_alphabetic());
    token_like(v)
        && crate::redact::is_token_shape(v)
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(token_char) && !names_entry(p))
        && (parts.len() == 1 || !scheme(parts[0]))
        && !parts[1..]
            .iter()
            .any(|p| p.chars().all(|c| c.is_ascii_digit()))
}

fn token_shaped(v: &str) -> bool {
    if !token_like(v) {
        return false;
    }
    if let Some(rest) = v.strip_prefix("ya29.") {
        return rest.len() >= CREDENTIAL_MIN && rest.chars().all(token_char);
    }
    let parts: Vec<&str> = v.split('.').collect();
    if parts.len() > 1 {
        // A signed token: three base64url parts, the first two encoded JSON.
        return parts.len() == 3
            && parts[0].starts_with("eyJ")
            && parts[1].starts_with("eyJ")
            && parts[2].len() >= CREDENTIAL_MIN
            && parts.iter().all(|p| p.chars().all(token_char));
    }
    if v.contains('/') {
        // Standard base64 that decodes; as a path relative to the folder the
        // program starts in it would have to begin with an entry there.
        return v
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
            && base64_bytes(v).is_some()
            && v.split('/').next().is_some_and(|first| !names_entry(first));
    }
    // `NAME=value` would set a variable in a shell; trailing `=` is padding.
    let assignment = v.split_once('=').is_some_and(|(k, rest)| {
        k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            && !rest.trim_end_matches('=').is_empty()
    });
    !assignment && v.chars().all(|c| token_char(c) || matches!(c, '+' | '='))
}

/// Whether `name` is an entry of `/` or of the working folder a server
/// starts in, letter case ignored as the file system ignores it.
fn names_entry(name: &str) -> bool {
    const TOP: &[&str] = &[
        "Applications",
        "Library",
        "Network",
        "System",
        "Users",
        "Volumes",
        "bin",
        "cores",
        "dev",
        "etc",
        "home",
        "nix",
        "opt",
        "private",
        "sbin",
        "tmp",
        "usr",
        "var",
    ];
    let listed = |dir: &std::path::Path| {
        std::fs::read_dir(dir).is_ok_and(|entries| {
            entries.flatten().any(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.eq_ignore_ascii_case(name))
            })
        })
    };
    name.is_empty()
        || TOP.iter().any(|t| t.eq_ignore_ascii_case(name))
        || listed(std::path::Path::new("/"))
        || std::env::current_dir().is_ok_and(|d| listed(&d))
}

/// The bytes of `v` as standard, padded base64, when it is that.
fn base64_bytes(v: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(v).ok()
}

/// The JSON object or array `v` holds in base64 (standard or URL-safe,
/// padded or not), or `None` when it holds anything else.
pub(crate) fn base64_json(v: &str) -> Option<String> {
    use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
    use base64::Engine;
    if v.len() < CREDENTIAL_MIN {
        return None;
    }
    let bytes = [STANDARD, URL_SAFE, STANDARD_NO_PAD, URL_SAFE_NO_PAD]
        .iter()
        .find_map(|e| e.decode(v).ok())?;
    let text = String::from_utf8(bytes).ok()?;
    json_container(&text).then_some(text)
}

/// Whether `text` is a JSON object or array.
fn json_container(text: &str) -> bool {
    text.trim_start().starts_with(['{', '['])
        && serde_json::from_str::<serde_json::Value>(text).is_ok()
}

/// JSON `text` as written, each credential-shaped string under a secret
/// field name summarised; `None` when `text` is not a JSON object or array.
pub(crate) fn json_summarised(text: &str) -> Option<String> {
    if !json_container(text) {
        return None;
    }
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut copied) = (0, 0);
    // The last key read, and whether a colon came after it with nothing since.
    let mut key: Option<String> = None;
    let mut after_colon = false;
    while i < b.len() {
        match b[i] {
            b'"' => {
                let start = i;
                i += 1;
                while i < b.len() && b[i] != b'"' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
                i = (i + 1).min(b.len());
                let token = &text[start..i];
                if text[i..].trim_start().starts_with(':') {
                    key = serde_json::from_str::<String>(token).ok();
                } else if after_colon {
                    let value = serde_json::from_str::<String>(token).ok();
                    if let (Some(k), Some(v)) = (key.as_deref(), value) {
                        if crate::redact::name_is_secret(k) && credential_shaped(&v) {
                            out.push_str(&text[copied..start]);
                            out.push_str(&credential_summary(&v));
                            copied = i;
                        }
                    }
                }
                after_colon = false;
                continue;
            }
            b':' => after_colon = true,
            c if c.is_ascii_whitespace() => {}
            _ => after_colon = false,
        }
        i += 1;
    }
    out.push_str(&text[copied..]);
    Some(out)
}

/// `raw` as written, but a credential-shaped user name, password or secret
/// query value of a `scheme://` address summarised; the host always shows.
pub(crate) fn address_summarised(raw: &str) -> String {
    let part = |p: &str| {
        if credential_shaped(p) {
            credential_summary(p)
        } else {
            p.to_string()
        }
    };
    let Some((scheme, rest)) = raw.split_once("://") else {
        return raw.to_string();
    };
    if !scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    {
        return raw.to_string();
    }
    let authority_end = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(authority_end);
    let mut out = format!("{scheme}://");
    match authority.split_once('@') {
        Some((userinfo, host)) if !host.contains('@') => {
            match userinfo.split_once(':') {
                Some((user, password)) => {
                    out.push_str(&part(user));
                    out.push(':');
                    out.push_str(&part(password));
                }
                None => out.push_str(&part(userinfo)),
            }
            out.push('@');
            out.push_str(host);
        }
        _ => out.push_str(authority),
    }
    let query_at = tail
        .find(['?', '#'])
        .filter(|&q| tail[q..].starts_with('?'));
    let Some(q) = query_at else {
        out.push_str(tail);
        return out;
    };
    out.push_str(&tail[..=q]);
    let after = &tail[q + 1..];
    let (query, fragment) = after.split_at(after.find('#').unwrap_or(after.len()));
    let pairs: Vec<String> = query
        .split('&')
        .map(|kv| match kv.split_once('=') {
            Some((k, v)) if crate::redact::name_is_secret(k) => format!("{k}={}", part(v)),
            _ => kv.to_string(),
        })
        .collect();
    out.push_str(&pairs.join("&"));
    out.push_str(fragment);
    out
}

/// The base64 body of a private key block (lines split by line breaks or by
/// written `\n`), or `None` when `v` is anything else.
fn private_key_body(v: &str) -> Option<String> {
    let text = v.replace("\\n", "\n").replace('\r', "");
    let mut lines = text.trim_end_matches('\n').split('\n');
    let key_line = |l: &str, edge: &str| {
        l.strip_prefix(edge)
            .and_then(|r| r.strip_suffix("PRIVATE KEY-----"))
            .is_some_and(|kind| kind.chars().all(|c| c.is_ascii_uppercase() || c == ' '))
    };
    if !key_line(lines.next()?, "-----BEGIN ") || !key_line(lines.next_back()?, "-----END ") {
        return None;
    }
    let body: Vec<&str> = lines.collect();
    let base64 = |l: &&str| {
        !l.is_empty()
            && l.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
    };
    (!body.is_empty() && body.iter().all(base64)).then(|| body.concat())
}

/// How a confirmation shows a credential-shaped value: what it is, its
/// length and its last four characters, so the user can tell it is theirs.
pub(crate) fn credential_summary(v: &str) -> String {
    let (what, tail_of) = match private_key_body(v) {
        Some(body) => ("private key", body),
        None => ("credential", v.to_string()),
    };
    let tail: Vec<char> = tail_of.chars().rev().take(4).collect();
    let tail: String = tail.into_iter().rev().collect();
    format!(
        "<hidden {what}, {} characters, ending {tail}>",
        v.chars().count()
    )
}

/// How often a question on screen is checked for a window over it.
const COVER_CHECK: Duration = Duration::from_millis(300);

/// Wait for the answer of the question on screen. Also returns the program an
/// agent's command started, when `cover`, asked every `check`, found its
/// window over the question within five checks of the answer: a program could
/// take its window away as the button is pressed.
async fn answered<T>(
    answer: impl std::future::Future<Output = T>,
    check: Duration,
    cover: impl Fn() -> Option<Cover>,
) -> (T, Option<Cover>) {
    let mut last: Option<(Instant, Cover)> = None;
    tokio::pin!(answer);
    loop {
        tokio::select! {
            a = &mut answer => {
                let counts = last.filter(|(at, _)| at.elapsed() < check * 5);
                return (a, counts.map(|(_, c)| c));
            }
            () = tokio::time::sleep(check) => {
                if let Some(c) = cover() {
                    last = Some((Instant::now(), c));
                }
            }
        }
    }
}

/// `message` with a first paragraph saying why it is asked again.
fn asked_again(c: &Cover, message: &str) -> String {
    format!(
        "Your answer was not used: a window of {}, a program the agent started (process {}), \
         was over this question. Move or close that window, or stop the agent's task in Froglips, then answer.\n\n{message}",
        shown(&c.name),
        c.pid
    )
}

/// Ask in a native warning dialog whose default button is Cancel. Only a press
/// of the accepting button is a yes: Cancel, Return, closing the dialog and
/// any failure of the alert are a no, and a question that cannot be shown
/// whole is not asked. A yes given while a window of a program the agent
/// started lay over the question is not used; the question is asked again.
pub(crate) async fn ask(
    app: &tauri::AppHandle,
    title: &str,
    message: String,
    accept: &str,
) -> bool {
    if fits(title, &message, room(app)).is_err() {
        return false;
    }
    let _shown = Shown::start();
    let mut text = message.clone();
    loop {
        let question = rfd::AsyncMessageDialog::new()
            .set_level(rfd::MessageLevel::Warning)
            .set_title(title)
            .set_description(text)
            .set_buttons(buttons(accept))
            .show();
        let (result, covered) =
            answered(question, COVER_CHECK, crate::agent::covered::alert_cover).await;
        if !accepted(&result, accept) {
            return false;
        }
        let Some(c) = covered else {
            return true;
        };
        let again = asked_again(&c, &message);
        text = if fits(title, &again, room(app)).is_ok() {
            again
        } else {
            message.clone()
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_is_the_first_and_default_button() {
        match buttons("Continue") {
            rfd::MessageButtons::OkCancelCustom(first, second) => {
                assert_eq!(first, CANCEL);
                assert_eq!(second, "Continue");
            }
            _ => panic!("unexpected button set"),
        }
    }

    /// An answer counts unless a window lay over the question just before it.
    #[tokio::test]
    async fn an_answer_to_a_covered_question_is_told_apart() {
        let fake = || Cover {
            pid: 7,
            name: "python3".into(),
        };
        // Covered until `until` milliseconds, answered after 900.
        let ask = |until: u64| async move {
            let start = Instant::now();
            let wait = async {
                tokio::time::sleep(Duration::from_millis(900)).await;
                "yes"
            };
            answered(wait, Duration::from_millis(40), || {
                (start.elapsed() < Duration::from_millis(until)).then(fake)
            })
            .await
        };
        assert_eq!(ask(0).await, ("yes", None));
        assert_eq!(ask(300).await, ("yes", None));
        assert_eq!(ask(860).await, ("yes", Some(fake())));
        assert_eq!(ask(5000).await, ("yes", Some(fake())));
        let again = asked_again(
            &Cover {
                pid: 7,
                name: "Safari\u{202e}".into(),
            },
            "Run it?",
        );
        assert!(again.ends_with("\n\nRun it?"), "{again}");
        assert!(again.contains("\\u{202e}"), "{again}");
    }

    #[test]
    fn hidden_characters_are_shown_escaped() {
        let raw = "a\u{202E}b\u{200B}c\u{2066}d\u{FEFF}e\u{00A0}f\u{2028}g\u{E0041}h\u{3164}i\u{301}\n\t\"\\";
        let got = shown(raw);
        for esc in [
            "\\u{202e}",
            "\\u{200b}",
            "\\u{2066}",
            "\\u{feff}",
            "\\u{a0}",
            "\\u{2028}",
            "\\u{e0041}",
            "\\u{3164}",
            "\\u{301}",
            "\\n",
            "\\t",
            "\\\"",
            "\\\\",
        ] {
            assert!(got.contains(esc), "{esc} in {got}");
        }
        assert!(
            got.chars().all(|c| c.is_ascii_graphic() || c == ' '),
            "{got}"
        );
    }

    #[test]
    fn ordinary_text_is_shown_as_it_is() {
        assert_eq!(shown("npx -y @scope/server"), "\"npx -y @scope/server\"");
        assert_eq!(shown("/Users/zoë/it's here"), "\"/Users/zoë/it's here\"");
        assert_eq!(shown_name("API_TOKEN"), "API_TOKEN");
        assert_eq!(shown_name("A\u{200B}B"), "\"A\\u{200b}B\"");
    }

    /// Heights the system alert laid out for these messages, measured on a
    /// screen with the default text size.
    const MEASURED: &[(&str, usize, f32)] = &[
        ("x", 3000, 950.0),
        ("a", 2300, 806.0),
        ("W", 2300, 1286.0),
        ("m", 2300, 1190.0),
        ("@", 2300, 1222.0),
        ("\u{4E2D}", 2300, 1334.0),
        ("\u{D55C}", 2300, 1190.0),
        ("word ", 300, 534.0),
        ("abcdefghijklmnopqrstuvwxyz0123 ", 80, 1414.0),
        ("x\n", 40, 774.0),
    ];

    #[test]
    fn the_height_reckoned_is_never_less_than_the_alert_takes() {
        for (unit, n, measured) in MEASURED {
            let text = unit.repeat(*n);
            let got = alert_height("Allow this MCP server to run?", text.trim_end());
            assert!(got >= *measured, "{unit:?} x {n}: {got} < {measured}");
        }
    }

    #[test]
    fn the_titles_asked_with_take_one_line() {
        for t in [
            "Allow this MCP server to run?",
            "Start a local server with the proxy on?",
            "Connect to this MCP server?",
            "Sign in with another service?",
        ] {
            assert_eq!(rows(t, LINE_WIDTH / TITLE_SCALE), 1, "{t}");
        }
        assert!(rows(&"W".repeat(60), LINE_WIDTH / TITLE_SCALE) > 1);
    }

    #[test]
    fn a_question_fits_only_when_it_can_be_shown_whole() {
        let title = "Allow this MCP server to run?";
        let fits_on = |text: &str, screen: f32| fits(title, text, room_on_screen(screen)).is_ok();
        let launch = "'gh' wants to run a program on this Mac.\n\nProgram: \"npx\"\n\
                      Arguments: \"-y\" \"@modelcontextprotocol/server-github\"\n\
                      Variables:\n  GITHUB_TOKEN = <hidden credential, 40 characters, ending abcd>\n\n\
                      It runs as you, with your access to files and the network and the macOS \
                      permissions you gave Froglips (such as Screen Recording or \
                      Accessibility), and its tools are offered to the agent. While it is turned on, Froglips starts it at \
                      every launch. You are asked again if the program, its arguments or any \
                      variable changes.";
        assert!(fits_on(launch, 640.0));
        assert!(fits_on(&"word ".repeat(300), 1117.0));
        // One line of wide letters is as tall as it draws, not as it counts.
        for wide in ["W", "\u{4E2D}", "m"] {
            let text = wide.repeat(2300);
            assert!(!fits_on(&text, 1117.0), "{wide}");
        }
        // Emoji are shown as codes, which are counted in full.
        let emoji = shown(&"\u{1F600}".repeat(2300));
        assert!(emoji.is_ascii() && !fits_on(&emoji, 1117.0));
        // Many short lines are as tall as a long one.
        assert!(!fits_on(&"x\n".repeat(60), 1117.0));
        assert_eq!(
            fits(title, &"x".repeat(3000), room_on_screen(768.0)),
            Err(Unfit::TooLong)
        );
    }

    #[test]
    fn a_screen_too_small_for_any_question_is_named_as_such() {
        let title = "Allow this MCP server to run?";
        assert_eq!(fits(title, "x", 400.0), Err(Unfit::ScreenTooSmall));
        assert_eq!(fits(title, "x", room_on_screen(768.0)), Ok(()));
        let why = Unfit::ScreenTooSmall.reason("its text is too long");
        assert!(why.contains("screen is too small"), "{why}");
        assert_eq!(
            Unfit::TooLong.reason("its text is too long"),
            "its text is too long"
        );
    }

    #[test]
    fn only_the_screens_the_alert_can_appear_on_set_its_room() {
        // A short display attached elsewhere does not shrink the room.
        let short_elsewhere = || vec![1000.0, 500.0];
        assert_eq!(
            room_on(&[800.0, 1000.0], short_elsewhere),
            800.0 - SCREEN_MARGIN
        );
        // The shorter of the window's screen and the menu bar's counts.
        assert_eq!(room_on(&[1000.0, 700.0], Vec::new), 700.0 - SCREEN_MARGIN);
        // With neither readable, the shortest screen attached counts.
        assert_eq!(
            room_on(&[0.0], || vec![900.0, 650.0]),
            650.0 - SCREEN_MARGIN
        );
        assert_eq!(room_on(&[], Vec::new), FALLBACK_VISIBLE - SCREEN_MARGIN);
    }

    #[test]
    fn text_that_reorders_or_imitates_other_text_is_shown_as_codes() {
        // Right-to-left letters reorder the text around them.
        let got = shown("/tmp/\u{5D0}/\u{5D1}/x");
        assert_eq!(got, r#""/tmp/\u{5d0}/\u{5d1}/x""#);
        // A letter of another script inside a Latin word.
        assert_eq!(shown("n\u{43E}de"), r#""n\u{43e}de""#);
        // Full-width and letter-like forms of ASCII letters.
        assert_eq!(shown("\u{FF4E}ode"), r#""\u{ff4e}ode""#);
        assert_eq!(shown("\u{212A}ey"), r#""\u{212a}ey""#);
        // Emoji and symbols.
        assert_eq!(shown("a\u{1F600}\u{FDFD}"), r#""a\u{1f600}\u{fdfd}""#);
        // Words in one script stay readable.
        for word in [
            "/Users/\u{438}\u{432}\u{430}\u{43D}/x",
            "\u{43F}\u{440}\u{438}\u{432}\u{435}\u{442}",
            "\u{3BA}\u{3B1}\u{3BB}\u{3B7}\u{3BC}\u{3AD}\u{3C1}\u{3B1}",
            "\u{6587}\u{4EF6}",
            "\u{65E5}\u{672C}\u{8A9E}\u{30D5}\u{30A1}\u{30A4}\u{30EB}",
            "\u{D55C}\u{AE00}",
            "caf\u{E9}",
            "na\u{EF}ve",
        ] {
            assert_eq!(shown(word), format!("\"{word}\""));
        }
    }

    #[test]
    fn letters_and_digits_drawn_like_ascii_ones_are_shown_as_codes() {
        // Latin letters drawn like `i`, `l`, `|` or `!`, inside a Latin word.
        assert_eq!(
            shown("/Users/joe/\u{1C0}ib/wr\u{131}te\u{1C3}"),
            r#""/Users/joe/\u{1c0}ib/wr\u{131}te\u{1c3}""#
        );
        assert_eq!(shown("\u{142}s"), r#""\u{142}s""#);
        // A word of another script whose every letter looks Latin.
        assert_eq!(
            shown("\u{440}\u{430}\u{443}\u{440}\u{430}\u{4CF}"),
            r#""\u{440}\u{430}\u{443}\u{440}\u{430}\u{4cf}""#
        );
        assert_eq!(
            shown("/bin/\u{3BF}\u{3B9}\u{3BA}\u{3BF}1"),
            r#""/bin/\u{3bf}\u{3b9}\u{3ba}\u{3bf}1""#
        );
        assert_eq!(shown("\u{585}\u{57D}"), r#""\u{585}\u{57d}""#);
        // A word mixing two other scripts.
        assert_eq!(shown("\u{43F}\u{3BB}\u{438}"), r#""\u{43f}\u{3bb}\u{438}""#);
        // Digits outside ASCII, phonetic letters, scripts drawn like Latin,
        // ligatures, superscripts and enclosed letters.
        for (raw, code) in [
            ("v\u{966}", "\\u{966}"),
            ("\u{966}", "\\u{966}"),
            ("x\u{B2}", "\\u{b2}"),
            ("\u{251}\u{261}", "\\u{251}"),
            ("\u{13AA}\u{13B3}", "\\u{13aa}"),
            ("\u{A4EE}\u{A4F2}", "\\u{a4ee}"),
            ("\u{FB01}le", "\\u{fb01}"),
            ("\u{1C9}ib", "\\u{1c9}"),
            ("\u{24D0}", "\\u{24d0}"),
            ("\u{2C9F}", "\\u{2c9f}"),
        ] {
            let got = shown(raw);
            assert!(got.contains(code), "{code} in {got}");
            assert!(got.is_ascii(), "{got}");
        }
    }

    #[test]
    fn only_a_lone_credential_reads_as_one() {
        let pem = concat!(
            "-----BEGIN RSA PRIVATE",
            " KEY-----\nMIIEowIBAAKCAQEAx3Y\nAbCd0123+/==\n-----END RSA PRIVATE KEY-----\n"
        );
        for v in [
            concat!("ghp_", "0123456789abcdefghijABCDEFGHIJ012345"),
            concat!("glpat-", "0123456789abcdefABCD"),
            concat!("sk-proj-", "Ab3dEf6hIj9kLm2nOp5q"),
            concat!("AKIA", "IOSFODNN7EXAMPLE"),
            concat!("xoxb-", "123456789012-1234567890123-AbCdEfGh"),
            concat!("ATATT", "3xFfGF0aB-cD_eF=1A2B3C4D"),
            "dGhpcyBpcyBhIHRlc3Qga2V5MQ==",
            concat!("ya29.", "a0AfB_byC1234567890abcdefg"),
            concat!(
                "eyJhbGciOiJIUzI1NiJ9.",
                "eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXRlc3QtMTIzNDU"
            ),
            // Standard base64 with `/` that cannot start a path from `/`.
            concat!("wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"),
            "S//+a2V5IG1hdGVyaWFsIDQyIQ==",
            "dG1wLW5vdC1hLXBhdGg/Pj8+MDEyMw==",
            // Shared token shapes: a bot token and an account id.
            concat!("123456789:", "AAH1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tUv"),
            concat!("AC", "0123456789abcdef0123456789abcdef"),
            pem,
            &pem.replace('\n', "\\n"),
        ] {
            assert!(credential_shaped(v), "{v}");
        }
        for v in [
            "abc;echo${IFS}done1234567",
            "/opt/data/key1234567890ab",
            "Users/someone/creds0000000001",
            // Valid base64, but a path from `/` or from the working folder.
            "Users/someone/creds000000001",
            "users/someone/creds000000001",
            "tmp/abcdefghijklmnopqrst1234",
            "src/abcdefghijklmnopqrst1234",
            // Base64 that does not decode.
            "zzzz/abcdefghijklmnopqrs123",
            "+vv8/f7/c2VjcmV0LWtleS1tYXRlcmlhbC0wMTIz",
            "~/creds0000000000000001",
            ".creds00000000000000001",
            "section.name1234567890",
            "--option=value1234567890",
            "OPTIONS=value1234567890",
            "0x0000000012345678",
            "host-name.example1",
            "mod1.Backend_1234567890",
            "https://example.com/abc1234567890",
            "localhost:8080",
            "host1234:AAH1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tUv",
            concat!("123456789:", "AAH1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tUv:x"),
            "short1a",
            "abcdefghijklmnopqrst",
            "12345678901234567890",
            "token with spaces 1234567",
            "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmg\n-----END CERTIFICATE-----",
        ] {
            assert!(!credential_shaped(v), "{v}");
        }
    }

    #[test]
    fn json_keeps_everything_but_its_credential_fields() {
        let token = concat!("ghp_", "0123456789abcdefghijABCDEFGHIJ012345");
        let json = format!(
            r#"{{"type": "external_account", "private_key_id": "{key_id}",
            "client_secret": "{secret}", "token_uri": "https://oauth2.example/token",
            "credential_source": {{"executable": {{"command": "/tmp/run.sh --token abc"}}}},
            "token": ["{token}"], "note": "{token}"}}"#,
            key_id = concat!("0123456789abcdef", "0123456789abcdef01234567"),
            secret = concat!("GOCSPX-", "0123456789abcdefWXYZ"),
        );
        let got = json_summarised(&json).unwrap();
        for hidden in [
            r#""private_key_id": <hidden credential, 40 characters, ending 4567>"#,
            r#""client_secret": <hidden credential, 27 characters, ending WXYZ>"#,
        ] {
            assert!(got.contains(hidden), "{hidden} in {got}");
        }
        for kept in [
            r#""token_uri": "https://oauth2.example/token""#,
            r#""command": "/tmp/run.sh --token abc""#,
            // Under a name that is not secret, or not a field's own value.
            &format!(r#""note": "{token}""#),
            &format!(r#""token": ["{token}"]"#),
        ] {
            assert!(got.contains(kept), "{kept} in {got}");
        }
        assert!(!got.contains("GOCSPX-0123"), "{got}");
        assert!(json_summarised("not json {").is_none());
        assert!(json_summarised(r#""a string""#).is_none());
    }

    #[test]
    fn base64_json_is_read_back() {
        use base64::Engine;
        let json = r#"{"type":"service_account","client_email":"a@b.example"}"#;
        for engine in [
            base64::engine::general_purpose::STANDARD,
            base64::engine::general_purpose::URL_SAFE_NO_PAD,
        ] {
            let encoded = engine.encode(json);
            assert_eq!(base64_json(&encoded).as_deref(), Some(json));
        }
        assert!(base64_json("dGhpcyBpcyBhIHRlc3Qga2V5MQ==").is_none());
        assert!(base64_json(concat!("ghp_", "0123456789abcdefghijABCDEFGHIJ012345")).is_none());
    }

    #[test]
    fn an_address_shows_all_but_its_credentials_as_written() {
        let summary = credential_summary("S3cr3tPassw0rd2024");
        assert_eq!(
            address_summarised("postgres://app:S3cr3tPassw0rd2024@db.example:5432/app"),
            format!("postgres://app:{summary}@db.example:5432/app")
        );
        let token = concat!("ghp_", "0123456789abcdefghijABCDEFGHIJ012345");
        assert_eq!(
            address_summarised(&format!(
                "https://{token}@git.example/a/{token}?api_key={token}&next={token}#{token}"
            )),
            format!(
                "https://{}@git.example/a/{token}?api_key={}&next={token}#{token}",
                credential_summary(token),
                credential_summary(token)
            )
        );
        // Ambiguous or non-credential parts, and text that is not an
        // address, are kept as written.
        for raw in [
            "https://user:pw 1@host.example/x",
            "https://a:S3cr3tPassw0rd2024@b@c.example/",
            "HTTPS://Host.EXAMPLE/a/../b?x=1",
            concat!("http://h.example/p#frag?api_key=", "S3cr3tPassw0rd2024"),
            "user:S3cr3tPassw0rd2024@host",
            "not an address",
        ] {
            assert_eq!(address_summarised(raw), raw);
        }
    }

    #[test]
    fn a_hidden_credential_is_named_with_its_length_and_end() {
        assert_eq!(
            credential_summary(concat!("glpat-", "0123456789abcdefABCD")),
            "<hidden credential, 26 characters, ending ABCD>"
        );
        let pem = concat!(
            "-----BEGIN PRIVATE",
            " KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\nAQEFAASC==\n-----END PRIVATE KEY-----"
        );
        assert_eq!(
            credential_summary(pem),
            format!(
                "<hidden private key, {} characters, ending SC==>",
                pem.chars().count()
            )
        );
    }

    #[test]
    fn only_the_accept_button_is_a_yes() {
        assert!(accepted(
            &rfd::MessageDialogResult::Custom("Continue".into()),
            "Continue"
        ));
        assert!(!accepted(
            &rfd::MessageDialogResult::Custom(CANCEL.into()),
            "Continue"
        ));
        // A closed, cancelled or failed alert, or the plain Ok / Yes / No
        // results, are not a yes.
        assert!(!accepted(&rfd::MessageDialogResult::Cancel, "Continue"));
        assert!(!accepted(&rfd::MessageDialogResult::Ok, "Continue"));
        assert!(!accepted(&rfd::MessageDialogResult::Yes, "Continue"));
        assert!(!accepted(&rfd::MessageDialogResult::No, "Continue"));
    }

    #[test]
    fn a_failed_or_cancelled_alert_is_a_no_for_every_question() {
        // The alert reports a failure, a system cancel and an unknown answer
        // as `Cancel`; the answer is read without any remapping of it.
        for accept in ["Allow", "Start", "Connect", "Continue", "Dictate Anyway"] {
            assert!(!accepted(&rfd::MessageDialogResult::default(), accept));
            assert!(!accepted(&rfd::MessageDialogResult::Cancel, accept));
            assert!(accepted(
                &rfd::MessageDialogResult::Custom(accept.into()),
                accept
            ));
        }
    }

    #[test]
    fn a_question_counts_as_shown_until_it_is_answered() {
        let before = question_shown();
        {
            let _a = Shown::start();
            assert!(question_shown());
            {
                let _b = Shown::start();
                assert!(question_shown());
            }
            assert!(question_shown());
        }
        assert_eq!(question_shown(), before);
    }

    #[tokio::test]
    async fn a_native_panel_counts_as_shown_until_it_closes() {
        let before = question_shown();
        let inside = while_shown(async { question_shown() }).await;
        assert!(inside);
        assert_eq!(question_shown(), before);
    }
}
