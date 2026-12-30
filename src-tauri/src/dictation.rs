//! Native voice dictation — AVAudioEngine mic tap → SFSpeechRecognizer.
//!
//! Why app-side and not `webkitSpeechRecognition` in the webview: WebKit
//! gates the JS SpeechRecognition API on a UIDelegate permission callback
//! that wry (0.55) does not implement, so the request is default-denied
//! INSIDE the webview — macOS TCC is never consulted and no permission
//! prompt ever appears. Running recognition here makes the standard TCC
//! prompts fire (NSMicrophoneUsageDescription +
//! NSSpeechRecognitionUsageDescription are in Info.plist, and the hardened
//! runtime carries com.apple.security.device.microphone).
//!
//! Event contract with src/components/ChatInput.tsx:
//!   dictation-partial : String — cumulative transcript for this session
//!                       (the recognizer starts over after a pause; the
//!                       finished parts are kept here, see [`Transcript`])
//!   dictation-end     : ()     — session finished (stop or final result)
//!   dictation-error   : String — error code/message; session is dead
//!
//! Recognition is on-device when the recognizer supports it (Apple Silicon
//! with downloaded dictation assets) — audio never leaves the machine, which
//! matches the local-first posture of the app. Otherwise Apple's speech
//! service is used, same as system dictation. That traffic is made by the
//! system, not this app, so the app's proxy cannot carry it: while a proxy is
//! set the user is asked first (once per session and proxy), and while
//! outbound is held it is refused ([`server_recognition`]). The rule is
//! checked again after the answer and when the session starts, and a session
//! on Apple's service stops when a later proxy or hold change fails it.

#![cfg(target_os = "macos")]

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};
use objc2_avf_audio::{AVAudioEngine, AVAudioInputNode};
use objc2_speech::{
    SFSpeechAudioBufferRecognitionRequest, SFSpeechRecognitionTask, SFSpeechRecognizer,
    SFSpeechRecognizerAuthorizationStatus,
};
use parking_lot::Mutex;
use tauri::{AppHandle, Emitter};

/// Live session objects. The ObjC classes used here (AVAudioEngine,
/// SFSpeechRecognitionTask, recognition request) have no main-thread
/// affinity — Apple's canonical dictation sample appends buffers from the
/// audio render thread and stops from arbitrary queues. The wrapper is
/// only ever touched under the SESSION mutex.
struct ActiveSession {
    engine: Retained<AVAudioEngine>,
    input: Retained<AVAudioInputNode>,
    request: Retained<SFSpeechAudioBufferRecognitionRequest>,
    task: Retained<SFSpeechRecognitionTask>,
    /// Set before an intentional stop so the result handler can tell a
    /// user-initiated teardown from a recognition failure.
    stopping: Arc<AtomicBool>,
    /// The audio goes to Apple's speech service, not only this Mac.
    server: bool,
    app: AppHandle,
}
// SAFETY: see ActiveSession doc — cross-thread use of these specific
// classes is the documented Apple pattern; all access is mutex-serialized.
unsafe impl Send for ActiveSession {}

static SESSION: Mutex<Slot<ActiveSession>> = Mutex::new(Slot(None));
/// The number of the newest session. A result handler with an older number
/// says nothing, so a replaced session cannot end the one that replaced it.
static LATEST: AtomicU64 = AtomicU64::new(0);

/// The one live session and its number. `S` stands in for the system objects.
struct Slot<S>(Option<(u64, S)>);

impl<S> Slot<S> {
    /// Number a new session and hand back the one it replaces. Keep the lock
    /// until [`Slot::put`], so two starts cannot both fill the slot.
    fn claim(&mut self, latest: &AtomicU64) -> (u64, Option<S>) {
        let id = latest.fetch_add(1, Ordering::AcqRel) + 1;
        (id, self.take())
    }

    fn put(&mut self, id: u64, session: S) {
        self.0 = Some((id, session));
    }

    fn take(&mut self) -> Option<S> {
        self.0.take().map(|(_, s)| s)
    }

    /// The live session, only if it still is session `id`.
    fn take_own(&mut self, id: u64) -> Option<S> {
        if self.0.as_ref().is_some_and(|(live, _)| *live == id) {
            self.take()
        } else {
            None
        }
    }

