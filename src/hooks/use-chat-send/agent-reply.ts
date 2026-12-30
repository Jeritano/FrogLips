import type { AgentRunOptions } from "../../lib/agent-loop";
import {
  replyProvenance,
  turnHasExternalContent,
} from "../../lib/auto-memory-trust";
import { logDiag } from "../../lib/diagnostics";
import type { ReferenceAttached } from "../../lib/reference-data";
import { saveRunSettings } from "../../lib/run-settings";
import { api } from "../../lib/tauri-api";
import { unsavedCodeNote } from "../../lib/unsaved-code";
import type { AppSettings, MemoryMode, Message } from "../../types";
import { agentRunOptions, runLimits } from "./agent-options";
import { agentView } from "./agent-view";
import { rememberFacts } from "./facts";
import { saveAgentReply, saveStoppedReply } from "./save-agent-reply";
import { STALL_MESSAGE, isStallError, loadAgentLoop } from "./shared";
import { deliverSteering, type SteeringInbox } from "./steering";
import type {
  ChatNumbers,
  ChatSendConfig,
  CurrentSend,
  ResumedRun,
} from "./types";

const toolRows = (msgs: readonly Message[]) =>
  msgs.filter((m) => m.role === "tool").length;

/** Answer a send with an agent run: draw it, keep it resumable, and save what
 *  it says. */
