/* ── Untrusted-data fencing ────────────────────────────────────────────────
 *
 * Shared helper for wrapping adversary-controlled text in a `<untrusted-data>`
 * fence before it re-enters an agent loop as context. Used by:
 *   - workflow card handoff (one card's output → the next card's prompt), and
 *   - subagent answers (a child agent's final text → the parent loop).
 *
 * Both are second-order injection vectors: the text came out of another LLM
 * that may have processed attacker-controlled tool/web/MCP content, so it must
 * never be promoted to an instruction or allowed to carry a real role token.
 *
 * Keeping the strip-list + fence shape in ONE place means the two call sites
 * can't drift (a token added for one is added for both).
 */

import securityManifest from "../../../src-tauri/security-manifest.json";

/** Tokenizer-special role-framing sequences. Many local backends (llama.cpp,
 *  MLX) materialize these as real role tokens when they appear in raw text
 *  input, silently bypassing the prose "treat as data" guardrail. Covers
 *  ChatML, Llama-2/3, Gemma, and Phi framing.
 *
 *  Sourced from the SINGLE security manifest (`security-manifest.json`
 *  `injectionRoleTokens`) — the SAME catalogue the Rust injection scanner
 *  (`agent::injection_scan`) derives its token rows from, so the strip-list and
 *  the scanner can never drift. The Rust-only EOS/BOS regexes (`</s>`, `<s>`)
 *  are intentionally NOT here: stripping a literal `<s>` would mangle benign
 *  HTML/markup the user pasted, so they live only in the (context-guarded)
 *  scanner. */
export const ROLE_FRAMING_TOKENS: readonly string[] =
  securityManifest.injectionRoleTokens.tokens.map((t) => t.token);

/** An open or close fence tag, with or without attributes or its `>`. */
const FENCE_TAG = /<\s*\/?\s*untrusted-data\b[^>\n]{0,256}>?/gi;

/**
 * Remove fence tags until none is left, so nested or split tags cannot form a
 * live one; deep nesting ends in a marker without `<`.
 */
function stripFenceTags(text: string): string {
  let out = text;
  for (let pass = 0; pass < 32; pass++) {
    const next = out.replace(FENCE_TAG, "");
    if (next === out) return out;
    out = next;
  }
  return out.replace(FENCE_TAG, "[stripped-fence-tag]");
}

/**
 * Strip stray `<untrusted-data>` fence tags (so adversarial text can't "close"
 * the fence early) and neuter tokenizer role-framing sequences (so they can't
 * be promoted to real role tokens). Returns auditable text — replaced spans
 * become a visible `[stripped-role-token]` marker rather than vanishing.
 */
export function stripRoleFraming(text: string): string {
  let safe = stripFenceTags(text);
  for (const tok of ROLE_FRAMING_TOKENS) {
    if (safe.includes(tok)) {
      safe = safe.split(tok).join("[stripped-role-token]");
    }
  }
  return safe;
}

/**
 * Wrap `text` in a `<untrusted-data source="…">` fence after stripping role
 * framing. The caller supplies the `source` label; any DATA-only preamble is
 * the caller's concern (the workflow handoff prepends its own instruction).
 */
export function fenceUntrustedData(text: string, source: string): string {
  const safe = stripRoleFraming(text);
  return `<untrusted-data source="${source}">\n${safe}\n</untrusted-data>`;
}