    fn get(&self) -> Option<&S> {
        self.0.as_ref().map(|(_, s)| s)
    }
}

/// Release the microphone of a session: tap off, engine stopped.
fn close_mic(s: &ActiveSession) {
    s.stopping.store(true, Ordering::Release);
    // SAFETY: the session keeps both objects alive, and both calls are allowed
    // when the tap is already off or the engine already stopped.
    unsafe {
        s.input.removeTapOnBus(0);
        s.engine.stop();
    }
}

/// Release session `id` once the recognizer has ended it by itself. On its
/// own thread: the caller is the recognizer's result handler, which may run
/// while [`start`] still holds the slot.
fn release_ended(id: u64) {
    std::thread::spawn(move || {
        let ended = SESSION.lock().take_own(id);
        if let Some(s) = ended {
            close_mic(&s);
        }
    });
}

/// False for the format of a Mac without an input device. Installing a tap
/// with it raises an Objective-C exception, which ends the app.
fn input_usable(sample_rate: f64, channels: u32) -> bool {
    sample_rate > 0.0 && channels > 0
}

/// Everything heard in one session. After a pause the recognizer finishes the
/// utterance and reports the next one from an empty text, so the finished ones
/// are kept here and the window always gets the whole transcript.
#[derive(Default)]
struct Transcript {
    done: String,
    current: String,
    /// The recognizer marked `current` as a finished utterance.
    finished: bool,
}

impl Transcript {
    /// Take the recognizer's latest text and return the whole transcript.
    /// `finished` is true when the recognizer closed the utterance with it.
    fn update(&mut self, text: &str, finished: bool) -> String {
        let text = text.trim();
        // The last result of a session can be empty; what was heard stays.
        if !text.is_empty() {
            if self.starts_over(text) {
                let whole = self.whole();
                self.done = whole;
            }
            self.current = text.to_string();
            self.finished = finished;
        } else if finished {
            self.finished = true;
        }
        self.whole()
    }

    /// Is `text` the start of a new utterance, rather than a longer or
    /// corrected version of the current one?
    fn starts_over(&self, text: &str) -> bool {
        let old = words(&self.current);
        let new = words(text);
        if old.is_empty() {
            return false;
        }
        let same = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
        if self.finished {
            // Some recognizers go on from the finished text, or send it once
            // more with corrections: most of it is then still there.
            // A shorter text must keep more than half: the first word of the next
            // sentence may repeat the first word of a short one.
            return same * 2 < old.len()
                || new.len() + 1 < old.len()
                || (new.len() < old.len() && same * 2 <= old.len());
        }
        // Not marked as finished: a correction changes a few words, it does
        // not drop most of them and begin with another one.
        same == 0 && old.len() >= 3 && new.len() * 2 <= old.len()
    }

    fn whole(&self) -> String {
        match (self.done.is_empty(), self.current.is_empty()) {
            (true, _) => self.current.clone(),
            (_, true) => self.done.clone(),
            _ => format!("{} {}", self.done, self.current),
        }
    }
}

/// The words of a text, without case and punctuation.
fn words(text: &str) -> Vec<String> {
    text.split_whitespace()
        .map(|w| {
            w.chars()
                .filter(|c| c.is_alphanumeric())
                .flat_map(char::to_lowercase)
                .collect::<String>()
        })
        .filter(|w| !w.is_empty())
        .collect()
}

fn emit_error(app: &AppHandle, msg: &str) {
    let _ = app.emit("dictation-error", msg.to_string());
}

