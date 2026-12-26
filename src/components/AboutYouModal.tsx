import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  useSettingsGetter,
  useUpdateSettings,
} from "../contexts/SettingsContext";
import { logDiag } from "../lib/diagnostics";
import { useModalA11y } from "../lib/use-modal-a11y";
import { ErrorBar } from "./ErrorBar";
import type { UserProfile } from "../types";
import { isBackdropClick } from "../lib/backdrop";

interface Props {
  /** Close the modal — the parent unmounts on this. */
  onClose: () => void;
}

/** Per-field caps mirroring the Rust-side `settings_set` validation. */
const SHORT_MAX = 200;
const LONG_MAX = 2048;

const EMPTY: UserProfile = {
  enabled: false,
  name: "",
  occupation: "",
  location: "",
  about: "",
  response_style: "",
};

const utf8 = new TextEncoder();
const byteLength = (s: string) => utf8.encode(s).length;

/** `next` cut down to `max` UTF-8 bytes (what Rust measures) by shortening the
 *  text just inserted, so what was already in the field stays. */
function fitBytes(prev: string, next: string, max: number): string {
  if (byteLength(next) <= max) return next;
  const a = Array.from(prev);
  const b = Array.from(next);
  const shorter = Math.min(a.length, b.length);
  let head = 0;
  while (head < shorter && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < shorter - head && a[a.length - 1 - tail] === b[b.length - 1 - tail])
    tail++;
  const start = b.slice(0, head).join("");
  const end = b.slice(b.length - tail).join("");
  let room = max - byteLength(start) - byteLength(end);
  let added = "";
  for (const ch of b.slice(head, b.length - tail)) {
    room -= byteLength(ch);
    if (room < 0) break;
    added += ch;
  }
  return room < 0 || added ? start + added + end : prev;
}

type TextKey = Exclude<keyof UserProfile, "enabled">;

/**
 * "About You" — the explicit, user-authored profile (the Custom Instructions
 * pattern). What the user enters here is formatted into a system-prompt block
 * injected into chats (not into flow cards), so the model knows who it is
 * talking to. Stored locally in settings.json; never auto-populated.
 */
export function AboutYouModal({ onClose }: Props) {
  const modalRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  // Escape, the X and the backdrop wait for a save in progress.
  const close = () => {
    if (!saving) onClose();
  };
  useModalA11y({ open: true, onClose: close, containerRef: modalRef });
  // The box was ticked or unticked by hand, or a saved profile has text: in
  // both cases Save keeps the box as shown.
  const keepEnabledRef = useRef(false);

  const [profile, setProfile] = useState<UserProfile>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const getSettings = useSettingsGetter();
  const updateSettings = useUpdateSettings();

  // Load the saved profile once. A missing/legacy profile falls back to EMPTY.
  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((s) => {
        if (!cancelled && s.user_profile) {
          const p = { ...EMPTY, ...s.user_profile };
          if (
            [p.name, p.occupation, p.location, p.about, p.response_style].some(
              (v) => v?.trim(),
            )
          )
            keepEnabledRef.current = true;
          setProfile(p);
        }
      })
      .catch((e) =>
        logDiag({
          level: "warn",
          source: "user-profile",
          message: "settingsGet failed",
          detail: e,
        }),
      )
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [getSettings]);

  function set<K extends keyof UserProfile>(key: K, value: UserProfile[K]) {
    setProfile((p) => ({ ...p, [key]: value }));
  }

  function setText(key: TextKey, value: string, max: number) {
    setProfile((p) => ({ ...p, [key]: fitBytes(p[key] ?? "", value, max) }));
  }

  async function handleSave() {
    setSaving(true);
    setErr(null);
    try {
      // Trim and null-out blank fields so an empty profile stays clean.
      const norm = (v: string | null | undefined) => {
        const t = (v ?? "").trim();
        return t.length > 0 ? t : null;
      };
      const name = norm(profile.name);
      const occupation = norm(profile.occupation);
      const location = norm(profile.location);
      const about = norm(profile.about);
      const responseStyle = norm(profile.response_style);
      const hasAnyContent = !!(
        name ||
        occupation ||
        location ||
        about ||
        responseStyle
      );
      // Filling in an empty profile turns it on, unless the box was touched.
      const effectiveEnabled = keepEnabledRef.current
        ? profile.enabled
        : profile.enabled || hasAnyContent;
      await updateSettings({
        user_profile: {
          enabled: effectiveEnabled,
          name,
          occupation,
          location,
          about,
          response_style: responseStyle,
        },
      });
      onClose();
    } catch (e) {
      setErr(`Could not save your profile: ${e}`);
      setSaving(false);
    }
  }

  return (
    <div
      className="memories-overlay"
      onClick={(e) => {
        if (isBackdropClick(e)) close();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="About You"
    >
      <div className="memories-modal profile-modal" ref={modalRef}>
        <div className="memories-modal-header">
          <span>About You</span>
          <button
            onClick={close}
            aria-label="Close"
            className="memories-close"
            disabled={saving}
          >
            <X size={16} />
          </button>
        </div>

        <p className="profile-intro">
          Tell the AI who you are. When enabled, this is added to your chats
          (not to flow cards) so responses fit you. It is stored on this Mac
          and sent only to models known to run on this Mac, unless you switch
          on “Send my about you profile to cloud models” in Privacy &amp; safety.
        </p>

        {loading ? (
          <div className="profile-loading">Loading…</div>
        ) : (
          <div className="profile-form">
            <label className="profile-check">
              <input
                type="checkbox"
                checked={profile.enabled}
                onChange={(e) => {
                  keepEnabledRef.current = true;
                  set("enabled", e.target.checked);
                }}
              />
              Use my profile in chats
            </label>

            <label className="profile-field">
              <span>Name / what to call you</span>
              <input
                type="text"
                maxLength={SHORT_MAX}
                value={profile.name ?? ""}
                onChange={(e) => setText("name", e.target.value, SHORT_MAX)}
                placeholder="e.g. Alex"
              />
            </label>

            <label className="profile-field">
              <span>What you do</span>
              <input
                type="text"
                maxLength={SHORT_MAX}
                value={profile.occupation ?? ""}
                onChange={(e) => setText("occupation", e.target.value, SHORT_MAX)}
                placeholder="e.g. Cybersecurity engineer"
              />
            </label>

            <label className="profile-field">
              <span>Location</span>
              <input
                type="text"
                maxLength={SHORT_MAX}
                value={profile.location ?? ""}
                onChange={(e) => setText("location", e.target.value, SHORT_MAX)}
                placeholder="e.g. Ohio, United States"
              />
            </label>

            <label className="profile-field">
              <span>Anything else the AI should know about you</span>
              <textarea
                rows={4}
                maxLength={LONG_MAX}
                value={profile.about ?? ""}
                onChange={(e) => setText("about", e.target.value, LONG_MAX)}
                placeholder="Projects, expertise, preferences, goals…"
              />
            </label>

            <label className="profile-field">
              <span>How you want the AI to respond</span>
              <textarea
                rows={3}
                maxLength={LONG_MAX}
                value={profile.response_style ?? ""}
                onChange={(e) => setText("response_style", e.target.value, LONG_MAX)}
                placeholder="e.g. Be concise and direct. Skip preamble. Show code first."
              />
            </label>

            <ErrorBar message={err} onDismiss={() => setErr(null)} />

            <div className="profile-actions">
              <button
                className="agent-settings-btn"
                onClick={onClose}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                className="agent-settings-btn profile-save"
                onClick={handleSave}
                disabled={saving}
              >
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
