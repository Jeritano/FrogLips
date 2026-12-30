import { useEffect, useRef, useState } from "react";
import { ShieldCheck, X } from "lucide-react";
import { useModelLocality } from "../hooks/useModelLocality";
import { isBackdropClick } from "../lib/backdrop";
import {
  getCloudShare,
  setCloudShare,
  type CloudShareKind,
} from "../lib/cloud-sharing";
import { useModalA11y } from "../lib/use-modal-a11y";
import type { ServerStatus } from "../types";
import { AuditLog } from "./AuditLog";
import { AgentReachSection } from "./privacy-panel/AgentReachSection";
import { BlockedSection } from "./privacy-panel/BlockedSection";
import { ProxySection } from "./privacy-panel/ProxySection";
import type { ShareState } from "./privacy-panel/share-rows";
import { SharingSection } from "./privacy-panel/SharingSection";
import { useAgentReach } from "./privacy-panel/useAgentReach";
import { useProxy } from "./privacy-panel/useProxy";
import { Verdict } from "./privacy-panel/Verdict";

/* ── Privacy & safety panel ─────────────────────────────────────────────────
 *
 * States where the active chat model runs and exactly what a send carries,
 * what the agent can touch, what is always blocked, and the local-only agent
 * activity log. The verdict comes from the live App status and the shared
 * locality test, never from a backend name alone.
 *
 * Copy mirrors the real gates documented in SECURITY.md. The confirmation
 * claims below are pinned against the tool registry by a unit test.
 */

/** Tools the panel says always ask before running. */
export const PANEL_ASKS_FIRST_TOOLS = [
  "write_file",
  "edit_file",
  "delete_path",
  "run_shell",
] as const;
/** Tools the panel says have no per-call prompt of their own: they ask only
 *  under the egress rule (a site not named, once the run holds content). */
export const PANEL_NO_PROMPT_TOOLS = ["web_search", "web_fetch"] as const;

export function PrivacyPanel({
  open,
  onClose,
  status,
}: {
  open: boolean;
  onClose: () => void;
  /** Live chat status from App (the same object the chat sends with). */
  status: ServerStatus | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open, onClose, containerRef: ref });
  // Where the active model runs decides which warnings apply.
  useModelLocality(status);

  const [share, setShare] = useState<ShareState>(() => ({
    profile: getCloudShare("profile"),
    memories: getCloudShare("memories"),
    documents: getCloudShare("documents"),
  }));
  const reach = useAgentReach();
  const proxy = useProxy();

  useEffect(() => {
    if (!open) return;
    void (async () => {
      await reach.load();
      await proxy.load();
    })();
  }, [open]);

  function toggleShare(kind: CloudShareKind, on: boolean) {
    setCloudShare(kind, on);
    setShare((prev) => ({ ...prev, [kind]: on }));
  }

  return (
    <div
      className="dashboard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Privacy and safety"
      data-testid="privacy-panel"
      ref={ref}
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      <div className="dashboard-modal privacy-modal">
        <div className="privacy-header">
          <div>
            <h2 className="privacy-title">
              <ShieldCheck size={18} aria-hidden="true" /> Privacy &amp; safety
            </h2>
            <p className="privacy-subtitle">
              Local-first posture, agent sandbox, and egress controls.
            </p>
          </div>
          <button
            className="dashboard-close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <div className="privacy-body">
          <Verdict open={open} status={status} share={share} />
          <SharingSection share={share} onToggle={toggleShare} />
          <AgentReachSection reach={reach} />
          <BlockedSection />
          <ProxySection proxy={proxy} />
          <section className="privacy-section">
            <h3>Agent activity</h3>
            <p className="privacy-muted">
              A record of the agent&apos;s tool calls, kept on this Mac (about
              the newest 50,000) and not sent anywhere.
            </p>
            <AuditLog />
          </section>
        </div>
      </div>
    </div>
  );
}