/// Request microphone TCC access. Blocks (bounded) on the user's answer the
/// first time; instant on every later call.
fn ensure_mic_access() -> Result<(), String> {
    // SAFETY: documented AVFoundation calls. The system copies the handler, which
    // owns the channel it answers on, so a late answer is safe too.
    unsafe {
        let Some(media) = AVMediaTypeAudio else {
            return Err("this Mac has no audio capture".into());
        };
        match AVCaptureDevice::authorizationStatusForMediaType(media) {
            AVAuthorizationStatus::Authorized => return Ok(()),
            AVAuthorizationStatus::NotDetermined => {}
            _ => {
                return Err(
                    "mic-denied: microphone access is blocked for Froglips — enable it in \
                     System Settings → Privacy & Security → Microphone"
                        .into(),
                )
            }
        }
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        let handler = RcBlock::new(move |granted: objc2::runtime::Bool| {
            let _ = tx.send(granted.as_bool());
        });
        AVCaptureDevice::requestAccessForMediaType_completionHandler(media, &handler);
        match rx.recv_timeout(std::time::Duration::from_secs(120)) {
            Ok(true) => Ok(()),
            Ok(false) => Err("mic-denied: microphone permission was declined".into()),
            Err(_) => Err("mic-denied: timed out waiting for the permission prompt".into()),
        }
    }
}

/// Request speech-recognition TCC access (separate service from the mic).
fn ensure_speech_access() -> Result<(), String> {
    // SAFETY: documented Speech calls. The system copies the handler, which owns
    // the channel it answers on, so a late answer is safe too.
    unsafe {
        match SFSpeechRecognizer::authorizationStatus() {
            SFSpeechRecognizerAuthorizationStatus::Authorized => return Ok(()),
            SFSpeechRecognizerAuthorizationStatus::NotDetermined => {}
            _ => {
                return Err(
                    "speech-denied: speech recognition is blocked for Froglips — enable it in \
                     System Settings → Privacy & Security → Speech Recognition"
                        .into(),
                )
            }
        }
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        let handler = RcBlock::new(move |status: SFSpeechRecognizerAuthorizationStatus| {
            let _ = tx.send(status == SFSpeechRecognizerAuthorizationStatus::Authorized);
        });
        SFSpeechRecognizer::requestAuthorization(&handler);
        match rx.recv_timeout(std::time::Duration::from_secs(120)) {
            Ok(true) => Ok(()),
            Ok(false) => Err("speech-denied: speech recognition permission was declined".into()),
            Err(_) => Err("speech-denied: timed out waiting for the permission prompt".into()),
        }
    }
}

/// Whether dictation may use Apple's speech service, which gets the audio
/// over the user's own connection whatever proxy the app uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerRecognition {
    /// No proxy is set, or the user agreed for this one.
    Allowed,
    /// A proxy is set: ask the user first. Holds that proxy.
    Ask(String),
    /// Outbound is held: never, whatever was agreed. Holds the message.
    Refused(String),
}

/// Prefix of the error when the user did not agree to Apple's speech service.
pub const DECLINED: &str = "speech-declined";
/// Prefix of the error while outbound connections are held.
pub const HELD: &str = "speech-held";

/// The rule for Apple's speech service: `held` is why outbound is held, if it
/// is, `proxy` the proxy in effect, and `agreed` the proxy the user already
/// agreed to bypass this session.
pub fn server_recognition(
    held: Option<String>,
    proxy: Option<String>,
    agreed: Option<&str>,
) -> ServerRecognition {
    if let Some(reason) = held {
        return ServerRecognition::Refused(format!(
            "{HELD}: this Mac cannot recognise speech by itself, so dictation would send \
             the audio to Apple directly, and outbound connections are held: {reason}"
        ));
    }
    match proxy {
        None => ServerRecognition::Allowed,
        Some(p) if agreed == Some(p.as_str()) => ServerRecognition::Allowed,
        Some(p) => ServerRecognition::Ask(p),
    }
}

/// The proxy for which the user agreed to Apple's speech service this session.
static AGREED: Mutex<Option<String>> = Mutex::new(None);

/// [`server_recognition`] for the proxy and hold in effect now.
fn current_rule(agreed: &Mutex<Option<String>>) -> ServerRecognition {
    let agreed = agreed.lock().clone();
    server_recognition(
        crate::net::outbound_hold(),
        crate::net::proxy_url(),
        agreed.as_deref(),
    )
}

/// Why Apple's speech service may not be used now, if it may not.
fn server_refusal(rule: ServerRecognition) -> Option<String> {
    match rule {
        ServerRecognition::Allowed => None,
        ServerRecognition::Refused(message) => Some(message),
        ServerRecognition::Ask(_) => Some(format!(
            "{DECLINED}: the proxy setting changed, and dictation would send the audio to \
             Apple's speech service past it; start dictation again to be asked"
        )),
    }
}

