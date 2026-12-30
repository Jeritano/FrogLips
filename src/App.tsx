import { flushSync } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppHeader } from "./app/AppHeader";
import { AppMenu } from "./app/AppMenu";
import { AppWindows } from "./app/AppWindows";
import { ConversationList } from "./app/ConversationList";
import { DbNotice, useDbTrouble } from "./app/DbNotice";
import { DeleteToast } from "./app/DeleteToast";
import { FirstRunWizard } from "./app/FirstRunWizard";
import { HealthPill } from "./app/HealthPill";
import { KeptPages } from "./app/KeptPages";
import { paletteActions } from "./app/palette-actions";
import { UpdateToast } from "./app/UpdateToast";
import { useAppEvents } from "./app/useAppEvents";
import { useAppWindows } from "./app/useAppWindows";
import { useBackendEvents } from "./app/useBackendEvents";
import { useShortcuts } from "./app/useShortcuts";
import { useSidebarLayout } from "./app/useSidebarLayout";
import { useStartup } from "./app/useStartup";
import type { ViewId } from "./app/view-id";
import { ViewNav } from "./app/ViewNav";
import { AskUserHost } from "./components/AskUserHost";
import { BrandMark } from "./components/BrandMark";
import { ChatWindow } from "./components/ChatWindow";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBar } from "./components/ErrorBar";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { FirstRunTour } from "./components/FirstRunTour";
import { LiveRegion } from "./components/LiveRegion";
import { OllamaCloudRouteHost } from "./components/OllamaCloudRouteHost";
import { Kbd } from "./components/ui";
import { SettingsProvider } from "./contexts/SettingsContext";
import { useAppearance } from "./hooks/useAppearance";
import { useConversations } from "./hooks/useConversations";
import { useEvent } from "./hooks/useEvent";
import { useMessagingGateway } from "./hooks/useMessagingGateway";
import { usePlatformChrome } from "./hooks/usePlatformChrome";
import { useWindowGeometry } from "./hooks/useWindowGeometry";
import { announce } from "./lib/announce";
import { logDiag } from "./lib/diagnostics";
import { RoundtableRunProvider } from "./lib/roundtable/run-context";
import { api } from "./lib/tauri-api";
import { WorkflowRunProvider } from "./lib/workflow/run-context";
import { ScheduledWorkflowRunner } from "./lib/workflow/use-scheduled-run";
import type { Conversation, ServerStatus } from "./types";
import "./App.css";

/**
 * The main window: owns what its parts share (the model's status, the open
 * chat, the page shown) and places them.
 *
 * Streamed text never reaches this component. Replies live in ChatWindow, and
 * Flow and Table runs in providers that only their readers follow, so keep
 * those subscriptions out of here.
 */
