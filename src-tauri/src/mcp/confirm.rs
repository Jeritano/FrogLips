//! Native yes/no questions the webview cannot answer for the user.

use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

/// Label of the safe choice. It is the first button, so Return picks it.
pub(crate) const CANCEL: &str = "Cancel";

/// Buttons for a risky question: Cancel first (the Return-key default), then
/// the accepting action.
fn buttons(accept: &str) -> MessageDialogButtons {
    MessageDialogButtons::OkCancelCustom(CANCEL.into(), accept.into())
}

/// Only a press of the accepting button counts as yes.
fn accepted(result: &MessageDialogResult, accept: &str) -> bool {
    matches!(result, MessageDialogResult::Custom(label) if label == accept && label != CANCEL)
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
/// Room the menu bar and the Dock may take from a screen.
const SCREEN_RESERVED: f32 = 190.0;
/// Screen height assumed when it cannot be read.
const FALLBACK_SCREEN: f32 = 768.0;

/// Whether an alert with `title` and `message` shows whole, buttons
/// included, on the smallest screen attached. The native alert cannot scroll,
/// so longer text is refused, never cut.
pub(crate) fn fits(title: &str, message: &str) -> bool {
    fits_on(title, message, smallest_screen_height())
}

fn fits_on(title: &str, message: &str, screen: f32) -> bool {
    alert_height(title, message) <= screen - SCREEN_RESERVED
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

/// Height in points of the smallest screen attached.
fn smallest_screen_height() -> f32 {
    if cfg!(test) {
        return FALLBACK_SCREEN;
    }
    #[cfg(target_os = "macos")]
    {
        use core_graphics::display::CGDisplay;
        if let Some(h) = CGDisplay::active_displays()
            .ok()
            .into_iter()
            .flatten()
            .map(|id| CGDisplay::new(id).bounds().size.height)
            .filter(|h| *h > 0.0)
            .reduce(f64::min)
        {
            return h as f32;
        }
    }
    FALLBACK_SCREEN
}

/// `s` in double quotes, with every character that would not show as itself,
/// or could be mistaken for another, escaped: quotes, backslashes, control and
/// format characters (direction overrides, zero-width), spaces other than a
/// plain one, combining marks, letters that draw as blank space, symbols and
/// emoji, right-to-left letters (they reorder the text around them), and
/// letters of another script inside a Latin word.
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
        let latin = chars[i..end].iter().any(|&c| latin_letter(c));
        for j in i..end {
            let c = chars[j];
            keep[j] = c.is_ascii() || !latin || latin_letter(c);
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

/// A letter or digit that draws as itself in one left-to-right line and is
/// not a look-alike form of another (full-width, letter-like and number
/// forms, modifier and small-capital letters).
fn visible_letter(c: char) -> bool {
    let u = c as u32;
    c.is_alphanumeric()
        && u <= 0xFFFF
        && c.escape_debug().next() != Some('\\')
        && !draws_blank(c)
        && !matches!(
            u,
            0x02B0..=0x02FF
                | 0x0590..=0x08FF
                | 0x1D00..=0x1DBF
                | 0x2100..=0x218F
                | 0xFB1D..=0xFDFF
                | 0xFE70..=0xFEFF
                | 0xFF00..=0xFFEF
        )
}

/// A letter of the Latin script.
fn latin_letter(c: char) -> bool {
    c.is_ascii_alphabetic()
        || (c.is_alphabetic() && matches!(c as u32, 0x00C0..=0x024F | 0x1E00..=0x1EFF))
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

/// Whether `v` reads as one opaque credential and nothing else: a private key
/// block, a signed token, or one run of token characters (letters, digits,
/// `_ - + =`, with both letters and digits) that cannot name a file, host,
/// address, option, variable or command. Such a value matters only as data,
/// so a confirmation may summarise it.
pub(crate) fn credential_shaped(v: &str) -> bool {
    private_key_body(v).is_some() || token_shaped(v)
}

fn token_shaped(v: &str) -> bool {
    let token_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-');
    if v.len() < CREDENTIAL_MIN
        || !v.starts_with(|c: char| c.is_ascii_alphanumeric())
        || v.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("0x"))
        || !v.chars().any(|c| c.is_ascii_alphabetic())
        || !v.chars().any(|c| c.is_ascii_digit())
    {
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
    // `NAME=value` would set a variable in a shell; trailing `=` is padding.
    let assignment = v.split_once('=').is_some_and(|(k, rest)| {
        k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            && !rest.trim_end_matches('=').is_empty()
    });
    !assignment && v.chars().all(|c| token_char(c) || matches!(c, '+' | '='))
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

/// Ask in a native warning dialog whose default button is Cancel. Closing the
/// dialog, Return, Escape or any failure counts as Cancel, and a question that
/// cannot be shown whole is not asked.
pub(crate) async fn ask(
    app: &tauri::AppHandle,
    title: &str,
    message: String,
    accept: &str,
) -> bool {
    if !fits(title, &message) {
        return false;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let accept_owned = accept.to_string();
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(buttons(accept))
        .show_with_result(move |r| {
            let _ = tx.send(accepted(&r, &accept_owned));
        });
    rx.await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_is_the_first_and_default_button() {
        match buttons("Continue") {
            MessageDialogButtons::OkCancelCustom(first, second) => {
                assert_eq!(first, CANCEL);
                assert_eq!(second, "Continue");
            }
            _ => panic!("unexpected button set"),
        }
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
        let launch = "'gh' wants to run a program on this Mac.\n\nProgram: \"npx\"\n\
                      Arguments: \"-y\" \"@modelcontextprotocol/server-github\"\n\
                      Variables:\n  GITHUB_TOKEN = <hidden credential, 40 characters, ending abcd>\n\n\
                      It runs as you, with your access to files and the network, and its tools \
                      are offered to the agent. While it is turned on, Froglips starts it at \
                      every launch. You are asked again if the program, its arguments or any \
                      variable changes.";
        assert!(fits_on(title, launch, 640.0));
        assert!(fits_on(title, &"word ".repeat(300), 1117.0));
        // One line of wide letters is as tall as it draws, not as it counts.
        for wide in ["W", "\u{4E2D}", "m"] {
            let text = wide.repeat(2300);
            assert!(!fits_on(title, &text, 1117.0), "{wide}");
        }
        // Emoji are shown as codes, which are counted in full.
        let emoji = shown(&"\u{1F600}".repeat(2300));
        assert!(emoji.is_ascii() && !fits_on(title, &emoji, 1117.0));
        // Many short lines are as tall as a long one.
        assert!(!fits_on(title, &"x\n".repeat(60), 1117.0));
        assert!(!fits_on(title, &"x".repeat(3000), 768.0));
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
            "\u{6587}\u{4EF6}",
            "caf\u{E9}",
        ] {
            assert_eq!(shown(word), format!("\"{word}\""));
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
            pem,
            &pem.replace('\n', "\\n"),
        ] {
            assert!(credential_shaped(v), "{v}");
        }
        for v in [
            "abc;echo${IFS}done1234567",
            "/opt/data/key1234567890ab",
            "Users/someone/creds0000000001",
            "~/creds0000000000000001",
            ".creds00000000000000001",
            "section.name1234567890",
            "--option=value1234567890",
            "OPTIONS=value1234567890",
            "0x0000000012345678",
            "host-name.example1",
            "mod1.Backend_1234567890",
            "https://example.com/abc1234567890",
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
            &MessageDialogResult::Custom("Continue".into()),
            "Continue"
        ));
        assert!(!accepted(
            &MessageDialogResult::Custom(CANCEL.into()),
            "Continue"
        ));
        // A closed dialog, or the plain Ok / Yes results, are not a yes.
        assert!(!accepted(&MessageDialogResult::Cancel, "Continue"));
        assert!(!accepted(&MessageDialogResult::Ok, "Continue"));
        assert!(!accepted(&MessageDialogResult::Yes, "Continue"));
    }
}
