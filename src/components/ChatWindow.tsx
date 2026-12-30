import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { useAgentSettings } from "../hooks/useAgentSettings";
import { useApprovalQueue } from "../hooks/useApprovalQueue";
import { useChatSend } from "../hooks/useChatSend";
import { useCitationOpener } from "../hooks/useCitationOpener";
import { useEvent } from "../hooks/useEvent";
import { useMessageActions } from "../hooks/useMessageActions";
import { useModelLocality } from "../hooks/useModelLocality";
import { useWorkspaceRoot } from "../hooks/useWorkspaceRoot";
import type {
  AgentMetrics,
  AgentStatus,
  ConfirmDecision,
} from "../lib/agent-loop";
import type { ConfirmContext } from "../lib/agent-loop/types";
import { cloudProviderLabel, isCloudModel } from "../lib/model-locality";
import type { UnsavedCode } from "../lib/unsaved-code";
import type { ChatImage, Conversation, Memory, ServerStatus } from "../types";
import { AgentSettingsPanel } from "./AgentSettingsPanel";
import { AgentToolbar } from "./AgentToolbar";
import { ChatInput } from "./ChatInput";
import { CitationConfirmDialog } from "./CitationConfirmDialog";
import { ContextMeter } from "./ContextMeter";
import { ContextRolloverBanner } from "./ContextRolloverBanner";
import { EmptyChatLanding } from "./EmptyChatLanding";
import { ErrorBar } from "./ErrorBar";
import { ParamsPanel } from "./ParamsPanel";
import { ToolApprovalDialog } from "./ToolApprovalDialog";
import { ToolHistory } from "./ToolHistory";
import {
  CloudSendDialog,
  useCloudSendQuestion,
} from "./chat-window/CloudSendDialog";
import { EditMessageDialog } from "./chat-window/EditMessageDialog";
import { QuickReplyToast } from "./chat-window/QuickReplyToast";
import { RecallPill } from "./chat-window/RecallPill";
import { RestartNotice } from "./chat-window/RestartNotice";
import { ResumeBanner } from "./chat-window/ResumeBanner";
import { RoutingBar } from "./chat-window/RoutingBar";
import { SteeringRow } from "./chat-window/SteeringRow";
import {
  StreamingMessageList,
  useStreamingText,
} from "./chat-window/StreamingMessageList";
import { UnsavedCodeBar } from "./chat-window/UnsavedCodeBar";
import { useAgentMode } from "./chat-window/useAgentMode";
import {
  useProjectPolicy,
  useWorkspaceChoice,
} from "./chat-window/useAgentWorkspace";
import { useAutoRoute } from "./chat-window/useAutoRoute";
import { useCompareMode } from "./chat-window/useCompareMode";
import { useConversationParams } from "./chat-window/useConversationParams";
import { useInterruptedRun } from "./chat-window/useInterruptedRun";
import { useOpenConversation } from "./chat-window/useOpenConversation";
import { useReadyToSend } from "./chat-window/useReadyToSend";
import { useUpdateNote } from "./chat-window/useUpdateNote";

// Side-by-side compare, with its own model picker and streams: loaded when the
// user first opens it.
const CompareView = lazy(() =>
  import("./CompareView").then((m) => ({ default: m.CompareView })),
);

interface Props {
  status: ServerStatus | null;
  conversation: Conversation | null;
  onConversationCreated: (c: Conversation) => void;
  onMemoriesChanged?: () => void;
  /**
   * Invoked after a fork is created. Receives the new conversation id so the
   * host can refresh the sidebar and switch the active selection to it.
   */
  onForked?: (newConvId: number) => void;
  /**
   * Starts the model currently selected in the ModelPicker. Called when the
   * user sends with no backend running so the composer never has to sit
   * disabled. Resolves true once running.
   */
  ensureModel?: () => Promise<boolean>;
  /**
   * False while another view is on screen. The window stays mounted so a reply
   * or agent run keeps going; only its own content is hidden. Prompts a run is
   * waiting on (tool approval, cloud send) still show over the other view.
   */
  active?: boolean;
  /** True in a window that shows only this chat, without the other views. */
  ownWindow?: boolean;
  /** Reports when a reply or agent run starts and ends. */
  onRunningChange?: (running: boolean) => void;
}

/** Puts guidance the agent could no longer use back in the message box. */
function returnSteering(text: string) {
  window.dispatchEvent(
    new CustomEvent("chat-input:prefill", { detail: { text, append: true } }),
  );
}

