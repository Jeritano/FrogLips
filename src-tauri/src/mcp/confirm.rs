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
