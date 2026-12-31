import type { Message } from "../../../types";
import { privateContextAllowedFor } from "../../cloud-sharing";
import { logDiag } from "../../diagnostics";
import { classifyToolFitness } from "../../model-capabilities";
import { runContextTokens } from "../../model-context-lookup";
import { resolveModelLocality } from "../../model-locality-resolve";
import { api } from "../../tauri-api";
import { noteContent } from "../egress";
import { fetchMcpTools, isMcpToolName } from "../mcp-tools";
import { isUnattendedRun, loadSavedSwitches } from "../permissions";
import { RunTasks, tasksEndWithRun } from "../run-tasks";
import { makeTmpKey } from "../runner-helpers";
import { skillLimitsInHistory } from "../skill-limits";
import { buildSystemPrompt } from "../system-prompt";
import { TOOLS } from "../tools";
import type { AgentRunOptions } from "../types";
import { sanitizePromptLine } from "../untrusted-fence";
import { WireMessages } from "../wire-messages";
import { RunAccess, loadProjectPolicy } from "./access";
import {
  Checkpoints,
  RESUME_REVALIDATION_NOTE,
  rehydrateCheckpointTurns,
} from "./checkpoints";
import { HelperScope } from "./helpers";
import { Progress } from "./progress";
import { ReadMemory } from "./read-memory";
import { noRepliesYet } from "./read-reply";
import { TestCheck } from "./test-check";
import { endWithNotice, type AgentRun } from "./run";
import { noApprovalsYet } from "./run-approvals";
import {
  SKILL_DESCRIPTION_MAX,
  injectClaudeSkillsContext,
} from "./skill-context";
import { Transcript, stripUnpairedToolCalls } from "./transcript";

// A whole-app build needs far more than 40 turns. The setting
// (`AgentRunOptions.maxIterations`) is kept within these limits, so a typo
// neither spins forever nor ends the run at once.
const DEFAULT_MAX_ITERATIONS = 80;
const MIN_MAX_ITERATIONS = 5;
const MAX_MAX_ITERATIONS = 400;

function turnLimit(setting: number | undefined): number {
  if (setting == null) return DEFAULT_MAX_ITERATIONS;
  return Math.min(
    MAX_MAX_ITERATIONS,
    Math.max(MIN_MAX_ITERATIONS, Math.floor(setting)),
  );
}

/** Set up a run: its conversation, limits, prompt and tools. `notStarted` = the
 *  notice shown instead when the run must not start. */
export async function prepareRun(
  given: AgentRunOptions,
): Promise<AgentRun | { notStarted: string }> {
  // Flow cards, helpers and message replies start without the window's size.
  const opts: AgentRunOptions = given.contextTokens
    ? given
    : {
        ...given,
        contextTokens: await runContextTokens(given.model, given.backend),
      };
  const backend = opts.backend ?? "ollama";
  const { transcript, incoming } = openTranscript(opts);
  const request = [...opts.messages].reverse().find((m) => m.role === "user");
  const wire = new WireMessages();

  const saved = await loadSavedSwitches();
  // The memory and document tools check where the model runs; learn it first.
  await resolveModelLocality(backend, opts.model);
  if (!saved && isUnattendedRun(opts)) {
    const { answer } = endWithNotice(
      { opts, transcript },
      "[Not started: the tool switches in Skills & Tools could not be read, " +
        "so this run cannot tell which tools are turned off. Try again once " +
        "the app's settings load.]",
    );
    return { notStarted: answer };
  }
  const access = new RunAccess(opts, saved, incoming);
  const projectPolicy = await loadProjectPolicy(opts);
  const checkpoints = new Checkpoints(transcript, opts.onCheckpoint);
  opts.onStatusChange("thinking");

  const fitness = opts.modelFitness ?? classifyToolFitness(opts.model);
  // A broken MCP server is skipped inside, so it never holds up the run. Asked
  // before the prompt is built: that is where the model learns of these tools.
  const mcpTools = await fetchMcpTools();
  const corpora = await knowledgeCorpora(opts, access);
  const { permissions, switches } = access;
  transcript.messages.unshift({
    conversation_id: opts.conversationId,
    role: "system",
    content: buildSystemPrompt(
      opts.workspaceRoot,
      permissions.allow ? [...permissions.allow] : null,
      opts.systemPromptOverride,
      mcpTools,
      fitness,
      opts.savedApiNames ?? [],
      corpora,
      // The caller's switches plus the saved ones.
      switches.disabledTools,
      switches.mcpServerConfigs,
      switches.computerUseEnabled,
      permissions.flowRun,
      permissions.noPersonToAsk,
      opts.requestText ?? request?.content ?? "",
      access.hasFullAccess(),
    ),
  });
  await addSkills(opts, access, transcript.messages);

  const tasks = opts.runTasks ?? new RunTasks(tasksEndWithRun(opts));
  const helpers = new HelperScope(opts.signal);
  access.offer([...TOOLS, ...mcpTools] as unknown as typeof TOOLS);
  // MCP tool definitions are written by their servers.
  if (access.tools.some((t) => isMcpToolName(t.function.name))) {
    noteContent(access.egressState, "untrusted");
  }

  return {
    opts,
    metrics: {
      iterations: 0,
      toolCalls: 0,
      totalToolMs: 0,
      totalLlmMs: 0,
      retries: 0,
      promptTokens: 0,
      completionTokens: 0,
      toolStats: {},
    },
    transcript,
    request,
    wire,
    checkpoints,
    access,
    projectPolicy,
    approvals: noApprovalsYet(),
    reads: new ReadMemory(),
    progress: new Progress(),
    replies: noRepliesYet(),
    tests: new TestCheck(opts),
    helpers,
    tasks,
    fitness,
    isChat: opts.origin?.kind === "chat",
    canWriteFile: ["write_file", "edit_file", "multi_edit"].some((t) =>
      access.permits(t),
    ),
    maxTurns: turnLimit(opts.maxIterations),
  };
}

