import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { ArrowUp, Mic, Square } from "lucide-react";
import { chatComposerProps } from "../lib/agent-loop/pasted-text";
import { MAX_IMAGES_PER_MESSAGE } from "../lib/model-capabilities";
import type { ChatImage, ServerStatus } from "../types";
import { ImageChips } from "./chat-input/ImageChips";
import { IMAGE_MIME_RE } from "./chat-input/images";
import { PromptMenu } from "./chat-input/PromptMenu";
import { useAttachments } from "./chat-input/useAttachments";
import { useDictation } from "./chat-input/useDictation";
import { usePromptMenu } from "./chat-input/usePromptMenu";
import { useVisionSupport } from "./chat-input/useVisionSupport";

// The full-screen manager of saved prompts: loaded when its button is clicked.
const PromptLibrary = lazy(() =>
  import("./PromptLibrary").then((m) => ({ default: m.PromptLibrary })),
);

interface Props {
  disabled?: boolean;
  /**
   * Dispatch the message. May return a promise resolving false when the
   * send could not happen (e.g. the model could not be started) — the
   * composer then RESTORES the text/images so nothing is lost.
   */
  onSend: (text: string, images?: ChatImage[]) => void | Promise<boolean | void>;
  /** The model is being started for a message that was just sent. */
  warming?: boolean;
  onAbort?: () => void;
  streaming?: boolean;
  /** Active model id — used to gate the image-drop affordance. */
  currentModel?: string | null;
  /** Active backend status — lets the image-drop gate consult the
   *  backend's authoritative `capabilities` (Ollama /api/show) instead
   *  of the name-regex heuristic alone. */
  status?: ServerStatus | null;
  /** False while the chat is hidden behind another view: the microphone must
   *  not stay on with no sign of it on screen. */
  active?: boolean;
}

/** What is dragged over the box can be told apart only while it is dragged. */
function dragHasImage(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.items ?? []).some(
    (it) => it.kind === "file" && IMAGE_MIME_RE.test(it.type),
  );
}

