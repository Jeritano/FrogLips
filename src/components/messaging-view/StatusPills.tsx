import type { GatewayStatus } from "../../types";

/** Whether the channel is on, set up and running, and how it is doing. */
export function StatusPills({
  enabled,
  ready,
  status,
}: {
  enabled: boolean;
  ready: boolean;
  status: GatewayStatus | null;
}) {
  return (
    <div className="msg-pills">
      <span className={`msg-pill${enabled ? " on" : ""}`}>
        {enabled ? "Enabled" : "Disabled"}
      </span>
      <span className={`msg-pill${ready ? " on" : " warn"}`}>
        {ready ? "Ready" : "Needs setup"}
      </span>
      <span className={`msg-pill${status?.running ? " on" : ""}`}>
        {status?.running
          ? `Gateway running${status.bot_username ? ` · ${status.bot_username}` : ""}`
          : "Gateway stopped"}
      </span>
      {status && status.messages_accepted + status.messages_blocked > 0 && (
        <span className="msg-pill">
          {status.messages_accepted} ok / {status.messages_blocked} blocked
        </span>
      )}
      {status?.last_error && (
        <span className="msg-pill warn">{status.last_error}</span>
      )}
    </div>
  );
}
