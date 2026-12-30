import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../lib/tauri-api";
import { startBrowserRecognition, type Recognition } from "./recognition";

const MIC_DENIED =
  "Microphone permission denied. Grant access in System Settings → Privacy & Security → Microphone.";

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** `text` without its first `n` words. */
function dropWords(text: string, n: number): string {
  return n > 0 ? text.split(/\s+/).filter(Boolean).slice(n).join(" ") : text;
}

function describeDictationError(msg: string): string {
  if (msg.startsWith("mic-denied")) return MIC_DENIED;
  if (msg.startsWith("speech-denied"))
    return "Speech Recognition permission denied. Grant access in System Settings → Privacy & Security → Speech Recognition.";
  if (msg.startsWith("speech-unavailable"))
    return "Speech recognition unavailable — enable Dictation in System Settings → Keyboard.";
  // Recognition off this Mac would go to Apple past the proxy.
  if (msg.startsWith("speech-held") || msg.startsWith("speech-declined")) {
    const why = msg.replace(/^speech-[a-z]+:\s*/, "");
    return why.charAt(0).toUpperCase() + why.slice(1);
  }
  return `Voice error: ${msg}`;
}

/**
 * Dictation into the message box. What is said is added after the text that is
 * already there, and an edit made while talking is kept.
 *
 * The app listens itself (natively: AVAudioEngine and SFSpeechRecognizer) and
 * reports what it hears through dictation-* events, because the page's own
 * speech recognition is always refused in the app's webview. That one is used
 * only outside the app, in a browser during development.
 */
