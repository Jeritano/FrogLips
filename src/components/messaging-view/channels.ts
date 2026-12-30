/** One setting of a channel, besides its secret and who may write to it. */
export interface FieldDef {
  key: string;
  label: string;
  placeholder?: string;
  numeric?: boolean;
  hint?: string;
  /** Not needed to enable the channel; listed under "Optional". */
  optional?: boolean;
}

/** A messaging channel and what its page asks for. */
export interface ChannelSpec {
  id: string;
  name: string;
  color: string;
  badge: string;
  desc: string;
  available?: boolean;
  /** Implemented to spec but NOT yet verified against a live server — shown as
   *  a "Beta" badge + caution so we don't overclaim. */
  beta?: boolean;
  secretLabel?: string;
  secretHint?: string;
  allowedLabel?: string;
  allowedHint?: string;
  fields?: FieldDef[];
  /** Supports the per-channel group opt-in (direct messages otherwise). */
  groups?: boolean;
  creds?: string;
  guide?: { label: string; url: string };
}

export const CHANNELS: ChannelSpec[] = [
  {
    id: "telegram", name: "Telegram", color: "#229ED9", badge: "T", available: true,
    desc: "Run Froglips from Telegram direct messages (groups optional).",
    groups: true,
    secretLabel: "Bot token",
    secretHint: "Create a bot with @BotFather, then paste the token. Stored in your macOS Keychain (if the Keychain can't be used, in a file only your account can read).",
    allowedLabel: "Allowed user IDs",
    allowedHint: "Comma-separated numeric IDs from @userinfobot.",
    creds: "Message @BotFather, run /newbot, copy the token. Get your numeric ID from @userinfobot.",
    guide: { label: "Open setup guide", url: "https://core.telegram.org/bots#how-do-i-create-a-bot" },
  },
  {
    id: "matrix", name: "Matrix", color: "#0A1B2A", badge: "m", available: true,
    desc: "Run Froglips from Matrix direct rooms (group rooms optional). A room is direct only while it is invite-only, not world-readable, and holds just the bot and one allowed person, with no pending invites or requests to join and no email invite that was not revoked (an accepted one counts too); any other room is a group room. A reply to a direct message is not sent if its room stops being direct meanwhile.",
    groups: true,
    secretLabel: "Access token",
    secretHint: "A bot/user access token. Stored in your macOS Keychain (if the Keychain can't be used, in a file only your account can read).",
    allowedLabel: "Allowed user IDs",
    allowedHint: "Comma-separated Matrix IDs, e.g. @alice:matrix.org.",
    fields: [
      { key: "homeserver", label: "Homeserver URL", placeholder: "https://matrix.org" },
      { key: "bot_user_id", label: "Bot user ID", placeholder: "@yourbot:matrix.org" },
    ],
    creds: "In Element: Settings → Help & About → Access Token. Use your bot account's homeserver + @user:server.",
    guide: { label: "Matrix client-server API", url: "https://matrix.org/docs/" },
  },
  {
    id: "discord", name: "Discord", color: "#5865F2", badge: "D", available: true, beta: true,
    desc: "Run Froglips from Discord DMs (server channels optional).",
    groups: true,
    secretLabel: "Bot token",
    secretHint: "Bot token from the Discord Developer Portal (enable the Message Content intent).",
    allowedLabel: "Allowed user IDs",
    allowedHint: "Comma-separated numeric Discord user IDs.",
    creds: "discord.com/developers → New Application → Bot → Reset Token. Enable 'Message Content Intent'. Invite the bot to your server.",
    guide: { label: "Discord Developer Portal", url: "https://discord.com/developers/applications" },
  },
  {
    id: "slack", name: "Slack", color: "#4A154B", badge: "S", available: true, beta: true,
    desc: "Run Froglips from Slack DMs via Socket Mode (channels optional).",
    groups: true,
    secretLabel: "App token | Bot token",
    secretHint: "Both tokens separated by a pipe: xapp-… | xoxb-… (Socket Mode app token, then bot token).",
    allowedLabel: "Allowed user IDs",
    allowedHint: "Comma-separated Slack user IDs (e.g. U012ABCDEF).",
    creds: "api.slack.com/apps → create an app, enable Socket Mode (xapp- app token), add a bot token (xoxb-) with chat:write + im:history scopes and subscribe to message.im (add message.channels only if you allow channels).",
    guide: { label: "Slack Socket Mode", url: "https://api.slack.com/apis/socket-mode" },
  },
  {
    id: "mattermost", name: "Mattermost", color: "#0058CC", badge: "M", available: true, beta: true,
    desc: "Run Froglips from Mattermost direct messages (channels optional).",
    groups: true,
    secretLabel: "Bot token",
    secretHint: "A bot access token. Stored in your macOS Keychain (if the Keychain can't be used, in a file only your account can read).",
    allowedLabel: "Allowed user IDs",
    allowedHint: "Comma-separated Mattermost user IDs.",
    fields: [{ key: "server_url", label: "Server URL", placeholder: "https://your.mattermost.com" }],
    creds: "System Console → Integrations → Bot Accounts → create a bot, copy its token.",
    guide: { label: "Mattermost bot accounts", url: "https://developers.mattermost.com/integrate/reference/bot-accounts/" },
  },
  {
    id: "email", name: "Email", color: "#EA4335", badge: "@", available: true,
    desc: "Run Froglips over IMAP/SMTP email.",
    secretLabel: "Password",
    secretHint: "Your mailbox password or an app-specific password. Stored in your macOS Keychain (if the Keychain can't be used, in a file only your account can read).",
    allowedLabel: "Allowed sender addresses",
    allowedHint: "Comma-separated email addresses allowed to drive the agent.",
    fields: [
      { key: "username", label: "Email address", placeholder: "you@example.com" },
      { key: "imap_host", label: "IMAP host", placeholder: "imap.example.com" },
      { key: "imap_port", label: "IMAP port", placeholder: "993", numeric: true },
      { key: "smtp_host", label: "SMTP host", placeholder: "smtp.example.com" },
      { key: "smtp_port", label: "SMTP port", placeholder: "465", numeric: true },
      {
        key: "auth_serv_id",
        label: "Trusted mail server",
        placeholder: "mx.google.com",
        hint: "The server name your provider writes first in the Authentication-Results header of mail you receive (Gmail: mx.google.com). The From line of an email can be forged, so mail is accepted only when this server confirms the sender's domain (DMARC or aligned DKIM pass); anyone who can send as that domain passes. A message also has to name this mailbox in To or Cc (a Bcc copy is ignored), reach it within 30 minutes of being written, and is run only once, so a copy of someone else's mail or of an old message sent again is ignored. The sender's provider must sign the From, To (or Cc) and Date lines; Outlook.com and Microsoft 365 usually leave To unsigned, so mail sent from them is ignored, and as the receiving mailbox they write no server name there, so they are not supported yet. Required: without it all incoming mail is ignored.",
      },
      {
        key: "also_addressed_as",
        label: "Also addressed as",
        placeholder: "alias@example.com",
        optional: true,
        hint: "Other addresses that deliver into this mailbox, such as aliases or forwarding addresses, comma separated. Mail must name the email address above or one of these in To or Cc. Gmail dot and googlemail.com spellings and +tags of the address above are recognised without listing them.",
      },
    ],
    creds: "Use your provider's IMAP/SMTP hosts. For Gmail, create an App Password (2FA required).",
  },
  // Not yet wired — listed so the rail matches the roadmap.
  { id: "whatsapp", name: "WhatsApp", color: "#25D366", badge: "W", desc: "Run Froglips from WhatsApp." },
  { id: "signal", name: "Signal", color: "#3A76F0", badge: "S", desc: "Run Froglips from Signal." },
  { id: "imessage", name: "BlueBubbles (iMessage)", color: "#34DA50", badge: "B", desc: "Run Froglips from iMessage via BlueBubbles." },
  { id: "homeassistant", name: "Home Assistant", color: "#18BCF2", badge: "H", desc: "Run Froglips from Home Assistant." },
  { id: "dingtalk", name: "DingTalk", color: "#0089FF", badge: "D", desc: "Run Froglips from DingTalk." },
  { id: "feishu", name: "Feishu / Lark", color: "#00D6B9", badge: "F", desc: "Run Froglips from Feishu / Lark." },
  { id: "wecom", name: "WeCom", color: "#2F90FF", badge: "W", desc: "Run Froglips from WeCom." },
  { id: "wechat", name: "Weixin / WeChat", color: "#07C160", badge: "W", desc: "Run Froglips from WeChat." },
  { id: "qq", name: "QQ Bot", color: "#12B7F5", badge: "Q", desc: "Run Froglips from QQ." },
];

/** What the settings hold for one channel. */
export type ChanCfg = Record<string, unknown> & {
  enabled?: boolean;
  allowed_user_ids?: string[];
};
