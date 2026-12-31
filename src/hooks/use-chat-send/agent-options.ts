import type {
  AgentBackend,
  AgentRunOptions,
  ConfirmDecision,
} from "../../lib/agent-loop";
import { allowlistFromSelection } from "../../lib/agent-loop/allowlist";
import { fullAccessOn } from "../../lib/agent-loop/full-access";
import {
  loadRunSettings,
  mergeResumeSettings,
  type ResumeMerge,
} from "../../lib/run-settings";
import { chatName } from "../../lib/chat-title";
import type { AppSettings, Message } from "../../types";
import type { AgentSettings } from "../useAgentSettings";
import type { ChatNumbers, CurrentSend, ResumedRun } from "./types";

/** Resolve the active server backend string to an agent-loop {@link AgentBackend}.
 *  mlx/native/custom/openrouter pass through; everything else (plain ollama and
 *  the ollama `:cloud` tags, which run on the `ollama` backend) maps to ollama. */
function resolveAgentBackend(backend: string | null): AgentBackend {
  return backend === "mlx" ||
    backend === "native" ||
    backend === "custom" ||
    backend === "openrouter"
    ? backend
    : "ollama";
}

/** The tools a run may use ([] = all) and whether it only pretends to act. A
 *  resumed run keeps the limits it started with, never wider ones. */
export function runLimits(
  agent: AgentSettings,
  workspaceRoot: string | null,
  resume: ResumedRun | undefined,
): ResumeMerge {
  // The preset's tools win when it names any; otherwise the manual allowlist.
  const selection =
    agent.activePreset && agent.activePreset.allowedTools.length > 0
      ? agent.activePreset.allowedTools
      : agent.allowlist;
  if (!resume)
    return { ok: true, allowlist: [...selection], dryRun: agent.dryRun };
  return mergeResumeSettings(loadRunSettings(resume.runId), {
    allowlist: [...selection],
    dryRun: agent.dryRun,
    workspace: workspaceRoot,
  });
}

/** What the run is told, from the send, the user's choices and the settings;
 *  the caller adds what listens to it. */
export function agentRunOptions(
  send: CurrentSend,
  o: {
    messages: Message[];
    limits: { allowlist: string[]; dryRun: boolean };
    resume: ResumedRun | undefined;
    agent: AgentSettings;
    workspaceRoot: string | null;
    settings: AppSettings | null;
    /** The settings as they are when asked, not as they were at the send. */
    settingsNow: () => AppSettings | null;
    contextTokens: number | undefined;
    keepAlive: string;
    params: ChatNumbers;
    requestConfirmation: (
      toolName: string,
      args: Record<string, unknown>,
      risk: string,
    ) => Promise<ConfirmDecision>;
  },
): Omit<AgentRunOptions, "onUpdate" | "onStatusChange"> {
  const { agent, settings, workspaceRoot } = o;
  return {
    model: send.status.model,
    messages: o.messages,
    requestText: send.text,
    conversationId: send.conv.id,
    // Named on this run's approvals and questions.
    origin: { kind: "chat", label: chatName(send.conv.title, send.text) },
    // Past tool calls are given as history only, never run again.
    ...(o.resume ? { resumeFromTurns: o.resume.turns } : {}),
    workspaceRoot,
    // Absent = the runner's own default.
    maxIterations: settings?.agent_max_iterations ?? undefined,
    disabledTools: settings?.disabled_tools ?? [],
    mcpServerConfigs: settings?.mcp_servers ?? [],
    computerUseEnabled: settings?.computer_use_enabled ?? false,
    savedApiNames: (settings?.saved_apis ?? []).map((a) => a.name),
    // Agent mode does not route, so the active server is the target. For
    // custom, `model` carries the backend id; for openrouter, the catalogue
    // model — the same convention the agent-chat dispatch expects.
    backend: resolveAgentBackend(send.status.backend),
    serverStatus: send.status,
    contextTokens: o.contextTokens,
    keepAlive: o.keepAlive,
    params: o.params,
    systemPromptOverride: agent.activePreset?.systemPromptOverride,
    toolAllowlist: allowlistFromSelection(o.limits.allowlist),
    approveAllShell: agent.approveAllShell,
    approveAllWrite: agent.approveAllWrite,
    fullAccess: () =>
      fullAccessOn(o.settingsNow()?.agent_full_access, workspaceRoot),
    dryRun: o.limits.dryRun,
    testBeforeDone: agent.testBeforeDone,
    // Interactive chat is the one caller that offers imported skills and the
    // one that adds pinned skills' full text.
    injectSkills: true,
    pinnedSkills: true,
    approvedShellPrefixes: agent.approvedShellPrefixes,
    onApproveShellPrefix: (p) => {
      agent.setApprovedShellPrefixes((prev) =>
        prev.includes(p) ? prev : [...prev, p],
      );
    },
    requestConfirmation: o.requestConfirmation,
    signal: send.ctrl.signal,
  };
}