export function useDictation({
  textRef,
  setText,
  active,
}: {
  /** The text in the box now. */
  textRef: RefObject<string>;
  setText: (text: string) => void;
  /** False while the chat is hidden: dictation ends then. */
  active: boolean;
}) {
  const [listening, setListening] = useState(false);
  const [voiceErr, setVoiceErr] = useState<string | null>(null);
  const listeningRef = useRef(false);
  const mountedRef = useRef(true);
  // The latest value, for code that resumes after an await.
  const activeRef = useRef(active);
  activeRef.current = active;
  /** True from a mic click until dictation is up or has failed. */
  const startingRef = useRef(false);

  /** The text that what is said is added to. */
  const baseTextRef = useRef("");
  /** The text dictation last put in the box. */
  const lastVoiceTextRef = useRef("");
  /** Words in the latest dictation transcript. */
  const heardWordsRef = useRef(0);
  /** Words of the transcript that came before the last edit by hand. */
  const typedOverRef = useRef(0);

  const browserRef = useRef<Recognition | null>(null);
  const nativeUnsubsRef = useRef<(() => void)[]>([]);
  const nativeActiveRef = useRef(false);

  function cleanupNative() {
    nativeUnsubsRef.current.forEach((u) => u());
    nativeUnsubsRef.current = [];
    nativeActiveRef.current = false;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      browserRef.current?.stop?.();
      if (nativeActiveRef.current) {
        cleanupNative();
        void api.dictationStop().catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Leaving the chat ends dictation, like closing it did. The words already
  // heard stay in the box.
  useEffect(() => {
    if (active) return;
    browserRef.current?.stop?.();
    if (nativeActiveRef.current) void api.dictationStop().catch(() => {});
  }, [active]);

  function startAfterTypedText() {
    const typed = textRef.current;
    baseTextRef.current = typed ? typed + (typed.endsWith(" ") ? "" : " ") : "";
  }

  /** `heard` is everything said since dictation started. */
  function showHeard(heard: string) {
    // The last words can arrive after a send has ended dictation; they must
    // not fill the emptied box again.
    if (!listeningRef.current) return;
    heardWordsRef.current = countWords(heard);
    const combined = dropWords(heard, typedOverRef.current);
    const base = baseTextRef.current;
    const next =
      base && combined && !base.endsWith(" ")
        ? base + " " + combined
        : base + combined;
    lastVoiceTextRef.current = next;
    setText(next);
  }

  /** Returns false when there is no native dictation (outside the app), so the
   *  browser's can be tried. Its own errors are shown here and return true. */
  async function startNative(): Promise<boolean> {
    heardWordsRef.current = 0;
    typedOverRef.current = 0;
    const unsubs: (() => void)[] = [];
    try {
      unsubs.push(
        await listen<string>("dictation-partial", (e) =>
          showHeard((e.payload ?? "").trim()),
        ),
        await listen("dictation-end", () => {
          cleanupNative();
          listeningRef.current = false;
          if (mountedRef.current) setListening(false);
        }),
        await listen<string>("dictation-error", (e) => {
          cleanupNative();
          listeningRef.current = false;
          if (!mountedRef.current) return;
          setListening(false);
          setVoiceErr(describeDictationError(String(e.payload ?? "unknown")));
        }),
      );
      nativeUnsubsRef.current = unsubs;
      await api.dictationStart();
      // The chat was left or closed while the mic was still coming up.
      if (!mountedRef.current || !activeRef.current) {
        cleanupNative();
        void api.dictationStop().catch(() => {});
        return true;
      }
      // Taken now, so text typed during the start is kept.
      startAfterTypedText();
      nativeActiveRef.current = true;
      listeningRef.current = true;
      setListening(true);
      return true;
    } catch (err) {
      unsubs.forEach((u) => u());
      nativeUnsubsRef.current = [];
      const msg = err instanceof Error ? err.message : String(err);
      if (/__TAURI|macos-only/i.test(msg)) return false;
      setVoiceErr(describeDictationError(msg));
      return true;
    }
  }

  function startInBrowser() {
    try {
      startAfterTypedText();
      heardWordsRef.current = 0;
      typedOverRef.current = 0;
      browserRef.current = startBrowserRecognition({
        onHeard: showHeard,
        onError: (code) => {
          listeningRef.current = false;
          if (!mountedRef.current) return;
          if (code === "not-allowed" || code === "service-not-allowed") {
            setVoiceErr(MIC_DENIED);
          } else if (code !== "no-speech") {
            // "no-speech" is only a silence that lasted too long.
            setVoiceErr(`Voice error: ${code}`);
          }
          setListening(false);
        },
        onEnd: () => {
          listeningRef.current = false;
          if (!mountedRef.current) return;
          setListening(false);
        },
      });
      listeningRef.current = true;
      setListening(true);
    } catch (err) {
      setVoiceErr(err instanceof Error ? err.message : String(err));
      listeningRef.current = false;
      setListening(false);
    }
  }

  async function toggleVoice() {
    setVoiceErr(null);
    if (listening) {
      if (nativeActiveRef.current) {
        // The app sends the last words, then dictation-end, which ends it here.
        void api.dictationStop().catch(() => {});
      } else {
        browserRef.current?.stop?.();
      }
      return;
    }
    if (startingRef.current) return;
    startingRef.current = true;
    try {
      if (await startNative()) return;
      if (mountedRef.current && activeRef.current) startInBrowser();
    } finally {
      startingRef.current = false;
    }
  }

  /** The text was edited by hand: what is said from here on is added to it. */
  function noteEdit(value: string) {
    if (!listeningRef.current || value === lastVoiceTextRef.current) return;
    baseTextRef.current = value + (value.endsWith(" ") || value === "" ? "" : " ");
    // The words heard so far are part of the edited text, or were deleted
    // from it.
    typedOverRef.current = heardWordsRef.current;
  }

  /** The message was sent. Whatever is still heard is dropped. */
  function endForSend() {
    listeningRef.current = false;
    baseTextRef.current = "";
    lastVoiceTextRef.current = "";
    if (!listening) return;
    if (nativeActiveRef.current) {
      cleanupNative();
      void api.dictationStop().catch(() => {});
    } else {
      browserRef.current?.stop?.();
    }
    setListening(false);
  }

  return { listening, voiceErr, toggleVoice, noteEdit, endForSend };
}