/// Why a session whose audio goes to Apple's speech service (`server`) may
/// not start, or must stop, under the setting in effect now.
fn server_stop_reason(server: bool) -> Option<String> {
    server
        .then(|| server_refusal(current_rule(&AGREED)))
        .flatten()
}

/// True when this Mac can recognise speech without Apple's speech service.
fn on_device_available() -> bool {
    // SAFETY: makes a recognizer of its own and reads one of its properties.
    unsafe { SFSpeechRecognizer::new().supportsOnDeviceRecognition() }
}

/// Start dictation, asking first when it would send the audio to Apple's
/// speech service past the proxy. Refused while outbound is held.
pub async fn start_checked(app: AppHandle) -> Result<(), String> {
    static WATCH: std::sync::Once = std::sync::Once::new();
    WATCH.call_once(|| crate::net::on_route_change(route_changed));
    let on_device = tauri::async_runtime::spawn_blocking(on_device_available)
        .await
        .map_err(|e| e.to_string())?;
    let allow_server = !on_device && admit_server(&app).await?;
    tauri::async_runtime::spawn_blocking(move || start(app, allow_server))
        .await
        .map_err(|e| e.to_string())?
}

/// Apply [`server_recognition`]: Ok when Apple's speech service may be used.
async fn admit_server(app: &AppHandle) -> Result<bool, String> {
    admit_with(&AGREED, |_proxy| {
        let message = "This Mac cannot recognise speech by itself, so dictation sends \
             your voice to Apple's speech service. That connection is made by macOS, \
             directly over your network, not through the proxy set in the Privacy \
             panel."
            .to_string();
        crate::mcp::confirm::ask(
            app,
            "Send dictation past the proxy?",
            message,
            "Dictate Anyway",
        )
    })
    .await
    .map(|()| true)
}

/// Ask through `ask` while the rule says to. A yes covers only the proxy it
/// was asked about, and the rule is applied again to the setting in effect
/// after the answer: a hold refuses, another proxy is asked about.
async fn admit_with<F, Fut>(agreed: &Mutex<Option<String>>, mut ask: F) -> Result<(), String>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    loop {
        match current_rule(agreed) {
            ServerRecognition::Allowed => return Ok(()),
            ServerRecognition::Refused(message) => return Err(message),
            ServerRecognition::Ask(proxy) => {
                if !ask(proxy.clone()).await {
                    return Err(format!(
                        "{DECLINED}: dictation was not started, because it would bypass the proxy"
                    ));
                }
                *agreed.lock() = Some(proxy);
            }
        }
    }
}

/// After a proxy or hold change: stop a session on Apple's speech service
/// that the rule no longer allows, and tell the window why.
fn route_changed() {
    let mut slot = SESSION.lock();
    let Some(why) = slot.get().and_then(|s| server_stop_reason(s.server)) else {
        return;
    };
    let Some(s) = slot.take() else {
        return;
    };
    LATEST.fetch_add(1, Ordering::AcqRel);
    drop(slot);
    // The reason goes first, so the window shows it rather than a plain end.
    emit_error(&s.app, &why);
    close_mic(&s);
    // SAFETY: the session keeps the task alive; an ended task ignores this.
    unsafe { s.task.cancel() };
}

