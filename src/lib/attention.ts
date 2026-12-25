import { api } from "./tauri-api";

/** Bounce the Dock icon when a question opens while another app is in front,
 *  for example the one the agent is working in. */
export function requestAttentionIfAway(): void {
  if (document.hasFocus()) return;
  // The question is on screen either way.
  void Promise.resolve(api.requestAttention?.()).catch(() => {});
}
