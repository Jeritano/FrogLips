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

/// Most a question may hold, counting each line as at least a full line of
/// the dialog: about a laptop screen's height. The native alert cannot
/// scroll, so longer text is refused, never cut.
const MESSAGE_MAX: usize = 2400;
/// Characters one line costs on top of its own, for its height.
const LINE_COST: usize = 60;

/// Whether `message` fits in one native alert in full.
pub(crate) fn fits(message: &str) -> bool {
    message
        .split('\n')
        .map(|l| l.chars().count() + LINE_COST)
        .sum::<usize>()
        <= MESSAGE_MAX
}

/// `s` in double quotes, with every character that would not show as itself
/// escaped: quotes, backslashes, control and format characters (direction
/// overrides, zero-width), spaces other than a plain one, combining marks and
/// letters that draw as blank space.
pub(crate) fn shown(s: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\'' => out.push(c),
            c if draws_blank(c) => {
                let _ = write!(out, "\\u{{{:x}}}", c as u32);
            }
            c => out.extend(c.escape_debug()),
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

/// Letters and symbols that are printable but draw nothing visible.
fn draws_blank(c: char) -> bool {
    matches!(
        c,
        '\u{115F}' | '\u{1160}' | '\u{3164}' | '\u{FFA0}' | '\u{2800}' | '\u{17B4}' | '\u{17B5}'
    )
}

/// Ask in a native warning dialog whose default button is Cancel. Closing the
/// dialog, Return, Escape or any failure counts as Cancel.
pub(crate) async fn ask(
    app: &tauri::AppHandle,
    title: &str,
    message: String,
    accept: &str,
) -> bool {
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

    #[test]
    fn a_question_fits_only_when_it_can_be_shown_whole() {
        assert!(fits(&"word ".repeat(300)));
        assert!(!fits(&"x".repeat(MESSAGE_MAX)));
        // Many short lines are as tall as a long one.
        assert!(!fits(&"x\n".repeat(MESSAGE_MAX / LINE_COST)));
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