/// Start a dictation session. Idempotent-ish: a second start while one is
/// live tears the old one down first (the frontend toggle should prevent
/// this, but a stale session must never wedge the mic). Without
/// `allow_server`, only on-device recognition may run.
fn start(app: AppHandle, allow_server: bool) -> Result<(), String> {
    stop_internal(false);
    ensure_mic_access()?;
    ensure_speech_access()?;

    // SAFETY: documented AVFoundation and Speech calls on objects made here. The
    // engine and the recognizer copy the two handlers, which own what they use;
    // the pointers a handler is given are valid while it runs, and those of the
    // result handler may be nil, which `as_ref` checks.
    unsafe {
        let recognizer = SFSpeechRecognizer::new();
        if !recognizer.isAvailable() {
            return Err(
                "speech-unavailable: the system speech recognizer is not available \
                 (check System Settings → Keyboard → Dictation)"
                    .into(),
            );
        }

        let request = SFSpeechAudioBufferRecognitionRequest::new();
        request.setShouldReportPartialResults(true);
        // The audio goes to Apple's speech service unless this is set.
        let server = !recognizer.supportsOnDeviceRecognition();
        if !server {
            request.setRequiresOnDeviceRecognition(true);
        } else if !allow_server {
            return Err(format!(
                "{DECLINED}: on-device recognition is not available right now; start \
                 dictation again"
            ));
        }

        let engine = AVAudioEngine::new();
        let input: Retained<AVAudioInputNode> = engine.inputNode();
        let format = input.inputFormatForBus(0);
        if !input_usable(format.sampleRate(), format.channelCount()) {
            return Err("speech-unavailable: no microphone is connected".into());
        }

        // Mic buffers → recognition request. Runs on the audio render thread.
        let tap_request = request.clone();
        let tap = RcBlock::new(
            move |buf: std::ptr::NonNull<objc2_avf_audio::AVAudioPCMBuffer>,
                  _when: std::ptr::NonNull<objc2_avf_audio::AVAudioTime>| {
                tap_request.appendAudioPCMBuffer(buf.as_ref());
            },
        );
        // The generated binding takes the tap as a raw `*mut DynBlock`.
        input.installTapOnBus_bufferSize_format_block(
            0,
            1024,
            Some(&format),
            &*tap as *const _ as *mut _,
        );

        engine.prepare();
        if let Err(e) = engine.startAndReturnError() {
            input.removeTapOnBus(0);
            return Err(format!("audio-engine: {}", e.localizedDescription()));
        }

        // Checked again while holding the session slot, so a proxy or hold
        // change either fails this check or finds the session and stops it.
        let mut slot = SESSION.lock();
        if let Some(why) = server_stop_reason(server) {
            drop(slot);
            input.removeTapOnBus(0);
            engine.stop();
            return Err(why);
        }

        // A start that ran alongside this one may have filled the slot.
        let (id, replaced) = slot.claim(&LATEST);
        if let Some(old) = replaced {
            close_mic(&old);
            old.task.cancel();
        }

        let stopping = Arc::new(AtomicBool::new(false));
        let handler_app = app.clone();
        let handler_stopping = stopping.clone();
        let transcript = Mutex::new(Transcript::default());
        let handler = RcBlock::new(
            move |result: *mut objc2_speech::SFSpeechRecognitionResult,
                  error: *mut objc2_foundation::NSError| {
                if LATEST.load(Ordering::Acquire) != id {
                    return;
                }
                if let Some(result) = result.as_ref() {
                    let text = result.bestTranscription().formattedString().to_string();
                    let last = result.isFinal();
                    // Only the result that closes an utterance has metadata.
                    let finished = last || result.speechRecognitionMetadata().is_some();
                    let whole = transcript.lock().update(&text, finished);
                    let _ = handler_app.emit("dictation-partial", whole);
                    if last {
                        let _ = handler_app.emit("dictation-end", ());
                        release_ended(id);
                        return;
                    }
                }
                if let Some(error) = error.as_ref() {
                    if handler_stopping.load(Ordering::Acquire) {
                        // endAudio() after a stop surfaces a benign
                        // "no speech detected"-class error — that is the
                        // normal teardown path, not a failure.
                        let _ = handler_app.emit("dictation-end", ());
                    } else {
                        emit_error(&handler_app, &error.localizedDescription().to_string());
                    }
                    release_ended(id);
                }
            },
        );
        let task: Retained<SFSpeechRecognitionTask> =
            recognizer.recognitionTaskWithRequest_resultHandler(&request, &handler);

        slot.put(
            id,
            ActiveSession {
                engine,
                input,
                request,
                task,
                stopping,
                server,
                app,
            },
        );
    }
    Ok(())
}

/// Stop the live session (no-op when none).
pub fn stop() {
    stop_internal(true);
}

