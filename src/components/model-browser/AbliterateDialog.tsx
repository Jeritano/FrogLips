import { useEffect, useState } from "react";
import { ConfirmDialog } from "../ConfirmDialog";
import { api, type AbliteratePlan } from "../../lib/tauri-api";
import {
  shortName,
  startAbliterate,
  useAbliterateJob,
} from "../../lib/abliterate";
import { fmtBytesDecimal as fmtBytes } from "../../lib/format";

interface Props {
  /** Hugging Face model to copy. */
  source: string;
  onClose: () => void;
  /** Download a ready-made model instead. */
  onPull: (id: string) => void;
}

type Bits = 4 | 8 | null;

interface ReadyMade {
  id: string;
  downloads: number;
}

const SIZES: { bits: Bits; label: string; share: number }[] = [
  { bits: null, label: "Full size", share: 1 },
  { bits: 8, label: "8-bit", share: 17 / 32 },
  { bits: 4, label: "4-bit", share: 9 / 32 },
];

/** Bytes of the weights a repo's files add up to. */
async function weightsSize(repo: string): Promise<number | null> {
  const files = (await api.hfRepoFiles(repo)) as {
    path?: string;
    size?: number;
  }[];
  const size = files
    .filter((f) => f.path?.endsWith(".safetensors"))
    .reduce((sum, f) => sum + (f.size ?? 0), 0);
  return size > 0 ? size : null;
}

/** Models others already made from this one that run here as they are. */
async function readyMade(source: string): Promise<ReadyMade[]> {
  const name = shortName(source);
  const page = await api.hfListModels({
    search: `${name} abliterated`,
    sort: "downloads",
    filter: ["mlx"],
  });
  return (page.models as (ReadyMade & { tags?: string[] })[])
    .filter((m) => m.id !== source && !m.tags?.includes("gguf"))
    .slice(0, 3);
}

export function AbliterateDialog({ source, onClose, onPull }: Props) {
  const [bits, setBits] = useState<Bits>(null);
  const [size, setSize] = useState<number | null>(null);
  const [plan, setPlan] = useState<AbliteratePlan | null>(null);
  const [others, setOthers] = useState<ReadyMade[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const busy = useAbliterateJob()?.running ?? false;

  useEffect(() => {
    let gone = false;
    // Both only add to what the page says; the copy can be made without them.
    weightsSize(source).then(
      (s) => !gone && setSize(s),
      () => undefined,
    );
    readyMade(source).then(
      (o) => !gone && setOthers(o),
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, [source]);

  useEffect(() => {
    let gone = false;
    api.abliteratePlan(source, bits, size).then(
      (p) => {
        if (gone) return;
        setPlan(p);
        setError(null);
      },
      (e) => !gone && setError(String(e)),
    );
    return () => {
      gone = true;
    };
  }, [source, bits, size]);

  async function start() {
    setStarting(true);
    try {
      await startAbliterate(source, bits);
      onClose();
    } catch (e) {
      setError(String(e));
      setStarting(false);
    }
  }

  const problem =
    error ??
    plan?.problem ??
    (busy ? "Another copy is being made. Wait for it or stop it first." : null);
  const away = plan !== null && !plan.downloaded;

  return (
    <ConfirmDialog
      ariaLabel="Remove refusals"
      data-testid="abliterate-dialog"
      title={`Remove refusals from ${shortName(source)}`}
      onDismiss={onClose}
      actions={
        <>
          <button
            type="button"
            className="agent-confirm-deny"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="agent-confirm-allow"
            disabled={!plan || problem !== null || starting}
            onClick={() => void start()}
          >
            {away ? "Download and make the copy" : "Make the copy"}
          </button>
        </>
      }
    >
      <div className="mb-abl">
        <p>
          FrogLips makes a copy of this model that no longer turns requests
          down. The original stays as it is, and the work is done on this Mac.
          Your Mac will be busy for several minutes, longer for a large model.
        </p>
        <p>
          How well it works differs per model. You will see how many test
          requests it refused before and after.
        </p>
        {others.length > 0 && (
          <div>
            <div className="mb-section-title">Already made by others</div>
            {others.map((m) => (
              <div key={m.id} className="mb-abl-row">
                <span>{m.id}</span>
                <button
                  type="button"
                  className="mb-retry-btn"
                  onClick={() => {
                    onPull(m.id);
                    onClose();
                  }}
                >
                  Download this instead
                </button>
              </div>
            ))}
          </div>
        )}
        {plan && !plan.packed && (
          <fieldset className="mb-abl-sizes">
            <legend className="mb-section-title">Size of the copy</legend>
            {SIZES.map((s) => (
              <label key={s.label}>
                <input
                  type="radio"
                  name="abliterate-size"
                  checked={bits === s.bits}
                  onChange={() => setBits(s.bits)}
                />{" "}
                {s.label}
                {plan.size !== null &&
                  ` (about ${fmtBytes(plan.size * s.share)})`}
              </label>
            ))}
          </fieldset>
        )}
        {plan && (
          <p className="mb-abl-facts">
            {away
              ? `The model is not on this Mac yet${
                  plan.size !== null ? ` and is ${fmtBytes(plan.size)}` : ""
                }. `
              : ""}
            {plan.size !== null &&
              `It takes ${fmtBytes(plan.size)} of memory while it works. `}
            The copy will be called {plan.target}.
          </p>
        )}
        {problem && (
          <p className="mb-card-err" role="alert">
            {problem}
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}
