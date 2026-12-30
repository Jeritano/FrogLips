/** What is used of the browser's `SpeechRecognition`, which TypeScript's own
 *  types do not have. */
export interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
  onresult:
    | ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void)
    | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
}
interface WindowWithSpeech extends Window {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
}

/** Starts the browser's own speech recognition; throws when there is none. */
export function startBrowserRecognition({
  onHeard,
  onError,
  onEnd,
}: {
  /** Everything said since the start. */
  onHeard: (text: string) => void;
  onError: (code: string) => void;
  onEnd: () => void;
}): Recognition {
  const w = window as WindowWithSpeech;
  const Recog = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (!Recog) throw new Error("Speech recognition unavailable in this build");
  const r = new Recog();
  r.continuous = true;
  r.interimResults = true;
  r.lang = navigator.language || "en-US";
  r.onresult = (e) => {
    const segments = [];
    for (let i = 0; i < e.results.length; i++) {
      const seg = e.results[i][0].transcript.trim();
      if (seg) segments.push(seg);
    }
    onHeard(segments.join(" "));
  };
  r.onerror = (e) => onError(e?.error || "unknown");
  r.onend = onEnd;
  r.start();
  return r;
}
