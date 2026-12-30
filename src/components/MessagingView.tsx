/* ── MessagingView ───────────────────────────────────────────────────────────
 *
 * Master-detail messaging hub (Hermes-style): channel rail + per-channel detail
 * pane with a credentials/setup section, the channel's fields (driven by a
 * per-channel schema), an enable toggle, and Save changes. Six channels are
 * wired (Telegram/Matrix/Discord/Slack/Mattermost/Email); the rest show "coming
 * soon". Secrets go straight to the Keychain via messagingSetToken.
 */

import { useState } from "react";
import { useSettings } from "../contexts/SettingsContext";
import { BrandIcon } from "./messaging-view/BrandIcon";
import { ChannelRail } from "./messaging-view/ChannelRail";
import { ChannelSetup } from "./messaging-view/ChannelSetup";
import { CHANNELS, type ChanCfg } from "./messaging-view/channels";
import { useChannelDraft } from "./messaging-view/useChannelDraft";
import { useChannelSave } from "./messaging-view/useChannelSave";
import { useGatewayStatuses } from "./messaging-view/useGatewayStatuses";

export function MessagingView() {
  const settings = useSettings();
  const [selected, setSelected] = useState("telegram");

  const chan = CHANNELS.find((c) => c.id === selected) ?? CHANNELS[0];
  const cfg = ((settings?.messaging as Record<string, ChanCfg> | undefined)?.[
    selected
  ] ?? {}) as ChanCfg;
  const draft = useChannelDraft(chan, cfg);
  const saving = useChannelSave(selected, draft);
  const statuses = useGatewayStatuses();

  return (
    <div className="msg-root" data-testid="messaging-view">
      <ChannelRail
        selected={selected}
        onSelect={setSelected}
        statuses={statuses}
      />

      <div className="msg-detail">
        <div className="msg-detail-inner">
          <div className="msg-head">
            <BrandIcon ch={chan} cls="msg-head-icon" />
            <div>
              <div className="msg-head-title">{chan.name}</div>
              <div className="msg-head-desc">{chan.desc}</div>
            </div>
          </div>

          {chan.available ? (
            <ChannelSetup
              chan={chan}
              cfg={cfg}
              status={statuses.find((s) => s.channel === selected) ?? null}
              draft={draft}
              saving={saving}
            />
          ) : (
            <div className="msg-soon">
              <strong>Coming soon.</strong> {chan.name} isn&apos;t wired up yet.
              Wired now: Telegram, Matrix, Discord, Slack, Mattermost, Email.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
