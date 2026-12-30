import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { useEvent } from "../hooks/useEvent";
import { useHardwareProfile } from "../hooks/useHardwareProfile";
import { useAbliterateJob } from "../lib/abliterate";
import { api } from "../lib/tauri-api";
import { useModalA11y } from "../lib/use-modal-a11y";
import { isBackdropClick } from "../lib/backdrop";
import { LlmpmPanel } from "./LlmpmPanel";
import { OllamaLibraryView } from "./OllamaLibraryView";
import { AbliterateDialog } from "./model-browser/AbliterateDialog";
import { AbliterateJobRow } from "./model-browser/AbliterateJobRow";
import { CatalogTab } from "./model-browser/CatalogTab";
import {
  downloadGguf,
  pullModel,
  useDownloads,
} from "./model-browser/downloads";
import { InstalledModelsTab } from "./model-browser/InstalledModelsTab";
import { ModelScopeBrowserTab } from "./model-browser/ModelScopeBrowserTab";
import { OLLAMA, OLLAMA_FALLBACK } from "./model-browser/ollama-catalog";
import { OpenRouterBrowserTab } from "./model-browser/OpenRouterBrowserTab";
import { SourceSelect, type Source } from "./model-browser/SourceSelect";
import { useGgufTrees } from "./model-browser/useGgufTrees";
import { useInstalledModels } from "./model-browser/useInstalledModels";
import { useModelRemoval } from "./model-browser/useModelRemoval";

// Lazy-loaded HF library view. Pulls in ~600 LOC + its constants/sidebar/card
// chunks; we keep it out of the initial bundle so first-paint of the rest
// of ModelBrowser stays small.
const HuggingFaceLibraryView = lazy(() =>
  import("./HuggingFaceLibraryView").then((m) => ({
    default: m.HuggingFaceLibraryView,
  })),
);

function stopDownload(id: string) {
  void api.stopDownload(id).catch(() => undefined);
}

function openHfPage(id: string) {
  const page = `https://huggingface.co/${id}`;
  api.openExternal(page).catch(() => window.open(page, "_blank", "noreferrer"));
}

interface Props {
  onClose: () => void;
  onPulled: () => void;
  /** Chosen OpenRouter model id → parent activates it (cloud, no
   *  download) + closes the library. */
  onSelectOpenRouter?: (modelId: string) => void;
}

/**
 * The model library: one source at a time, with the downloads, the installed
 * models and removal shared by all of them.
 */