/**
 * The chat: its messages, the message box and everything around it. It joins
 * the pieces in `chat-window/` with `useChatSend`, which sends a message and
 * has it answered.
 */
export function ChatWindow({
  status,
  conversation,
  onConversationCreated,
  onMemoriesChanged,
  ownWindow = false,
  onForked,
  ensureModel,
  active = true,
  onRunningChange,
}: Props) {
  // Badges and cloud checks below follow where the active model runs.
  useModelLocality(status);
  const { isStreaming, setStreaming, registerStreamSetter } =
    useStreamingText();
  const [agentStatus, setAgentStatus] = useState<AgentStatus>("idle");
  const [agentMetrics, setAgentMetrics] = useState<AgentMetrics | null>(null);
  const isWorking =
    isStreaming || agentStatus === "thinking" || agentStatus === "tool";
  const [err, setErr] = useState<string | null>(null);
  // A requested file the model left in the chat instead of writing it.
  const [unsavedCode, setUnsavedCode] = useState<UnsavedCode | null>(null);
  const [recalled, setRecalled] = useState<Memory[]>([]);
  const [showAgentSettings, setShowAgentSettings] = useState(false);
  const [showToolHistory, setShowToolHistory] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);

  const approvals = useApprovalQueue();
  const agent = useAgentSettings();
  const workspaceRoot = useWorkspaceRoot() ?? null;
  const workspace = useWorkspaceChoice(workspaceRoot);
  const projectPolicy = useProjectPolicy(workspaceRoot, active);
  const { updateMsg, checkUpdates, noteOpenedIn } = useUpdateNote();
  const citation = useCitationOpener(workspaceRoot, setErr, noteOpenedIn);

  /** The chat on screen, for code that goes on after an await. */
  const convRef = useRef<Conversation | null>(null);
  const { convParams, saveConvParams, showParams, setShowParams } =
    useConversationParams(conversation, convRef, setErr);
  const { messages, setMessages, ensureConversation, refreshMessages } =
    useOpenConversation({
      conversation,
      convRef,
      model: status?.model ?? null,
      convParams,
      setErr,
      // The reply bubble and error bar belong to the chat being left. Coming
      // back to a chat whose reply is still streaming shows it again.
      onOtherChat: (id) => {
        setStreaming(liveReply(id));
        setErr(null);
      },
      onConversationCreated,
    });
  const { autoRoute, toggleAutoRoute, routed, setRouted } = useAutoRoute();
  useEffect(() => {
    setRecalled([]);
    setRouted(null);
    setUnsavedCode(null);
    // Commands approved for the session apply to the chat they were given in.
    agent.setApprovedShellPrefixes([]);
  }, [conversation?.id]);

  useEffect(() => {
    onRunningChange?.(isWorking);
  }, [isWorking, onRunningChange]);

  // Coming back to the chat: pick up what changed while it was hidden. A run
  // in progress owns the message list, so it is left alone.
  const onReturn = useEvent(() => {
    agent.reloadPresets();
    if (!isWorking) refreshMessages();
  });
  const wasActiveRef = useRef(active);
  useEffect(() => {
    if (active && !wasActiveRef.current) onReturn();
    wasActiveRef.current = active;
  }, [active, onReturn]);

  const { agentAvailable, agentMode, toggleAgentMode } = useAgentMode(
    status,
    // The wizard's first prompt asks about a folder, so have one chosen.
    () => {
      if (!workspaceRoot) void workspace.chooseWorkspace();
    },
  );
  const { compareMode, toggleCompare, closeCompare } = useCompareMode(
    !!status?.running,
  );

  // One window at a time, first asked first shown; each answer goes to the
  // request it was given for (subagents can ask while another is open).
  const requestConfirmation = useEvent(
    (
      toolName: string,
      args: Record<string, unknown>,
      risk: string,
      context?: ConfirmContext,
    ): Promise<ConfirmDecision> =>
      approvals.request(toolName, args, risk, context),
  );
  const cloudSend = useCloudSendQuestion();

  const {
    send,
    resend,
    canSend,
    liveReply,
    resumeRun,
    abort,
    injectSteering,
  } = useChatSend({
    status,
    agentMode,
    agentAvailable,
    workspaceRoot,
    convParams,
    agent,
    messages,
    ensureConversation,
    convRef,
    requestConfirmation,
    setMessages,
    setStreaming,
    setErr,
    setRecalled,
    setAgentStatus,
    setAgentMetrics,
    onMemoriesChanged,
    routingEnabled: autoRoute,
    onRouted: setRouted,
    confirmCloudSend: cloudSend.ask,
    onUnsavedCode: setUnsavedCode,
    onSteeringUnused: returnSteering,
  });

  const { warming, readyToSend } = useReadyToSend({
    status,
    convRef,
    canSend,
    ensureModel,
    setErr,
  });
  const interruptedRun = useInterruptedRun({
    conversation,
    convRef,
    status,
    messages,
    agentOn: agentMode && agentAvailable,
    isWorking,
    resumeRun,
    setErr,
  });
  // Stable, so a status poll does not redraw the memoized composer. `false`
  // tells the composer to put the message back.
  const onSend = useEvent(async (text: string, images?: ChatImage[]) => {
    if (!(await readyToSend())) return false;
    interruptedRun.withdraw();
    return send(text, images);
  });

  // Stopping the run answers every waiting approval with "aborted", so no
  // loop stays parked and a late Allow cannot run the cancelled tool.
  const abortWithConfirm = useEvent(() => {
    approvals.settleAll({ approve: false, reason: "aborted" });
    abort();
  });
  // A model that was stopped sends nothing more, but its connection can stay
  // open for a long time: end the reply here, so the chat is not left waiting.
  const wasRunningRef = useRef<boolean>(false);
  useEffect(() => {
    const wasRunning = wasRunningRef.current;
    const nowRunning = !!status?.running;
    wasRunningRef.current = nowRunning;
    if (wasRunning && !nowRunning && isWorking) {
      abortWithConfirm();
      setStreaming(undefined);
      setAgentStatus("idle");
    }
  }, [status?.running, isWorking, abortWithConfirm]);

  const {
    editState,
    setEditState,
    onRegenerate,
    onEditUser,
    submitEdit,
    onForkMsg,
    retryLast,
  } = useMessageActions({
    messages,
    conversation,
    isWorking: isWorking || warming,
    resend,
    readyToSend,
    setMessages,
    setErr,
    onForked,
  });

  const runningModel = status?.running ? status.model : null;

  return (
    <>
      <div
        className="chat-window"
        onClick={citation.onCitationClick}
        hidden={!active}
        data-testid="chat-window"
      >
        {agentMode && agent.dryRun && (
          <div
            className="dry-run-banner"
            data-testid="agent-dry-run-banner"
            style={{ display: "flex", alignItems: "center", gap: 6 }}
          >
            <ShieldCheck size={14} /> Dry-run: tool side-effects suppressed
          </div>
        )}
        {interruptedRun.offer && <ResumeBanner {...interruptedRun.offer} />}
        {compareMode ? (
          <Suspense
            fallback={<div className="lazy-loading">Loading compare…</div>}
          >
            <CompareView
              status={status}
              history={messages}
              params={{
                temperature: convParams.temperature,
                top_p: convParams.top_p,
                max_tokens: convParams.max_tokens,
              }}
              onClose={closeCompare}
            />
          </Suspense>
        ) : messages.length === 0 && !isWorking ? (
          // Also without a chat, as on the very first start: the first message
          // creates one.
          <EmptyChatLanding
            modelReady={!!status?.running}
            ownWindow={ownWindow}
          />
        ) : (
          <StreamingMessageList
            registerStreamSetter={registerStreamSetter}
            messages={messages}
            conversationId={conversation?.id ?? null}
            workspaceRoot={workspaceRoot}
            currentModel={runningModel}
            agentStatus={agentStatus}
            visible={active}
            onRegenerate={onRegenerate}
            onEditUser={onEditUser}
            onFork={onForkMsg}
          />
        )}
        <div className="chat-input-wrap">
          <RecallPill
            conversationId={conversation?.id}
            recalled={recalled}
            setRecalled={setRecalled}
            setErr={setErr}
            onMemoriesChanged={onMemoriesChanged}
          />
          <ErrorBar
            message={err}
            onDismiss={() => setErr(null)}
            // Only for a failed send, whose message says it can be sent again
            // to retry; another error would get a button that does not help.
            onRetry={
              err && /retry/i.test(err) && !isWorking
                ? () => {
                    setErr(null);
                    void retryLast();
                  }
                : undefined
            }
            retryLabel="Retry"
          />
          {unsavedCode && (
            <UnsavedCodeBar
              unsaved={unsavedCode}
              workspaceRoot={workspaceRoot}
              onChange={setUnsavedCode}
              setErr={setErr}
            />
          )}
          <RoutingBar
            status={status}
            active={active}
            agentMode={agentMode}
            autoRoute={autoRoute}
            onToggleAutoRoute={toggleAutoRoute}
            routed={routed}
            compareMode={compareMode}
            onToggleCompare={toggleCompare}
          />

          {/* The toolbar is for the chat with one model; Compare has its own
              controls. */}
          {!compareMode && (
            <AgentToolbar
              conversation={conversation}
              messages={messages}
              agent={agent}
              agentMode={agentMode}
              agentAvailable={agentAvailable}
              agentStatus={agentStatus}
              agentMetrics={agentMetrics}
              activeModel={status?.model ?? null}
              isWorking={isWorking}
              workspaceRoot={workspaceRoot}
              projectPolicy={projectPolicy}
              convParams={convParams}
              showParamsPanel={showParams}
              showAgentSettings={showAgentSettings}
              showExportMenu={showExportMenu}
              onToggleAgent={toggleAgentMode}
              onToggleParams={() => setShowParams((v) => !v)}
              onToggleAgentSettings={() => setShowAgentSettings((v) => !v)}
              onToggleToolHistory={() => setShowToolHistory((v) => !v)}
              onToggleExportMenu={() => setShowExportMenu((v) => !v)}
              onCloseExportMenu={() => setShowExportMenu(false)}
            />
          )}
          {showParams && (
            <ParamsPanel
              params={convParams}
              onSave={saveConvParams}
              onClose={() => setShowParams(false)}
              disabled={isWorking}
            />
          )}
          {agentMode && showAgentSettings && (
            <AgentSettingsPanel
              agent={agent}
              workspaceRoot={workspaceRoot}
              workspaceErr={workspace.workspaceErr}
              onDismissWorkspaceErr={workspace.dismissWorkspaceErr}
              updateMsg={updateMsg}
              onChooseWorkspace={workspace.chooseWorkspace}
              onClearWorkspace={workspace.clearWorkspace}
              onCheckUpdates={checkUpdates}
            />
          )}

          <ContextRolloverBanner
            messages={messages}
            status={status}
            conversation={conversation}
            onContinued={(newId) => onForked?.(newId)}
            isWorking={isWorking}
          />
          <RestartNotice lastError={status?.last_error} />
          {/* Not for a plain reply: it has no step at which to add guidance. */}
          <SteeringRow
            shown={agentMode && agentAvailable && isWorking}
            onSteer={injectSteering}
          />

          {!compareMode && (
            <div className="composer-row">
              <ChatInput
                // Without `ensureModel` a message cannot start the model.
                disabled={warming || (!status?.running && !ensureModel)}
                onSend={onSend}
                warming={warming}
                onAbort={abortWithConfirm}
                active={active}
                streaming={isWorking}
                currentModel={runningModel}
                status={status}
              />
              <ContextMeter
                messages={messages}
                model={runningModel}
                status={status}
              />
            </div>
          )}
        </div>

        {active && showToolHistory && (
          <ToolHistory
            messages={messages}
            onClose={() => setShowToolHistory(false)}
          />
        )}
        <QuickReplyToast />
      </div>

      {/* Outside the hidden part: a run started here may be waiting on the
          cloud question or a tool approval while another view is on screen. */}
      {cloudSend.question && (
        <CloudSendDialog
          question={cloudSend.question}
          status={status}
          onAnswer={cloudSend.answer}
        />
      )}
      {active && editState && (
        <EditMessageDialog
          text={editState.text}
          onChange={(text) => setEditState((s) => (s ? { ...s, text } : s))}
          onCancel={() => setEditState(null)}
          onSubmit={submitEdit}
        />
      )}
      {active && citation.citationConfirm && (
        <CitationConfirmDialog
          confirm={citation.citationConfirm}
          onCancel={citation.dismissConfirm}
          onOpen={citation.confirmOpen}
        />
      )}
      {approvals.current && (
        <ToolApprovalDialog
          key={approvals.current.id}
          request={approvals.current}
          waiting={approvals.waiting}
          workspaceRoot={workspaceRoot}
          onDecide={(d) =>
            approvals.current && approvals.settle(approvals.current.id, d)
          }
          cloudProvider={
            isCloudModel(status?.backend, status?.model)
              ? cloudProviderLabel(status?.backend, status?.model)
              : null
          }
        />
      )}
    </>
  );
}