function ChatInputImpl({
  disabled,
  onSend,
  warming,
  onAbort,
  streaming,
  currentModel,
  status,
  active = true,
}: Props) {
  const [text, setText] = useState("");
  // The latest value, for code that resumes after an await.
  const textRef = useRef(text);
  textRef.current = text;
  const [dropping, setDropping] = useState(false);
  const [showLibrary, setShowLibrary] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const visionOK = useVisionSupport(currentModel, status);
  const noVisionHint = currentModel
    ? "The selected model can't see pictures. Switch to one marked Vision."
    : "Start a model marked Vision first, then add the picture.";
  const menu = usePromptMenu(taRef, text, setText);
  const attachments = useAttachments({ text, setText, visionOK, noVisionHint });
  const { images } = attachments;
  const { listening, voiceErr, toggleVoice, noteEdit, endForSend } =
    useDictation({ textRef, setText, active });

  // The box grows with its text, up to a height.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 160) + "px";
  }, [text]);

  // Other parts of the app put text in the box with a `chat-input:prefill`
  // event (`{ detail: { text } }`), such as a sample prompt of the setup
  // wizard. It is never sent from here: the user can edit it first. With
  // `append`, a draft that is already there is kept.
  useEffect(() => {
    function handler(e: Event) {
      const ce = e as CustomEvent<{ text?: string; append?: boolean }>;
      const value = ce.detail?.text;
      if (typeof value !== "string" || !value) return;
      setText((cur) =>
        ce.detail.append && cur.trim() ? `${cur}\n\n${value}` : value,
      );
      setTimeout(() => {
        const ta = taRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }, 0);
    }
    window.addEventListener("chat-input:prefill", handler);
    return () => window.removeEventListener("chat-input:prefill", handler);
  }, []);

  function send() {
    const t = text.trim();
    if (!t && images.length === 0) return;
    if (attachments.isReading()) {
      attachments.setNote("Still adding your attachment. Send again in a moment.");
      return;
    }
    const imgs = images.length > 0 ? images : undefined;
    void Promise.resolve(onSend(t, imgs)).then((ok) => {
      if (ok !== false) return;
      // Not sent after all. Something typed meanwhile is kept instead.
      setText((cur) => (cur.trim() ? cur : t));
      attachments.setImages((cur) => (cur.length ? cur : (imgs ?? [])));
    });
    setText("");
    attachments.setImages([]);
    menu.close();
    endForSend();
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    // While a word is being composed (Chinese, Japanese, Korean input), Enter
    // only takes the suggested word.
    if (e.nativeEvent.isComposing) return;
    if (menu.takesKey(e)) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  // A pasted screenshot goes the way of a dropped picture; pasted text is left
  // to the browser.
  async function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pictures: File[] = [];
    for (const it of items) {
      if (it.kind === "file" && IMAGE_MIME_RE.test(it.type)) {
        const f = it.getAsFile();
        if (f) pictures.push(f);
      }
    }
    if (pictures.length === 0) return;
    e.preventDefault();
    await attachments.addFiles(pictures);
  }

  return (
    <>
      {voiceErr && <div className="voice-err">{voiceErr}</div>}
      {attachments.note && (
        <div className="voice-err" data-testid="drop-msg">
          {attachments.note}
        </div>
      )}
      {images.length > 0 && (
        <ImageChips images={images} onRemove={attachments.removeImage} />
      )}
      <div
        className={`chat-input ${dropping ? "dropping" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDropping(true);
          if (!visionOK && dragHasImage(e)) attachments.setNote(noVisionHint);
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDropping(false);
          void attachments.addFiles(Array.from(e.dataTransfer.files));
        }}
      >
        {dropping && (
          <div className="chat-input-drop-overlay" aria-hidden="true">
            {visionOK
              ? `Drop image${images.length < MAX_IMAGES_PER_MESSAGE - 1 ? "s" : ""} or files here`
              : "Drop files for context (model doesn't accept images)"}
          </div>
        )}
        {menu.matches.length > 0 && (
          <PromptMenu
            matches={menu.matches}
            activeIndex={menu.menuIndex}
            onPick={menu.pick}
            onHover={menu.setMenuIndex}
          />
        )}
        <textarea
          ref={taRef}
          data-testid="chat-input"
          {...chatComposerProps}
          value={text}
          onChange={(e) => {
            const { value, selectionStart } = e.target;
            noteEdit(value);
            setText(value);
            menu.typed(value, selectionStart);
          }}
          onPaste={onPaste}
          onKeyDown={onKey}
          onKeyUp={menu.followKey}
          onClick={(e) => menu.followCaret(e.currentTarget)}
          onBlur={() => {
            // Later, so a click in the menu still counts.
            setTimeout(menu.close, 120);
          }}
          placeholder={
            warming
              ? "Warming up the model…"
              : !status?.running
                ? "Message… (the model starts on send)"
                : listening
                  ? "Listening…"
                  : "Message… (drop files, / for prompts)"
          }
          disabled={disabled}
          rows={1}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          style={{ display: "none" }}
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = ""; // so the same file can be picked again
            if (picked.length > 0) void attachments.addFiles(picked);
          }}
          data-testid="image-file-input"
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="attach-btn"
          title={visionOK ? "Attach image" : noVisionHint}
          aria-label="Attach image"
          disabled={!visionOK || images.length >= MAX_IMAGES_PER_MESSAGE}
          data-testid="attach-image-btn"
        >
          {/* paperclip */}
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => {
            setShowLibrary(true);
            menu.refreshTemplates();
          }}
          className="mic-btn"
          title="Prompt library"
          aria-label="Open prompt library"
          data-testid="open-prompt-library"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M4 4h10v2H4zm0 4h10v2H4zm0 4h7v2H4zm12-8h4v16h-4z" />
          </svg>
        </button>
        <button
          type="button"
          onClick={toggleVoice}
          className={`mic-btn ${listening ? "listening" : ""}`}
          title={listening ? "Stop dictation" : "Start dictation"}
          aria-label={listening ? "Stop dictation" : "Start dictation"}
          aria-pressed={listening}
        >
          <Mic size={16} />
        </button>
        {streaming ? (
          <button
            data-testid="stop-btn"
            onClick={onAbort}
            className="send-btn stop"
            title="Stop"
            aria-label="Stop generating"
          >
            <Square size={16} />
          </button>
        ) : (
          <button
            data-testid="send-btn"
            onClick={send}
            disabled={
              disabled || attachments.reading || (!text.trim() && images.length === 0)
            }
            className="send-btn"
            title="Send"
            aria-label="Send message"
            aria-keyshortcuts="Enter"
          >
            <ArrowUp size={16} />
          </button>
        )}
      </div>
      {/* Without a fallback: a spinner over the chat would only flash. */}
      {showLibrary && (
        <Suspense fallback={null}>
          <PromptLibrary
            open={showLibrary}
            onClose={() => {
              setShowLibrary(false);
              menu.refreshTemplates();
            }}
            onChange={menu.refreshTemplates}
          />
        </Suspense>
      )}
    </>
  );
}

// Memoized: the chat window redraws on agent steps and on every status poll,
// with props for the message box that mostly stay the same.
export const ChatInput = memo(ChatInputImpl);
