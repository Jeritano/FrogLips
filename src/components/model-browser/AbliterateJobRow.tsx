import { api } from "../../lib/tauri-api";
import {
  dismissAbliterate,
  outcomeText,
  shortName,
  stepText,
  useAbliterateJob,
} from "../../lib/abliterate";

/** The running or last job, above the list of every source. */
export function AbliterateJobRow() {
  const job = useAbliterateJob();
  if (!job) return null;
  const name = shortName(job.target);
  return (
    <div className="mb-job" role="status" data-testid="abliterate-job">
      <div className="mb-job-text">
        {job.running ? (
          <>
            <strong>Making {name}:</strong> {stepText(job)}
          </>
        ) : job.outcome ? (
          <>
            <strong>{name} is ready.</strong> {outcomeText(job.outcome)}
          </>
        ) : (
          <>
            <strong>{name} was not made.</strong> {job.error}
          </>
        )}
        {job.running && (
          <div className="mb-pull-track">
            <div
              className={`mb-pull-fill${job.total > 0 ? "" : " indeterminate"}`}
              style={
                job.total > 0
                  ? { width: `${(100 * job.done) / job.total}%` }
                  : undefined
              }
            />
          </div>
        )}
      </div>
      {job.running ? (
        <button
          type="button"
          className="mb-retry-btn"
          onClick={() => void api.abliterateStop().catch(() => undefined)}
        >
          Stop
        </button>
      ) : (
        <button
          type="button"
          className="mb-retry-btn"
          onClick={dismissAbliterate}
        >
          Close
        </button>
      )}
    </div>
  );
}