fn stop_internal(graceful: bool) {
    let mut slot = SESSION.lock();
    if !graceful {
        // A new start follows: nothing from an earlier session may reach it.
        LATEST.fetch_add(1, Ordering::AcqRel);
    }
    let Some(s) = slot.take() else {
        return;
    };
    drop(slot);
    close_mic(&s);
    // SAFETY: the session keeps the request and the task alive; ended ones ignore
    // these calls.
    unsafe {
        if graceful {
            // Let the recognizer flush a final result for audio already
            // captured; the result handler emits dictation-end.
            s.request.endAudio();
        } else {
            s.task.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feed results as (text, closes the utterance); return the last transcript.
    fn heard(results: &[(&str, bool)]) -> String {
        let mut t = Transcript::default();
        let mut whole = String::new();
        for (text, finished) in results {
            whole = t.update(text, *finished);
        }
        whole
    }

    #[test]
    fn words_before_a_pause_are_kept() {
        assert_eq!(
            heard(&[
                ("The", false),
                ("The weather is", false),
                ("The weather is sunny today", true),
                ("My", false),
                ("My green frog", false),
                ("My green frog likes swimming", true),
                ("Yes", false),
            ]),
            "The weather is sunny today My green frog likes swimming Yes"
        );
        // Also when the recognizer starts over without closing the utterance.
        assert_eq!(
            heard(&[
                ("The weather is sunny today", false),
                ("My", false),
                ("My green frog", false),
            ]),
            "The weather is sunny today My green frog"
        );
        // A next sentence that begins with the same word is still a new one.
        assert_eq!(
            heard(&[
                ("The weather is sunny today", true),
                ("The", false),
                ("The frog swims", false),
            ]),
            "The weather is sunny today The frog swims"
        );
    }

    #[test]
    fn a_short_sentence_is_kept_when_the_next_begins_with_the_same_word() {
        assert_eq!(
            heard(&[("I agree", true), ("I", false), ("I will send it", false)]),
            "I agree I will send it"
        );
    }

    #[test]
    fn a_session_is_released_only_by_its_own_number() {
        let latest = AtomicU64::new(0);
        let mut slot = Slot(None);
        let (first, none) = slot.claim(&latest);
        assert!(none.is_none());
        slot.put(first, "first");
        // A second start replaces the live session and outnumbers it.
        let (second, replaced) = slot.claim(&latest);
        assert_eq!(replaced, Some("first"));
        slot.put(second, "second");
        assert_ne!(latest.load(Ordering::Acquire), first);
        // The replaced session ending by itself leaves the new one alone.
        assert_eq!(slot.take_own(first), None);
        assert_eq!(slot.get(), Some(&"second"));
        assert_eq!(slot.take_own(second), Some("second"));
        assert!(slot.get().is_none());
    }

    #[test]
    fn a_mac_without_a_microphone_gets_no_tap() {
        assert!(!input_usable(0.0, 0));
        assert!(!input_usable(0.0, 1));
        assert!(!input_usable(48_000.0, 0));
        assert!(input_usable(48_000.0, 1));
    }

    #[test]
    fn corrections_and_longer_texts_replace_the_current_one() {
        assert_eq!(
            heard(&[("Found", false), ("Phone the", false)]),
            "Phone the"
        );
        assert_eq!(
            heard(&[
                ("I like two frogs", false),
                ("I like to", false),
                ("I like to swim", false),
            ]),
            "I like to swim"
        );
        // A recognizer that goes on from the finished text.
        assert_eq!(
            heard(&[
                ("the weather is sunny", true),
                ("The weather is sunny. My green frog", false),
            ]),
            "The weather is sunny. My green frog"
        );
    }

    #[test]
    fn the_last_result_repeats_or_empties_nothing() {
        // Stopping sends the open utterance once more, closed.
        assert_eq!(
            heard(&[
                ("The weather is sunny today", true),
                ("My green frog", false),
                ("My green frog.", true),
            ]),
            "The weather is sunny today My green frog."
        );
        assert_eq!(heard(&[("hello there", false), ("", true)]), "hello there");
        assert_eq!(heard(&[("", true)]), "");
    }

    #[test]
    fn apples_speech_service_asks_past_a_proxy_and_never_runs_while_held() {
        let tor = || Some("socks5h://127.0.0.1:9050".to_string());
        assert_eq!(
            server_recognition(None, None, None),
            ServerRecognition::Allowed
        );
        assert_eq!(
            server_recognition(None, tor(), None),
            ServerRecognition::Ask(tor().unwrap())
        );
        assert_eq!(
            server_recognition(None, tor(), tor().as_deref()),
            ServerRecognition::Allowed
        );
        // Agreeing for one proxy does not cover another.
        assert_eq!(
            server_recognition(None, tor(), Some("http://10.0.0.5:3128")),
            ServerRecognition::Ask(tor().unwrap())
        );
        let held = server_recognition(
            Some("the settings file could not be read".into()),
            tor(),
            tor().as_deref(),
        );
        assert!(
            matches!(&held, ServerRecognition::Refused(m) if m.starts_with(HELD)),
            "{held:?}"
        );
    }

    #[tokio::test]
    async fn a_yes_counts_only_for_the_setting_in_effect_after_it() {
        let tor = "socks5h://127.0.0.1:9050".to_string();
        let corp = "http://10.0.0.5:3128".to_string();
        crate::net::resume_outbound();
        crate::net::set_proxy(Some(tor.clone()));

        // Nothing changed while asked: one question, and the answer is kept.
        let agreed = Mutex::new(None);
        let mut asked = Vec::new();
        admit_with(&agreed, |p| {
            asked.push(p);
            async { true }
        })
        .await
        .unwrap();
        assert_eq!(asked, std::slice::from_ref(&tor));
        assert_eq!(agreed.lock().as_deref(), Some(tor.as_str()));
        // Later starts under the same proxy are not asked again.
        admit_with(&agreed, |_| async { panic!("asked again") })
            .await
            .unwrap();

        // The proxy changed while the question was open: the new one is asked about.
        let agreed = Mutex::new(None);
        let mut asked = Vec::new();
        admit_with(&agreed, |p| {
            if asked.is_empty() {
                crate::net::set_proxy(Some(corp.clone()));
            }
            asked.push(p);
            async { true }
        })
        .await
        .unwrap();
        assert_eq!(asked, [tor.clone(), corp.clone()]);

        // A hold began while the question was open: refused despite the yes.
        crate::net::set_proxy(Some(tor.clone()));
        let agreed = Mutex::new(None);
        let held = admit_with(&agreed, |_| {
            crate::net::hold_outbound("settings could not be read");
            async { true }
        })
        .await
        .unwrap_err();
        crate::net::resume_outbound();
        assert!(held.starts_with(HELD), "{held}");

        // A no starts nothing and is not kept.
        let agreed = Mutex::new(None);
        let no = admit_with(&agreed, |_| async { false }).await.unwrap_err();
        assert!(no.starts_with(DECLINED), "{no}");
        assert!(agreed.lock().is_none());
        crate::net::set_proxy(None);
    }

    #[test]
    fn a_session_on_apples_service_stops_when_the_setting_no_longer_allows_it() {
        crate::net::resume_outbound();
        crate::net::set_proxy(None);
        // Started with no proxy: allowed, and on-device sessions never stop.
        assert_eq!(server_stop_reason(true), None);
        crate::net::set_proxy(Some("socks5h://127.0.0.1:9050".into()));
        let changed = server_stop_reason(true).unwrap();
        assert!(changed.starts_with(DECLINED), "{changed}");
        assert_eq!(server_stop_reason(false), None);
        crate::net::hold_outbound("settings could not be read");
        let held = server_stop_reason(true).unwrap();
        assert!(held.starts_with(HELD), "{held}");
        assert_eq!(server_stop_reason(false), None);
        crate::net::resume_outbound();
        crate::net::set_proxy(None);
        assert_eq!(server_stop_reason(true), None);
        // With no session there is nothing to stop.
        route_changed();
    }

    #[test]
    fn dictation_is_listed_as_not_covered() {
        assert!(crate::net::NOT_PROXIED
            .iter()
            .any(|e| e.contains("dictation")));
    }
}
