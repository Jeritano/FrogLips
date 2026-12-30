import { loadAllPresets } from "../../lib/agent-presets";
import { logDiag } from "../../lib/diagnostics";
import { formatRagContextBlock } from "../../lib/memory-client";
import {
  asksWhichModel,
  DEFAULT_PROMPT,
  identityPrompt,
} from "../../lib/model-identity";
import {
  attachReferenceData,
  type ReferenceAttached,
} from "../../lib/reference-data";
import { api } from "../../lib/tauri-api";
import { formatUserProfile } from "../../lib/user-profile";
import type { AppSettings, Message } from "../../types";
import type { Excerpt } from "./gather";
import { tmpKey } from "./shared";
import type { SendTarget } from "./target";
import type { CurrentSend } from "./types";

interface OutboundParts {
  target: SendTarget;
  /** Agent mode brings its own instructions. */
  asAgent: boolean;
  /** The conversation's own system prompt. */
  systemPrompt: string | null | undefined;
  /** Null = the About You profile stays on this Mac. */
  readProfile: (() => Promise<AppSettings>) | null;
  /** Formatted recalled memories. */
  recallBlock: string | null;
  excerpts: Excerpt[];
}

/** The system messages ahead of the chat: who the model is when the message
 *  asks, the user's profile, the chat's own prompt and the route's role. */
async function systemMessages(
  send: CurrentSend,
  o: OutboundParts,
): Promise<Message[]> {
  const out: Message[] = [];
  const add = (content: string) =>
    out.push({
      _tmpKey: tmpKey(),
      conversation_id: send.conv.id,
      role: "system",
      content,
    });
  // Models on cloud-routed Ollama tags name other models when asked who they
  // are, so a message that asks carries the actual tag (model-identity.ts).
  if (asksWhichModel(send.text)) add(identityPrompt(o.target.model));
  // A failed settings read just omits the profile.
  try {
    const settings = o.readProfile ? await o.readProfile() : null;
    const profile = settings ? formatUserProfile(settings.user_profile) : null;
    if (profile) add(profile);
  } catch (err) {
    logDiag({
      level: "warn",
      source: "user-profile",
      message: "settingsGet() failed — sending without the About You profile",
      detail: err,
    });
  }
  if (o.systemPrompt) add(o.systemPrompt);
  // The role makes a "Coder" or "Researcher" route behave like one.
  if (o.target.preset) {
    const preset = loadAllPresets().find((p) => p.id === o.target.preset);
    if (preset?.systemPromptOverride) add(preset.systemPromptOverride);
  }
  if (out.length === 0 && !o.asAgent) add(DEFAULT_PROMPT);
  return out;
}

/** Note in the diagnostics which messages went out, in memory and on disk, so
 *  that a "the model forgot the chat" report can be checked after a restart. */
function logOutbound(send: CurrentSend, messages: Message[]) {
  const roles = messages.map((m) => m.role).join(",");
  const line = `outbound history conv=${send.conv.id} msgs=${messages.length} roles=[${roles}] running=${!!send.status.running} ready=${!!send.status.ready}`;
  logDiag({ level: "info", source: "chat-send", message: line });
  try {
    void api.appendDiagLog?.(`[chat-send] ${line}`).catch(() => undefined);
  } catch {
    /* the line in memory is the one that counts */
  }
}

/** The messages the model gets for this send. `restore` turns them back into
 *  what the chat shows. */
export async function outboundHistory(
  send: CurrentSend,
  o: OutboundParts,
): Promise<ReferenceAttached & { documentsUsed: boolean }> {
  const system = await systemMessages(send, o);
  const ragBlock = formatRagContextBlock(o.excerpts);
  // Recalled memories and document excerpts are stored or indexed text, so
  // they go out as fenced data in the user's turn, not as system messages.
  const reference = attachReferenceData(
    [...system, ...send.baseHistory],
    [
      o.recallBlock
        ? { source: "recalled-memories", text: o.recallBlock }
        : null,
      ragBlock ? { source: "indexed-documents", text: ragBlock } : null,
    ],
    send.conv.id,
    tmpKey,
  );
  logOutbound(send, reference.messages);
  return { ...reference, documentsUsed: ragBlock != null };
}