/**
 * The conversation a run starts from: the chat's history and, for a resumed
 * run, the turns it had already taken with a note that they are done. Calls
 * without a result are dropped: a stopped run can leave one in the chat, a
 * checkpoint one where it was interrupted, and the server refuses both.
 * History and resumed turns are cleaned apart, to know which is which: a
 * checkpoint leaves the history out, since Resume adds its turns after it.
 * `incoming` is the same before cleaning.
 */
function openTranscript(opts: AgentRunOptions): {
  transcript: Transcript;
  incoming: Message[];
} {
  const incoming = [...opts.messages];
  const resumeTurns = opts.resumeFromTurns ?? [];
  if (resumeTurns.length > 0) {
    incoming.push(...rehydrateCheckpointTurns(resumeTurns, opts.conversationId));
    incoming.push({
      _tmpKey: makeTmpKey(),
      conversation_id: opts.conversationId,
      role: "system",
      content: RESUME_REVALIDATION_NOTE,
    });
  }
  const history = stripUnpairedToolCalls(opts.messages);
  const resumed = stripUnpairedToolCalls(incoming.slice(opts.messages.length));
  return {
    transcript: new Transcript([...history, ...resumed], new Set(history), opts),
    incoming,
  };
}

/** The document collections the model may name in `search_project_knowledge`.
 *  Their names are the user's own data: a model that may not receive documents
 *  gets none. */
async function knowledgeCorpora(
  opts: AgentRunOptions,
  access: RunAccess,
): Promise<string[]> {
  if (
    !access.permits("search_project_knowledge") ||
    !privateContextAllowedFor(opts.backend ?? "ollama", opts.model).documents
  )
    return [];
  try {
    return (await api.ragListCorpora()).map((c) =>
      sanitizePromptLine(c.name, SKILL_DESCRIPTION_MAX),
    );
  } catch (e) {
    logDiag({
      level: "warn",
      source: "agent-loop",
      message: "could not list knowledge corpora",
      detail: e,
    });
    return [];
  }
}

/**
 * Put the imported skills after the system prompt, for callers that ask for
 * them (chats, and Flow cards that list load_claude_skill), and limit the run
 * to the tools declared by the pinned ones and by any skill already loaded in
 * this history. All before a tool is offered.
 */
async function addSkills(
  opts: AgentRunOptions,
  access: RunAccess,
  messages: Message[],
): Promise<void> {
  if (opts.injectSkills) {
    const { injected, pinnedLimit } = await injectClaudeSkillsContext(
      messages,
      opts.conversationId,
      {
        catalog: access.permits("load_claude_skill"),
        scratchpad: access.permits("workflow_set"),
        pinnedBodies: opts.pinnedSkills === true,
      },
    );
    // Written by whoever made the skill, so the run holds outside text from
    // its first request on.
    if (injected) noteContent(access.egressState, "untrusted");
    if (pinnedLimit) access.narrowTo(pinnedLimit);
  }
  for (const declared of skillLimitsInHistory(messages)) access.narrowTo(declared);
}
