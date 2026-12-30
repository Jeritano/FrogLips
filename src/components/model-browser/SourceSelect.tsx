import { OLLAMA } from "./ollama-catalog";

/** Where the listed models come from. */
export type Source =
  | "ollama"
  | "hf"
  | "installed"
  | "catalog"
  | "openrouter"
  | "llmpm"
  | "modelscope";

interface Props {
  source: Source;
  installedCount: number;
  onChange: (source: Source) => void;
}

export function SourceSelect({ source, installedCount, onChange }: Props) {
  return (
    <div className="mb-tabs">
      <label className="mb-source-label" htmlFor="mb-source-select">
        Source:
      </label>
      <select
        id="mb-source-select"
        className="mb-source-select"
        value={source}
        onChange={(e) => onChange(e.target.value as Source)}
      >
        <option value="installed">Installed ({installedCount})</option>
        <option value="catalog">Catalog ({OLLAMA.length})</option>
        <option value="ollama">Ollama (live)</option>
        <option value="hf">HuggingFace (live)</option>
        <option value="openrouter">OpenRouter (cloud)</option>
        <option value="llmpm">llmpm (local serve)</option>
        <option value="modelscope">ModelScope (live)</option>
      </select>
    </div>
  );
}