export function ModelBrowser({ onClose, onPulled, onSelectOpenRouter }: Props) {
  const [tab, setTab] = useState<Source>("installed");
  const [query, setQuery] = useState("");
  // Detected machine RAM for the Catalog tab's fit badges. Same module-deduped
  // hook the model picker uses, so the verdict is identical across surfaces.
  const { profile } = useHardwareProfile();
  const {
    pulling,
    ollamaProgress,
    done,
    errors,
    ggufDownloading,
    ggufProgress,
    finished,
  } = useDownloads();
  const installed = useInstalledModels(tab, finished);
  const removal = useModelRemoval({
    refresh: installed.refresh,
    refreshGguf: installed.refreshGguf,
    onRemoved: onPulled,
  });
  const ggufTrees = useGgufTrees();
  // The Hugging Face result cards are memoized, so their handlers must not
  // change.
  const pullFromHf = useEvent((id: string) => void pullModel(id, "hf", onPulled));
  const removeMlx = useEvent((id: string) => removal.requestRemove(id, "mlx"));

  /** Hugging Face model to make a copy of without its refusals. */
  const [abliterating, setAbliterating] = useState<string | null>(null);
  const copy = useAbliterateJob();
  const copyReady = copy?.outcome ? copy.target : null;
  const showNewCopy = useEvent(() => {
    void installed.refresh();
    onPulled();
  });
  useEffect(() => {
    if (copyReady) showNewCopy();
  }, [copyReady, showNewCopy]);

  return (
    <ModelBrowserOverlay onClose={onClose}>
      <div className="mb-panel">
        <div className="mb-header">
          <div className="mb-title">Model Library</div>
          {/* The Hugging Face view has a search box of its own. */}
          {tab !== "hf" && (
            <input
              data-testid="model-search"
              className="mb-search"
              placeholder={
                tab === "ollama"
                  ? "Search ollama.com…"
                  : tab === "catalog"
                    ? "Filter curated catalog…"
                    : tab === "openrouter"
                      ? "Filter OpenRouter models…"
                      : "Filter installed models…"
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
          )}
          {tab === "hf" && <div style={{ flex: 1 }} />}
          <button
            className="mb-close"
            onClick={onClose}
            aria-label="Close model library"
          >
            <X size={16} />
          </button>
        </div>

        <SourceSelect
          source={tab}
          installedCount={
            installed.ollama.length +
            installed.mlx.length +
            installed.gguf.length
          }
          onChange={(next) => {
            setTab(next);
            setQuery("");
            if (next === "installed") void installed.refresh();
          }}
        />

        <AbliterateJobRow />
        {abliterating && (
          <AbliterateDialog
            source={abliterating}
            onClose={() => setAbliterating(null)}
            onPull={pullFromHf}
          />
        )}

        <div className={`mb-list ${tab === "hf" ? "mb-list-hfl" : ""}`}>
          {tab === "installed" && (
            <InstalledModelsTab
              scanning={installed.scanning}
              installedOllama={installed.ollama}
              installedMlx={installed.mlx}
              ggufInstalled={installed.gguf}
              installedErr={installed.err}
              ggufInstalledErr={installed.ggufErr}
              deleting={removal.deleting}
              errors={errors}
              confirmDelete={removal.confirmDelete}
              query={query}
              requestRemove={removal.requestRemove}
              requestRemoveGguf={removal.requestRemoveGguf}
              onAbliterate={setAbliterating}
              onRetry={() => {
                void installed.refresh();
                void installed.refreshGguf();
              }}
            />
          )}

          {tab === "catalog" && (
            <CatalogTab
              catalog={OLLAMA}
              installedOllama={installed.ollama}
              machine={profile}
              query={query}
              pull={(name) => void pullModel(name, "ollama", onPulled)}
              requestRemove={(name) => removal.requestRemove(name, "ollama")}
              pulling={pulling}
              pullProgress={ollamaProgress}
              deleting={removal.deleting}
              done={done}
              errors={errors}
              confirmDelete={removal.confirmDelete}
            />
          )}

          {tab === "ollama" && (
            <OllamaLibraryView
              installedOllama={installed.ollama}
              pull={(name) => void pullModel(name, "ollama", onPulled)}
              requestRemove={(name) => removal.requestRemove(name, "ollama")}
              pulling={pulling}
              pullProgress={ollamaProgress}
              deleting={removal.deleting}
              done={done}
              errors={errors}
              confirmDelete={removal.confirmDelete}
              onStop={stopDownload}
              fallback={OLLAMA_FALLBACK}
              query={query}
            />
          )}

          {tab === "hf" && (
            <Suspense
              fallback={
                <div className="mb-empty">
                  <span className="mb-spinner mb-spinner-lg" /> Loading library
                  view…
                </div>
              }
            >
              <HuggingFaceLibraryView
                installedMlxIds={installed.mlxIds}
                installedOllamaIds={installed.ollamaIds}
                onPull={pullFromHf}
                onPullOllama={(name) => void pullModel(name, "ollama", onPulled)}
                onStop={stopDownload}
                onRequestRemove={removeMlx}
                onOpenHf={openHfPage}
                onAbliterate={setAbliterating}
                pulling={pulling}
                pullProgress={ollamaProgress}
                done={done}
                errors={errors}
                confirmDelete={removal.confirmDelete}
                gguf={{
                  installed: installed.gguf,
                  trees: ggufTrees.trees,
                  downloads: ggufDownloading,
                  progress: ggufProgress,
                  deleting: removal.deleting,
                  onToggleRepo: ggufTrees.toggle,
                  onDownloadFile: (repo, path) =>
                    void downloadGguf(
                      repo,
                      path,
                      installed.refreshGguf,
                      onPulled,
                    ),
                  onDeleteFile: removal.requestRemoveGguf,
                }}
              />
            </Suspense>
          )}

          {tab === "openrouter" && (
            <OpenRouterBrowserTab
              query={query}
              onSelect={(modelId) => {
                onSelectOpenRouter?.(modelId);
                onClose();
              }}
            />
          )}
          {tab === "llmpm" && <LlmpmPanel />}
          {tab === "modelscope" && <ModelScopeBrowserTab query={query} />}
        </div>
      </div>
    </ModelBrowserOverlay>
  );
}

/**
 * Modal a11y wrapper for the model browser. Owns the container ref + the
 * Escape / focus-trap behaviour.
 */
function ModelBrowserOverlay({
  onClose,
  children,
}: {
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y({ open: true, onClose, containerRef: ref });
  // Deterministically hide the top chrome (hamburger / collapse / view-
  // tabs / drag strip) while the library is open. z-index alone wasn't
  // enough — the chrome's fixed/absolute elements live in a stacking
  // context that paints above the modal regardless of z values.
  // Toggling a root class + `visibility:hidden` in CSS
  // sidesteps the stacking quirk entirely.
  useEffect(() => {
    document.documentElement.classList.add("chrome-hidden");
    return () => document.documentElement.classList.remove("chrome-hidden");
  }, []);
  return (
    <div
      className="mb-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Model library"
      ref={ref}
      onClick={(e) => {
        if (isBackdropClick(e)) onClose();
      }}
    >
      {children}
    </div>
  );
}
