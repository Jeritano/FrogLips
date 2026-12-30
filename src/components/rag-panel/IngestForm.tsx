import { useCallback, useState } from "react";
import { api } from "../../lib/tauri-api";
import { fmtBytesBinary as fmtBytes } from "../../lib/format";
import type { RagIngestReport } from "../../types";

interface Props {
  onError: (text: string | null) => void;
  onInfo: (text: string | null) => void;
  /** A folder was indexed under this name, new or not. */
  onIndexed: (name: string) => Promise<void>;
}

/** Index a folder: typed as a path or picked in the system folder window. */
export function IngestForm({ onError, onInfo, onIndexed }: Props) {
  const [draftName, setDraftName] = useState("");
  const [draftRoot, setDraftRoot] = useState("");
  const [draftGlob, setDraftGlob] = useState("");
  const [ingesting, setIngesting] = useState(false);

  async function chooseFolder() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const { workspace_root } = await api.agentWorkspaceStatus();
      const folder = await open({
        directory: true,
        multiple: false,
        defaultPath: draftRoot.trim() || workspace_root || undefined,
        title: "Choose a folder to index",
      });
      if (typeof folder !== "string") return;
      onError(null);
      setDraftRoot(folder);
      if (!draftName.trim()) setDraftName(folder.split("/").pop() ?? "");
    } catch (e) {
      onError(`Could not open the folder window: ${String(e)}`);
    }
  }

  const handleIngest = useCallback(async () => {
    const name = draftName.trim();
    const root = draftRoot.trim();
    if (!name || !root) {
      onError("Name and folder path are required.");
      return;
    }
    setIngesting(true);
    onError(null);
    onInfo(null);
    try {
      const report: RagIngestReport = await api.ragIngestFolder(
        name,
        root,
        draftGlob.trim() || undefined,
      );
      onInfo(
        `Indexed '${name}': ${report.files_indexed}/${report.files_seen} files → ` +
          `${report.chunks_created} chunks (${fmtBytes(report.total_bytes, 1)}) ` +
          `in ${report.duration_ms} ms.`,
      );
      setDraftName("");
      setDraftRoot("");
      setDraftGlob("");
      await onIndexed(name);
    } catch (e) {
      onError(`Ingest failed: ${e}`);
    } finally {
      setIngesting(false);
    }
  }, [draftName, draftRoot, draftGlob, onIndexed, onError, onInfo]);

  return (
    <div className="rag-ingest-form">
      <input
        type="text"
        placeholder="Corpus name (e.g. my-project)"
        value={draftName}
        onChange={(e) => setDraftName(e.target.value)}
        disabled={ingesting}
        data-testid="rag-name"
      />
      <div className="rag-folder-row">
        <input
          type="text"
          placeholder="Absolute folder path (e.g. /Users/me/Code/my-project)"
          value={draftRoot}
          onChange={(e) => setDraftRoot(e.target.value)}
          disabled={ingesting}
          data-testid="rag-root"
        />
        <button
          type="button"
          onClick={() => void chooseFolder()}
          disabled={ingesting}
          data-testid="rag-choose-folder"
        >
          Choose folder…
        </button>
      </div>
      <input
        type="text"
        placeholder="Optional glob filter (e.g. **/*.{ts,tsx})"
        value={draftGlob}
        onChange={(e) => setDraftGlob(e.target.value)}
        disabled={ingesting}
      />
      <button
        onClick={handleIngest}
        disabled={ingesting || !draftName.trim() || !draftRoot.trim()}
        data-testid="rag-ingest"
      >
        {ingesting ? "Indexing…" : "Ingest folder"}
      </button>
    </div>
  );
}