function App() {
  const [status, setStatus] = useState<ServerStatus | null>(null);
  // Bridges messaging channels (Telegram) to the agent, limited to safe tools.
  // Mounted once; follows the channel switch in the settings.
  useMessagingGateway(status);
  // The open chat is shared by the sidebar, the model picker, the chat and the
  // branches window.
  const [current, setCurrent] = useState<Conversation | null>(null);
  const [memoryTick, setMemoryTick] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const list = useConversations({ current, setCurrent, setErr });
  const { conversations, conversationsRef, refreshConversations, pendingDelete } =
    list;
  const appearance = useAppearance();
  const windows = useAppWindows();
  const sidebar = useSidebarLayout();
  const [view, setView] = useState<ViewId>("chat");
  // A chat reply or agent run is in progress (dot on the Chat nav button).
  const [chatRunning, setChatRunning] = useState(false);

  // `updateFullscreen` also runs on every move and resize, so the menu button
  // follows the window buttons as they disappear in fullscreen.
  const { updateFullscreen } = usePlatformChrome();
  useWindowGeometry(updateFullscreen);

  const { wizardOpen, setWizardOpen } = useStartup({
    setStatus,
    refreshConversations,
    applyPersistedTheme: appearance.applyPersistedTheme,
  });

  useBackendEvents({
    setStatus,
    onError: setErr,
    onConversationsChanged: () => {
      refreshConversations().catch(() => {});
      // An import sends this too and may have added memories: recount.
      setMemoryTick((t) => t + 1);
    },
  });

  const dbTrouble = useDbTrouble();

  const openChat = useCallback((c: Conversation) => {
    setView("chat");
    setCurrent(c);
  }, []);

  function newChat() {
    setCurrent(null);
    setView("chat");
  }

  // The model picker is hidden outside Chat, where clicking or focusing it
  // would show nothing: go there first.
  function inModelPicker(shortcut: string, use: (el: HTMLElement) => void) {
    flushSync(() => setView("chat"));
    const el = document.querySelector<HTMLElement>(
      `[data-shortcut='${shortcut}']`,
    );
    if (el) use(el);
  }

  function openModelLibrary() {
    inModelPicker("open-library", (el) => el.click());
  }

  useShortcuts({
    newChat,
    openModelLibrary,
    togglePalette: () => windows.toggle("palette"),
    toggleCheatsheet: () => windows.toggle("shortcuts"),
    openSettings: () => windows.open("settings"),
  });
  useAppEvents({ setView, conversationsRef, openChat });

  // Reads the theme shown now; the commands below are made once.
  const toggleTheme = useEvent(appearance.toggleTheme);
  const actions = useMemo(
    () =>
      paletteActions({
        setView,
        openWindow: windows.open,
        newChat,
        toggleTheme,
        focusModelPicker: () => inModelPicker("focus-model", (el) => el.focus()),
        openModelLibrary,
        showWizard: () => setWizardOpen(true),
      }),
    [],
  );

  // Mirror error-bar text into the live region so screen-reader users hear
  // failures they'd otherwise only see.
  useEffect(() => {
    if (err) announce(`Error: ${err}`);
  }, [err]);

  // ModelPicker puts its "start the picked model" here, so a chat sent while
  // no model runs starts one instead of being refused.
  const ensureStartRef = useRef<(() => Promise<boolean>) | null>(null);

  // What ChatWindow gets must keep its identity: its message rows and composer
  // are memoized, and a new callback on every draw here would draw them all
  // again.
  const ensureModel = useCallback(
    () => ensureStartRef.current?.() ?? Promise.resolve(false),
    [],
  );
  const onConvCreated = useCallback((c: Conversation) => {
    setCurrent(c);
    refreshConversations().catch((err) =>
      logDiag({
        level: "warn",
        source: "app",
        message: "post-create refreshConversations failed",
        detail: err,
      }),
    );
  }, []);
  const onMemoriesChanged = useCallback(() => {
    setMemoryTick((t) => t + 1);
    announce("Memories updated");
  }, []);
  const onForked = useCallback(async (newConvId: number) => {
    await refreshConversations();
    try {
      const all = await api.listConversations();
      const created = all.find((c) => c.id === newConvId);
      if (created) setCurrent(created);
    } catch (err) {
      logDiag({
        level: "info",
        source: "app",
        message:
          "onForked: listConversations after fork failed — sidebar still reflects the new conv",
        detail: err,
      });
    }
  }, []);

  return (
    <div
      className="app"
      data-testid="app-ready"
      data-sidebar-collapsed={sidebar.collapsed ? "true" : undefined}
      style={{ "--left-sidebar-w": `${sidebar.width}px` } as React.CSSProperties}
    >
      {/* Starts scheduled flows whichever page is open. Draws nothing. Needs
          the app to be open and awake. */}
      <ScheduledWorkflowRunner status={status} />
      {/* Questions from agent runs in this window (chats and Flow cards). */}
      <AskUserHost />
      {/* Ollama Cloud chats while a proxy is set and the Ollama service does
          not use it. */}
      <OllamaCloudRouteHost />
      {/* The window has no title bar of its own (titleBarStyle: Overlay): this
          strip at the top, behind everything else, is where it is dragged. */}
      <div className="window-drag-strip" data-tauri-drag-region />
      <DbNotice trouble={dbTrouble} />
      {/* The order here is fixed: the menu button right of the green window
          button, and + New chat above the search box. */}
      <aside className="sidebar">
        <div className="sidebar-top" data-tauri-drag-region>
          <AppMenu
            hasChat={current !== null}
            onOpen={windows.open}
            onShowKnowledge={() => setView("knowledge")}
            onShowWizard={() => setWizardOpen(true)}
          />
          <CollapseButton
            collapsed={sidebar.collapsed}
            onToggle={sidebar.toggleCollapsed}
          />
          {/* Right-aligned, clear of the two buttons, which have a fixed
              place. */}
          <BrandMark
            variant="glyph"
            size={18}
            className="sidebar-brand"
            title="Froglips"
          />
        </div>
        <div className="sidebar-spacer-top" aria-hidden="true" />
        <HealthPill onOpenDiagnostics={() => windows.open("diagnostics")} />
        <ViewNav view={view} setView={setView} chatRunning={chatRunning} />
        <button
          className="new-chat"
          onClick={newChat}
          data-testid="new-chat-btn"
          title="New chat (⌘N)"
        >
          + New chat <Kbd>⌘N</Kbd>
        </button>
        <input
          className="conv-search"
          type="search"
          placeholder="Search conversations…"
          value={list.convSearch}
          onChange={(e) => list.setConvSearch(e.target.value)}
        />
        <ErrorBar message={err} onDismiss={() => setErr(null)} />
        <ConversationList
          list={list}
          currentId={current?.id ?? null}
          onOpen={openChat}
          onError={setErr}
        />
        <div className="sidebar-spacer-bottom" aria-hidden="true" />
      </aside>
      {/* Lies over the gap between sidebar and page, placed by the width var;
          outside the sidebar, which scrolls. */}
      {!sidebar.collapsed && (
        <div
          className="sidebar-resize-handle"
          onMouseDown={sidebar.startResize}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          title="Drag to resize the sidebar"
        />
      )}
      <main className="main">
        <AppHeader
          view={view}
          picker={{
            status,
            onStatusChange: setStatus,
            desiredModel: current?.model ?? null,
            exposeStart: (fn) => {
              ensureStartRef.current = fn;
            },
          }}
          appearance={appearance}
        />
        <KeptPages view={view} status={status} />
        {/* The chat stays mounted behind the other views: its reply or agent
            run, Stop button and approval prompts all live in ChatWindow, and
            unmounting it left the run going with nobody able to see, answer
            or stop it. */}
        <ErrorBoundary
          label="Chat"
          resetKey={current?.id ?? null}
          hideCard={view !== "chat"}
        >
          <ChatWindow
            active={view === "chat"}
            status={status}
            conversation={current}
            onConversationCreated={onConvCreated}
            onMemoriesChanged={onMemoriesChanged}
            onForked={onForked}
            ensureModel={ensureModel}
            onRunningChange={setChatRunning}
          />
        </ErrorBoundary>
      </main>
      <AppWindows
        windows={windows}
        status={status}
        current={current}
        conversations={conversations}
        memoryTick={memoryTick}
        appearance={appearance}
        onPickBranch={setCurrent}
        onShowWizard={() => setWizardOpen(true)}
      />
      <CommandPalette
        open={windows.isOpen.palette ?? false}
        onClose={() => windows.close("palette")}
        actions={actions}
        // A chat in its undo window is already deleted to the user.
        conversations={
          pendingDelete
            ? conversations.filter((c) => c.id !== pendingDelete.conv.id)
            : conversations
        }
        onOpenConversation={openChat}
      />
      {/* Opens by itself once, for a new user, and again on request. Waits for
          the setup wizard, so a new user never gets two dialogs at once. */}
      {wizardOpen === false && <FirstRunTour />}
      {wizardOpen === true && (
        <FirstRunWizard
          onClose={() => setWizardOpen(false)}
          onShowChat={() => setView("chat")}
        />
      )}
      <div className="toast-stack">
        <DeleteToast list={list} />
        <UpdateToast onError={setErr} />
      </div>
      <LiveRegion />
    </div>
  );
}

function CollapseButton({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <button
      type="button"
      className="topbar-btn topbar-collapse"
      aria-label={label}
      aria-pressed={collapsed}
      onClick={onToggle}
      title={label}
    >
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <line x1="9" y1="4" x2="9" y2="20" />
      </svg>
    </button>
  );
}

/**
 * App inside the providers that own Flow and Table runs, so a run survives
 * leaving its page: only a full reload ends it.
 */
function AppWithProviders() {
  return (
    <SettingsProvider>
      <WorkflowRunProvider>
        <RoundtableRunProvider>
          <App />
        </RoundtableRunProvider>
      </WorkflowRunProvider>
    </SettingsProvider>
  );
}

export default AppWithProviders;
// Named export kept for tests that import the inner component directly.
export { App };
