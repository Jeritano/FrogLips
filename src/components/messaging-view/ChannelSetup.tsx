import type { GatewayStatus } from "../../types";
import type { ChanCfg, ChannelSpec, FieldDef } from "./channels";
import { Credentials } from "./Credentials";
import { Field } from "./Field";
import { GroupChatsField } from "./GroupChatsField";
import { StatusPills } from "./StatusPills";
import type { useChannelDraft } from "./useChannelDraft";
import type { useChannelSave } from "./useChannelSave";

/** The page of a channel that works: how it is doing, what it needs, and
 *  saving it and switching it on. */
export function ChannelSetup({
  chan,
  cfg,
  status,
  draft,
  saving,
}: {
  chan: ChannelSpec;
  /** The saved settings of the channel. */
  cfg: ChanCfg;
  status: GatewayStatus | null;
  draft: ReturnType<typeof useChannelDraft>;
  saving: ReturnType<typeof useChannelSave>;
}) {
  const { hasToken, busy, message, saveChanges, toggleEnabled } = saving;
  const enabled = cfg.enabled === true;
  const allowedCount = (cfg.allowed_user_ids ?? []).length;
  const needsAuthServer =
    chan.id === "email" && !String(cfg.auth_serv_id ?? "").trim();
  const ready = hasToken && allowedCount > 0 && !needsAuthServer;

  const fields = chan.fields ?? [];
  const requiredFields = fields.filter((f) => !f.optional);
  const optionalFields = fields.filter((f) => f.optional);
  const renderField = (f: FieldDef) => (
    <Field key={f.key} name={f.label} desc={f.hint}>
      <input
        type="text"
        className="msg-field-input"
        placeholder={f.placeholder}
        value={draft.fields[f.key] ?? ""}
        onChange={(e) => draft.setField(f.key, e.target.value)}
        data-testid={`messaging-field-${f.key}`}
      />
    </Field>
  );

  return (
    <>
      {chan.beta && (
        <div className="msg-beta-note">
          <strong>Beta.</strong> This connector is implemented to the
          platform spec but has not yet been verified against a live{" "}
          {chan.name} server. Expect rough edges; please report issues.
        </div>
      )}
      <StatusPills enabled={enabled} ready={ready} status={status} />

      <Credentials chan={chan} />

      <div className="msg-section">Required</div>
      <Field
        name={chan.secretLabel}
        desc={
          <>
            {chan.secretHint}
            {hasToken ? " (a secret is saved)" : ""}
          </>
        }
      >
        <input
          type="password"
          className="msg-field-input"
          placeholder={hasToken ? "•••••••••• (saved)" : "Paste secret"}
          value={draft.secret}
          onChange={(e) => draft.setSecret(e.target.value)}
          data-testid="messaging-token-input"
        />
      </Field>

      {requiredFields.map(renderField)}

      <div className="msg-section">Allowed senders (required)</div>
      <Field
        name={chan.allowedLabel}
        desc={
          <>
            {chan.allowedHint}{" "}
            <strong>Required to enable</strong> — only these can drive your
            agent; the gateway won&apos;t start with an empty list.
          </>
        }
      >
        <input
          type="text"
          className="msg-field-input"
          placeholder="id1, id2"
          value={draft.allowed}
          onChange={(e) => draft.setAllowed(e.target.value)}
          data-testid="messaging-allowed-input"
        />
      </Field>

      {optionalFields.length > 0 && (
        <>
          <div className="msg-section">Optional</div>
          {optionalFields.map(renderField)}
        </>
      )}

      {chan.groups && (
        <GroupChatsField on={draft.groups} onChange={draft.setGroups} />
      )}

      <div className="msg-section">Safety</div>
      <div className="msg-instr">
        Remote (chat) runs are locked to <strong>read-only tools</strong> —
        no shell, file writes, web access, or desktop control. Links in
        replies are defanged and link previews are switched off, and a
        reply goes only to the conversation the allowed sender opened (the
        whole room when group chats are on). The gateway runs
        only while Froglips is open.
        {chan.id === "matrix" &&
          " On Matrix, use the bot only in a private room that just you and the bot are in."}
      </div>

      {message && <div className="msg-validate">{message}</div>}

      <div className="msg-footer">
        <label className="msg-toggle">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => void toggleEnabled(e.target.checked)}
            // Switching off is always possible.
            disabled={
              !enabled && (!hasToken || draft.parsedAllowed().length === 0)
            }
            data-testid="messaging-enable"
          />
          Enable {chan.name} gateway
        </label>
        <button
          type="button"
          className="msg-save"
          onClick={() => void saveChanges()}
          disabled={busy}
          data-testid="messaging-save"
        >
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>
    </>
  );
}
