import { useEffect, useState } from "react";
import { api } from "../lib/tauri-api";
import { InstalledModels } from "./llmpm-panel/InstalledModels";
import { JobStatus } from "./llmpm-panel/JobStatus";
import { LlmpmCard } from "./llmpm-panel/LlmpmCard";
import { LlmpmNotFound } from "./llmpm-panel/LlmpmNotFound";
import { SearchBar } from "./llmpm-panel/SearchBar";
import { ServingBanner } from "./llmpm-panel/ServingBanner";
import { useLlmpmJob } from "./llmpm-panel/job";
import { useCatalogSearch } from "./llmpm-panel/useCatalogSearch";
import { useLlmpmModels } from "./llmpm-panel/useLlmpmModels";

/**
 * llmpm source for the Model Browser. Browse the HuggingFace GGUF catalog as
 * cards (matching the HF library layout), install via llmpm, then serve —
 * Froglips spawns `llmpm serve`, waits for the OpenAI endpoint, and
 * auto-registers it as a custom backend so it appears in the chat picker.
 */
export function LlmpmPanel() {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [missingReason, setMissingReason] = useState<string | null>(null);

  useEffect(() => {
    api
      .llmpmAvailable()
      .then((a) => {
        setAvailable(a.available);
        setMissingReason(a.reason ?? null);
      })
      .catch(() => setAvailable(false));
  }, []);

  const { busyRepo, progress, error } = useLlmpmJob();
  const { installed, serveStatus, install, serve, stop } =
    useLlmpmModels(busyRepo);
  const catalog = useCatalogSearch();
  const { hits, searching, searchErr } = catalog;

  const isInstalled = (repo: string) => installed.some((m) => m.repo === repo);

  if (available === false) return <LlmpmNotFound reason={missingReason} />;

  return (
    <div
      className="llmpm-panel"
      data-testid="llmpm-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
      }}
    >
      <SearchBar
        catalog={catalog}
        isInstalled={isInstalled}
        busy={busyRepo !== null}
        onInstall={(repo) => void install(repo)}
      />

      {serveStatus?.serving && (
        <ServingBanner status={serveStatus} onStop={() => void stop()} />
      )}

      {searchErr && (
        <div
          style={{
            padding: "var(--space-2) var(--space-3)",
            color: "var(--warn-fg)",
            fontSize: "var(--fs-xs)",
          }}
        >
          {searchErr} — paste an exact <code>org/model</code> above to install
          directly.
        </div>
      )}

      {installed.length > 0 && (
        <InstalledModels
          installed={installed}
          servedRepo={serveStatus?.repo}
          busyRepo={busyRepo}
          onServe={(repo) => void serve(repo)}
        />
      )}

      {/* Card grid — reuses the HF library's .hfl-grid / .hfl-card styling. */}
      {searching && hits.length === 0 ? (
        <div
          className="skeleton-list"
          aria-busy="true"
          aria-label="Loading catalog"
        >
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      ) : (
        <div className="hfl-grid" data-testid="llmpm-grid">
          {hits.map((m) => (
            <LlmpmCard
              key={m.id}
              m={m}
              installed={isInstalled(m.id)}
              serving={serveStatus?.repo === m.id}
              busy={busyRepo === m.id}
              anyBusy={busyRepo !== null}
              onInstall={() => void install(m.id)}
              onServe={() => void serve(m.id)}
            />
          ))}
        </div>
      )}

      {(progress || error) && <JobStatus progress={progress} error={error} />}
    </div>
  );
}