export async function runAgentReply(
  send: CurrentSend,
  o: {
    outbound: ReferenceAttached;
    contextTokens: number | undefined;
    keepAlive: string;
    params: ChatNumbers;
    memoryMode: MemoryMode;
    resume: ResumedRun | undefined;
    inbox: SteeringInbox;
    readSettings: () => Promise<AppSettings>;
    settingsNow: () => AppSettings | null;
  },
  config: ChatSendConfig,
): Promise<void> {
  const { agent, workspaceRoot, setErr, setStreaming, setAgentStatus } = config;
  const { text, conv, ctrl, isShown } = send;
  const { resume } = o;
  const steering = deliverSteering(send, o.inbox.waiting, config);
  const view = agentView(send, o.outbound.restore, config);
  try {
    config.setAgentMetrics(null);
    const limits = runLimits(agent, workspaceRoot, resume);
    if (!limits.ok) {
      if (isShown()) setErr(limits.reason);
      return;
    }
    // A resumed run keeps its id, so its checkpoints replace the earlier ones
    // and closing it retires exactly this run.
    const runId = resume ? resume.runId : `run:${crypto.randomUUID()}`;
    if (!resume) {
      saveRunSettings(runId, {
        allowlist: limits.allowlist,
        dryRun: limits.dryRun,
        presetId: agent.activePreset?.id ?? null,
        presetName: agent.activePreset?.name ?? null,
        workspace: workspaceRoot,
      });
    }
    // Tool output (files, web pages, command output) entering this run makes
    // the final answer untrusted for automatic memory saving.
    const earlierToolRows = toolRows(send.baseHistory);
    let toolOutputSeen = !!resume;
    let modelAnswered = false;
    let mayHaveWritten = false;
    let replyCut = false;

    const agentLoop = await loadAgentLoop();
    const settings = await o.readSettings().catch(() => null);
    const subagents = settings?.max_concurrent_subagents;
    if (typeof subagents === "number" && Number.isFinite(subagents)) {
      agentLoop.setMaxConcurrentSubagents(subagents);
    }
    const runOptions: AgentRunOptions = {
      ...agentRunOptions(send, {
        messages: o.outbound.messages,
        limits,
        resume,
        agent,
        workspaceRoot,
        settings,
        settingsNow: o.settingsNow,
        contextTokens: o.contextTokens,
        keepAlive: o.keepAlive,
        params: o.params,
        requestConfirmation: config.requestConfirmation,
      }),
      onUpdate: (msgs) => {
        if (!toolOutputSeen && toolRows(msgs) > earlierToolRows)
          toolOutputSeen = true;
        view.showMessages(msgs);
      },
      onAssistantDelta: view.addText,
      onStreamReset: view.restartText,
      drainSteeringMessages: steering.drain,
      onStatusChange: (s) => {
        if (isShown()) setAgentStatus(s);
      },
      onMetrics: (m) => {
        modelAnswered = true;
        mayHaveWritten = m.mayHaveWritten === true;
        if (isShown()) config.setAgentMetrics(m);
      },
      onReplyCut: () => {
        replyCut = true;
      },
      onCheckpoint: (turns) => {
        // A checkpoint that cannot be written must never interrupt the run.
        api.agentRunCheckpoint(runId, conv.id, turns).catch((err) =>
          logDiag({
            level: "warn",
            source: "agent-loop",
            message:
              "agentRunCheckpoint failed — run state not durably saved this iteration",
            detail: err,
          }),
        );
      },
    };

    // The first send to a model that is not loaded yet often stalls while it
    // loads. That is tried once more by itself, since the model has usually
    // finished loading by then; a second stall shows the error. Never after a
    // Stop, and never once the model has answered: starting over would repeat
    // steps the run already carried out.
    let finalText: string | null;
    let retried = false;
    for (;;) {
      try {
        finalText = await agentLoop.runAgentLoop(runOptions);
        break;
      } catch (runErr) {
        const coldStart =
          !ctrl.signal.aborted && !modelAnswered && isStallError(runErr);
        if (retried || !coldStart) throw runErr;
        retried = true;
        steering.putBack();
        view.discardText();
        if (isShown()) {
          setStreaming(undefined);
          setAgentStatus("thinking");
          setErr(
            "Warming up the model… (first response can take a moment on a cold start) — retrying automatically.",
          );
        }
        logDiag({
          level: "info",
          source: "agent-loop",
          message:
            "cold-start stall detected — auto-retrying the agent run once",
        });
      }
    }
    if (retried && isShown()) setErr(null);
    // The run reached its end, so it is never offered for resume again. A
    // stopped run stays open, as does one that failed: the user may want to go
    // on with it.
    if (!ctrl.signal.aborted) {
      void api.agentRunClose(runId, conv.id).catch((err) =>
        logDiag({
          level: "warn",
          source: "agent-loop",
          message:
            "agentRunClose failed — finished run may still be offered for resume",
          detail: err,
        }),
      );
    }
    view.flushMessages();
    await steering.settle();

    if (finalText != null) {
      if (isShown()) {
        if (replyCut)
          setErr(
            "The reply was cut off at the length limit. Ask for a smaller piece, or raise Max tokens in this chat's parameters.",
          );
        if (!mayHaveWritten)
          config.onUnsavedCode?.(
            unsavedCodeNote({
              reply: finalText,
              userText: text,
              mode: "agent",
            }),
          );
      }
      // Saved with the reply, so the chat is judged the same way after it is
      // reopened.
      const external = turnHasExternalContent({
        text,
        history: send.baseHistory,
        images: send.images,
        toolOutputSeen,
      });
      await saveAgentReply(send, finalText, replyProvenance(external), config);
      void rememberFacts(send, finalText, {
        mode: o.memoryMode,
        external,
        source: "agent-mode",
        onAdded: config.onMemoriesChanged,
      });
    } else if (ctrl.signal.aborted && send.isLatest()) {
      // Stopped by the user, not replaced by a newer send.
      await saveStoppedReply(send, view.unfinishedText(), config.setMessages);
    }
  } catch (e) {
    if (!ctrl.signal.aborted && isShown()) {
      logDiag({
        level: "error",
        source: "agent-loop",
        message: "agent run failed",
        detail: e,
      });
      // An abort that the user did not ask for is an idle watchdog's.
      setErr(
        isStallError(e)
          ? STALL_MESSAGE
          : `Agent run failed: ${e}. Your message was kept — send again to retry.`,
      );
    }
  } finally {
    // A send that replaced this one has its own inbox, which stays open.
    if (send.isLatest()) o.inbox.close();
    steering.returnUnused();
    view.cancelTextFrame();
    if (send.finish()) {
      setStreaming(undefined);
      // The window has one agent status, not one per chat: reset it also when
      // another chat is open, or that chat's composer stays blocked.
      setAgentStatus("idle");
    }
  }
}
