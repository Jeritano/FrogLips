import { formatSizeParen as formatSize } from "../../lib/format";
import { isCloudModel, isOllamaCloudModel } from "../../lib/model-locality";
import type { AllModels, CustomBackend } from "../../types";
import { optionCapabilitySuffix } from "./capabilities";
import type { ModelPick } from "./useModelPick";

interface Props {
  models: AllModels;
  customBackends: CustomBackend[];
  pick: ModelPick;
  disabled: boolean;
  /** The list is about to open. */
  onOpen: () => void;
  onBrowse: () => void;
  /** Both are empty when "pick a model" was chosen. */
  onChoose: (id: string, backend: string) => void;
}

/** The dropdown with every installed model and own server, by where it runs. */
export function ModelSelect({
  models,
  customBackends,
  pick,
  disabled,
  onOpen,
  onBrowse,
  onChoose,
}: Props) {
  const builtIn = models.native ?? [];
  const ollamaCloud = models.ollama.filter(
    (m) => m.remote === true || isOllamaCloudModel(m.id),
  );
  const ollamaLocal = models.ollama.filter((m) => !ollamaCloud.includes(m));
  // Own servers have the value `__custom__:<id>`, models `<backend>:<id>`.
  const value = pick.custom
    ? `__custom__:${pick.custom.id}`
    : pick.entry
      ? `${pick.entry.backend}:${pick.entry.id}`
      : "";

  function onChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const v = e.target.value;
    if (v === "__browse__") {
      onBrowse();
      return;
    }
    const custom = v.startsWith("__custom__:");
    const [backend, ...rest] = v.split(":");
    onChoose(
      custom ? v.slice("__custom__:".length) : rest.join(":"),
      custom ? "custom" : backend,
    );
  }

  return (
    <select
      data-shortcut="focus-model"
      value={value}
      onChange={onChange}
      onMouseDown={onOpen}
      onFocus={onOpen}
      disabled={disabled}
    >
      <option value="">— pick a model —</option>
      {ollamaLocal.length > 0 && (
        <optgroup label="Ollama (local)">
          {ollamaLocal.map((m) => (
            <option key={`ollama:${m.id}`} value={`ollama:${m.id}`}>
              {m.id}
              {optionCapabilitySuffix(m.backend, m.id)}
            </option>
          ))}
        </optgroup>
      )}
      {ollamaCloud.length > 0 && (
        <optgroup label="Ollama Cloud (runs on ollama.com)">
          {ollamaCloud.map((m) => (
            <option key={`ollama:${m.id}`} value={`ollama:${m.id}`}>
              ☁ {m.id}
              {optionCapabilitySuffix(m.backend, m.id)}
            </option>
          ))}
        </optgroup>
      )}
      {builtIn.length > 0 && (
        <optgroup label="Built-in engine">
          {builtIn.map((m) => (
            <option key={`native:${m.id}`} value={`native:${m.id}`}>
              {m.id}
              {formatSize(m.size_bytes)}
              {optionCapabilitySuffix(m.backend, m.id)}
            </option>
          ))}
        </optgroup>
      )}
      {models.mlx.length > 0 && (
        <optgroup label="MLX / HuggingFace">
          {models.mlx.map((m) => (
            <option key={`mlx:${m.id}`} value={`mlx:${m.id}`}>
              {m.id}
              {formatSize(m.size_bytes)}
              {optionCapabilitySuffix(m.backend, m.id)}
            </option>
          ))}
        </optgroup>
      )}
      {customBackends.length > 0 && (
        <optgroup label="Custom backends">
          {customBackends.map((b) => (
            <option key={`__custom__:${b.id}`} value={`__custom__:${b.id}`}>
              {isCloudModel("custom", b.id, b.base_url) ? "☁ " : ""}
              {b.name}
            </option>
          ))}
        </optgroup>
      )}
      <optgroup label="Add model">
        <option value="__browse__">⬇ Browse &amp; download models…</option>
      </optgroup>
    </select>
  );
}
