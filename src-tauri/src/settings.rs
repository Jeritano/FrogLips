use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct WindowGeometry {
    pub width: f64,
    pub height: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
}

/// See [`Settings::agent_full_access`].
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct AgentFullAccess {
    /// In every project, and without one.
    pub everywhere: bool,
    /// The project folders it is on for.
    pub projects: Vec<String>,
}

/// See [`Settings::model_options`].
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct ModelOptions {
    /// Context size in tokens; absent = the app's default for the model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
    /// "off" or a level the model offers; absent = the model's own default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct Settings {
    pub workspace_root: Option<String>,
    pub last_model: Option<String>,
    pub last_backend: Option<String>,
    pub memory_mode: Option<String>,
    pub active_preset_id: Option<String>,
    pub embedding_model: Option<String>,
    pub recall_threshold: Option<f32>,
    pub window: Option<WindowGeometry>,
    pub theme: Option<String>, // "dark" | "light"
    pub custom_backends: Option<Vec<CustomBackend>>,
    pub mcp_servers: Option<Vec<McpServerConfig>>,
    /// First-run setup wizard completion flag. Defaults to `false` for a
    /// fresh install so the wizard auto-opens; the Settings panel exposes a
    /// "Re-run setup wizard" button that flips this back to `false` on demand.
    /// Wrapped in `Option` so users on older settings.json files (where the
    /// field is absent) deserialize as `None` → wizard treats as `false` →
    /// runs once, then writes `Some(true)` and never bothers them again.
    pub setup_complete: Option<bool>,
    /// User-authored "About You" profile. When `enabled`, its fields are
    /// formatted into a system-prompt block so every chat and workflow agent
    /// knows who the user is. Absent on legacy installs → `None` → not used.
    pub user_profile: Option<UserProfile>,
    /// Ollama `keep_alive` sent with every local request ("5m"/"30m"/"-1").
    /// Default "30m" (the daemon's own 5m default makes idle reloads of
    /// 20-60GB models painfully common). Absent on legacy installs -> None.
    pub ollama_keep_alive: Option<String>,
    /// Optional MLX speculative-decoding draft model (same tokenizer family
    /// as the main model, e.g. a 0.6B beside a 32B). When set and the
    /// installed mlx_lm.server supports --draft-model, the spawn adds it:
    /// 1.5-2.5x decode on big models, output distribution unchanged.
    pub mlx_draft_model: Option<String>,
    /// Default max RESPONSE tokens for the MLX server (`--max-tokens`). NOTE:
    /// `mlx_lm.server` has no context-window flag — the context length is fixed
    /// by the model's own config — so the only user-settable generation knob is
    /// the default completion length, whose built-in default of 512 truncates
    /// long replies. When set (and the installed server supports the flag), the
    /// spawn passes it. `None` on legacy installs → the server's own default.
    /// A per-request `max_tokens` in the chat call still overrides this default.
    pub mlx_max_tokens: Option<i64>,
    /// Automatic background update checks. Default ON: `None` (legacy files /
    /// fresh installs) and `Some(true)` both enable it; only `Some(false)`
    /// (the Settings → General toggle) opts out. The brief 2026-06 default-off
    /// was for the "vanishing app" probe, whose real cause was a release-script
    /// `ln -sf` Desktop alias breaking the codesign seal (fixed) — not the
    /// updater. The frontend gate (useUpdateCheck) treats absent as enabled, so
    /// keeping this `Option<bool>` needs no migration. Manual check always works.
    pub auto_update_check: Option<bool>,
    /// Backend liveness probe (item 5, 2026-06-13). When enabled (DEFAULT true),
    /// the restart-watcher additionally checks that a ready backend still
    /// answers a lightweight HTTP GET each tick; after N consecutive failures it
    /// declares the backend unresponsive (MLX → eligible for the existing
    /// auto-restart; ollama → surfaced as degraded, never killed). `None` on
    /// legacy files → treated as enabled. Set `Some(false)` to disable.
    pub backend_liveness_probe: Option<bool>,
    /// User-registered APIs the agent can call by name via `call_api`. Keys
    /// live in the Keychain (account "api:{id}"); never in chat.
    pub saved_apis: Option<Vec<SavedApi>>,
    /// Folders the person added under Agent settings that the shell sandbox
    /// lets commands write to, as full real paths. Only the native folder
    /// picker adds one (`agent_write_folders_add`); a settings patch cannot.
    pub agent_write_folders: Option<Vec<String>>,
    /// Max agent tool-turns per run. `None` → the runner default (80). The
    /// frontend clamps to [5, 400]. Raise for long multi-file builds.
    pub agent_max_iterations: Option<i64>,
    /// Global cap on subagents running concurrently across the whole process
    /// (item 2). `None` → the frontend default (4). Bounds fan-out BREADTH so a
    /// wide subagent tree can't launch unbounded concurrent inference loops.
    pub max_concurrent_subagents: Option<i64>,
    /// Local-inference admission permits (item 1). `None` → 1 (serialize local
    /// inference so a fan-out doesn't thrash a single GPU/CPU). Cloud routes
    /// bypass the gate. Frontend clamps to >= 1.
    pub inference_permits: Option<i64>,
    /// Beginner "Simple mode" (W5B). When `Some(true)`, the agent toolbar +
    /// settings panel collapse the 47-tool firehose and advanced knobs to a
    /// curated minimal set, hiding the rest behind an Advanced expander. `None`
    /// on legacy files / fresh installs and `Some(false)` both mean OFF —
    /// today's full advanced UI — so existing users never suddenly lose
    /// controls. Toggled from the in-app Simple/Advanced control. Rides
    /// settings.json via serde(default); no DB migration.
    pub simple_mode: Option<bool>,
    /// Cached machine profile (RAM / cores / CPU) detected once on first launch
    /// and refreshed weekly, so the model picker and onboarding can size models
    /// to the hardware without re-probing sysctl every render. Absent on legacy
    /// installs → `None` → re-detected on next mount. No DB migration — rides
    /// settings.json via serde(default).
    pub hardware_profile: Option<HardwareProfile>,
    /// DB/storage maintenance policy (WS4, 2026-06-13). `None` on legacy files →
    /// the maintenance agent uses `MaintenanceConfig::default()` (safe phases
    /// enabled, archive-not-delete, no auto-VACUUM). Rides settings.json via
    /// serde(default); no DB migration. Old files load unchanged.
    pub maintenance: Option<MaintenanceConfig>,
    /// Built-in tools the user has switched OFF in the Skills & Tools hub. A
    /// GLOBAL list of tool names (e.g. "run_shell", "delete_path") that the
    /// agent-loop excludes from the system prompt's available-tools section, on
    /// top of the per-preset allowlist (this only ever FURTHER restricts).
    /// `None`/absent (legacy files, fresh installs) → empty → all tools enabled,
    /// i.e. today's behavior. Rides settings.json via serde(default); no DB
    /// migration.
    pub disabled_tools: Option<Vec<String>>,
    /// Gated macOS "Computer Use" mode (2026-06-16): when `Some(true)` the agent
    /// loop advertises + permits the cu_* desktop-control tools (screenshot →
    /// mouse/keyboard/scroll). Default OFF — `None` (legacy/fresh) and
    /// `Some(false)` both mean disabled; it is an explicit per-machine opt-in on
    /// top of the per-call confirmation modal and macOS Accessibility TCC. Rides
    /// settings.json via serde(default); no DB migration.
    pub computer_use_enabled: Option<bool>,
    /// Where the agent works without asking, except before deleting for good,
    /// sending something out or spending money. Set only by the user, in the
    /// main window; absent = it asks everywhere.
    pub agent_full_access: Option<AgentFullAccess>,
    /// The user's choices per model, by "<backend>:<model>".
    pub model_options: Option<std::collections::BTreeMap<String, ModelOptions>>,
    /// HIGH-2 (2026-05-29): forward-compatibility capture. Any top-level key
    /// this build doesn't recognise (because it was written by a NEWER build)
    /// is parked here and re-serialized verbatim on save, so opening an old
    /// build can't silently destroy a newer build's settings. Skipped when
    /// empty so it never appears in a fresh file.
    /// Messaging gateway config (2026-06-16): per-channel enable + allowed-sender
    /// allowlist for running the agent over chat platforms. Bot tokens live in the
    /// Keychain (key `messaging:<channel>`), NOT here. Absent (legacy/fresh) →
    /// gateway off. Declared before the flatten `extra` so serde captures it as a
    /// real key, not into the forward-compat bag.
    #[serde(default)]
    pub messaging: MessagingConfig,
    /// Outbound proxy URL, typically Tor (`socks5h://127.0.0.1:9050`). Every
    /// client from `net.rs` uses it: web tools, cloud model APIs, model catalogs
    /// and the updater. Loopback is never proxied, so local Ollama/MLX backends
    /// keep working. `None`/empty = direct. Applied on load and save.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_proxy: Option<String>,
    /// The proxy URL the user confirmed cannot reach their local network. Web
    /// tools need it for a proxy that resolves names and is not Tor. It counts
    /// only while it equals `web_proxy`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_proxy_confirmed: Option<String>,
    #[serde(flatten, default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// Cached snapshot of the host machine — RAM, core counts, CPU brand — plus the
/// unix-seconds timestamp it was detected at (so a stale profile re-detects).
/// Mirrors the live `system_info()` command result + `detected_at`.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct HardwareProfile {
    pub total_ram_gb: f64,
    pub physical_cores: u32,
    pub performance_cores: u32,
    pub cpu_brand: String,
    pub detected_at: i64,
}

/// Messaging gateway config. One entry per chat platform; v1 ships Telegram.
/// Bot tokens are NOT stored here (Keychain `messaging:<channel>`); this holds
/// only the enable flag + the allowed-sender allowlist.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct MessagingConfig {
    pub telegram: TelegramChannel,
    pub matrix: MatrixChannel,
    pub discord: DiscordChannel,
    pub slack: SlackChannel,
    pub mattermost: MattermostChannel,
    pub email: EmailChannel,
}

// `allowed_user_ids` is the SAFETY gate on every channel: the gateway refuses
// to start with an empty allowlist (an empty list would let anyone who finds
// the bot drive the agent). Secrets (tokens/passwords) live in the Keychain
// (`messaging:<channel>`), never here — these structs hold only the enable
// flag, the allowlist, and non-secret connection fields.

/// Telegram: numeric user IDs from @userinfobot.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct TelegramChannel {
    pub enabled: bool,
    pub allowed_user_ids: Vec<String>,
    /// Answer in group rooms too (only when the bot is mentioned). Off by
    /// default: direct messages only.
    pub allow_groups: bool,
}

/// Matrix: `homeserver` base URL (e.g. https://matrix.org); access token in
/// Keychain. `bot_user_id` (the bot's own @user:server) is used to skip echo.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct MatrixChannel {
    pub enabled: bool,
    pub allowed_user_ids: Vec<String>,
    /// Answer in group rooms too (only when the bot is mentioned). Off by
    /// default: direct messages only.
    pub allow_groups: bool,
    pub homeserver: String,
    pub bot_user_id: String,
}

/// Discord: bot token in Keychain; allowlist is numeric user IDs.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct DiscordChannel {
    pub enabled: bool,
    pub allowed_user_ids: Vec<String>,
    /// Answer in group rooms too (only when the bot is mentioned). Off by
    /// default: direct messages only.
    pub allow_groups: bool,
}

/// Slack: Socket Mode needs two secrets — store as `app_token|bot_token` in the
/// Keychain (xapp- for the WS, xoxb- for postMessage). Allowlist = Slack user IDs.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct SlackChannel {
    pub enabled: bool,
    pub allowed_user_ids: Vec<String>,
    /// Answer in group rooms too (only when the bot is mentioned). Off by
    /// default: direct messages only.
    pub allow_groups: bool,
}

/// Mattermost: `server_url` (https://your.server); bot token in Keychain.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct MattermostChannel {
    pub enabled: bool,
    pub allowed_user_ids: Vec<String>,
    /// Answer in group rooms too (only when the bot is mentioned). Off by
    /// default: direct messages only.
    pub allow_groups: bool,
    pub server_url: String,
}

/// Email: IMAP receive + SMTP send. Password in Keychain. Allowlist = sender
/// addresses, trusted only with a sender-authentication pass (`auth_serv_id`).
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct EmailChannel {
    pub enabled: bool,
    pub allowed_user_ids: Vec<String>,
    pub imap_host: String,
    pub imap_port: u16,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub username: String,
    /// authserv-id(s) of the user's receiving mail server (e.g. mx.google.com).
    /// Mail is accepted only when that server's Authentication-Results header
    /// shows DMARC or aligned DKIM pass for the From domain. Empty = no mail
    /// is accepted.
    pub auth_serv_id: String,
    /// Other addresses that deliver into this mailbox (aliases, forwarding
    /// addresses), comma separated. Mail must name the account's own address
    /// or one of these in To or Cc.
    pub also_addressed_as: String,
}

/// DB/storage maintenance policy (WS4). All fields carry conservative
/// defaults via `#[serde(default = …)]` so an old settings.json (which lacks
/// the whole `maintenance` block, or any individual field a newer build adds)
/// deserializes into the safe configuration. `Default` matches those defaults
/// so `maintenance: None` and an explicit all-defaults block behave identically.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct MaintenanceConfig {
    /// Master switch for the SAFE maintenance phases (caps, archive, reclaim).
    /// VACUUM is never run by the timer regardless — only via the explicit
    /// opt-in command. Default on.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Move messages older than `archive_age_days` to the cold archive DB,
    /// which takes them out of their chats. Off unless the file turns it on;
    /// while off, maintenance puts messages moved earlier back.
    #[serde(default)]
    pub archive_messages: bool,
    /// Age threshold (days) for archiving a message. Default 365.
    #[serde(default = "default_archive_age_days")]
    pub archive_age_days: i64,
    /// A conversation with any activity (newest message) within this many
    /// seconds is NEVER archived, even if some of its messages are old.
    /// Default 86400 (1 day).
    #[serde(default = "default_active_window_secs")]
    pub active_window_secs: i64,
    /// When true, archived rows are also hard-deleted from the archive DB after
    /// `archive_retention_days`. Default FALSE — archive-not-delete is the
    /// contract; a privacy-conscious user opts in to genuine deletion.
    #[serde(default)]
    pub hard_delete_archived: bool,
    /// Retention window (days) for `hard_delete_archived`: an archived row is
    /// hard-deleted only once it has lived in the archive at least this long.
    /// Default 365 (conservative). Ignored unless `hard_delete_archived`.
    #[serde(default = "default_archive_retention_days")]
    pub archive_retention_days: i64,
    /// Run a full `VACUUM` automatically. Default FALSE — VACUUM rewrites the
    /// whole DB and takes a global lock; it only runs via the explicit
    /// `db_maintenance_vacuum` command.
    #[serde(default)]
    pub auto_vacuum: bool,
    /// Minimum hours between scheduled maintenance passes. Default 6.
    #[serde(default = "default_idle_interval_hours")]
    pub idle_interval_hours: u64,
}

fn default_archive_age_days() -> i64 {
    365
}
fn default_archive_retention_days() -> i64 {
    365
}
fn default_active_window_secs() -> i64 {
    86_400
}
fn default_idle_interval_hours() -> u64 {
    6
}

impl Default for MaintenanceConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            archive_messages: false,
            archive_age_days: default_archive_age_days(),
            active_window_secs: default_active_window_secs(),
            hard_delete_archived: false,
            archive_retention_days: default_archive_retention_days(),
            auto_vacuum: false,
            idle_interval_hours: default_idle_interval_hours(),
        }
    }
}

/// Explicit, user-edited identity facts (the "Custom Instructions" pattern).
/// Stored locally in settings.json; never auto-populated. All fields optional
/// so a partially-filled profile is valid.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct UserProfile {
    /// Master switch. When false the profile is ignored even if filled in.
    pub enabled: bool,
    pub name: Option<String>,
    pub occupation: Option<String>,
    pub location: Option<String>,
    /// Free-text "anything else the AI should know about you".
    pub about: Option<String>,
    /// Free-text "how the AI should respond" (tone, format, length).
    pub response_style: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SavedApi {
    pub id: String,
    pub name: String,
    /// Scheme+host(+optional base path), e.g. "https://api.github.com". The
    /// agent supplies only a relative path, so it can never be steered off
    /// this host.
    pub base_url: String,
    /// Header the key is injected into (default "Authorization").
    #[serde(default = "default_auth_header")]
    pub auth_header: String,
    /// Value template with `{key}` substituted from the Keychain, e.g.
    /// "Bearer {key}" or "token {key}". If it lacks `{key}` the raw key is
    /// appended.
    #[serde(default = "default_auth_template")]
    pub auth_template: String,
    pub description: Option<String>,
    /// Keychain-backed; redacted on disk like custom_backends. Account
    /// namespace "api:{id}".
    pub api_key: Option<String>,
}

fn default_auth_header() -> String {
    "Authorization".to_string()
}
fn default_auth_template() -> String {
    "Bearer {key}".to_string()
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct CustomBackend {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
    /// Whether this server may be on this Mac or the local network. Unset means
    /// it was saved before this choice existed, and keeps the old yes. Off
    /// still allows an address that itself is local, such as `192.168.1.5`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_lan: Option<bool>,
    /// The user agreed to send the key over plain http, readable on the network.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_http_key: Option<bool>,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
pub struct McpServerConfig {
    pub name: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Variables for a local server. Values live in the Keychain (account
    /// `mcp_env:<name>`, bound to `command`, `args` and the variable set);
    /// settings.json and the webview only see [`REDACTED_MARKER`], which the
    /// native start fills in.
    #[serde(default)]
    pub env: std::collections::HashMap<String, String>,
    /// The variables of `env` given to the server as files: it gets each one's
    /// path in `<NAME>_FILE` instead of the value (see `mcp::secret_files`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_files: Vec<String>,
    /// Whether this server should be auto-started when the app launches.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Remote (streamable-HTTP) endpoint URL. When set, this is a remote MCP
    /// server: `command`/`args`/`env` are ignored and the bearer token (if any)
    /// is read from the Keychain under account `mcp:<name>`. When absent, it's
    /// a local stdio server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

fn default_true() -> bool {
    true
}

/// FALLBACK secret store: a mode-0600 JSON file (account → key) next to
/// settings.json. As of audit A28 the default backend is the macOS Keychain
/// (`keychain_*` above); this file is used only when the user reverts via
/// FROGLIPS_SECRETS_FILE=1, when a Keychain op fails (so a key is never lost),
/// and as the migration source on first Keychain read. Original no-Keychain
/// rationale (2026-06-02): the Keychain ACL reset on every ad-hoc re-sign,
/// re-prompting despite "Always Allow" — resolved now that releases ship under
/// a stable notarized Developer ID signature. File stays mode 0600 throughout.
fn secrets_path() -> Option<PathBuf> {
    config_dir().map(|d| d.join("secrets.json"))
}

/// Directory holding settings.json, secrets.json and other per-user config.
/// `FROGLIPS_SETTINGS_DIR` relocates it; test builds without that override use
/// a per-process temp directory, never the real profile.
pub fn config_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("FROGLIPS_SETTINGS_DIR") {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    if cfg!(test) {
        return crate::util::app_state_dir().ok().map(|d| d.join("config"));
    }
    dirs::config_dir().map(|d| d.join("Froglips"))
}

/// Serializes secret-file read-modify-write so concurrent set/delete can't
/// clobber each other.
static SECRETS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn load_secrets() -> std::collections::BTreeMap<String, String> {
    let Some(p) = secrets_path() else {
        return Default::default();
    };
    // Absent file → empty map (first run, fine). PRESENT-but-corrupt → quarantine
    // the original to `secrets.json.corrupt` before returning empty, so the next
    // write_secrets doesn't overwrite (destroy) a potentially-recoverable file
    // and the user gets a breadcrumb. Mirrors the settings.json + DB handling;
    // without this a truncated secrets.json silently wipes every API key.
    let bytes = match std::fs::read(&p) {
        Ok(b) => b,
        Err(_) => return Default::default(),
    };
    // Audit A28: this store is deliberately a mode-0600 file (not Keychain —
    // see above). Defensively re-assert 0600 on load: a backup/restore, a
    // manual edit, or a umask quirk could have left it group/other-readable,
    // exposing API keys to other users. Tighten it back if so.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&p) {
            if meta.permissions().mode() & 0o077 != 0 {
                let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
    match serde_json::from_slice(&bytes) {
        Ok(map) => map,
        Err(e) => {
            let quarantine = p.with_extension("json.corrupt");
            let _ = std::fs::rename(&p, &quarantine);
            crate::diagnostics::warn_with(
                "settings",
                "secrets.json was corrupt — quarantined to secrets.json.corrupt; \
                 stored API keys must be re-entered",
                serde_json::json!({ "error": e.to_string() }),
            );
            Default::default()
        }
    }
}

/// Atomically persist the secret map as a mode-0600 file (tmp write + rename).
fn write_secrets(map: &std::collections::BTreeMap<String, String>) -> bool {
    let Some(p) = secrets_path() else {
        return false;
    };
    if let Some(parent) = p.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let Ok(json) = serde_json::to_vec_pretty(map) else {
        return false;
    };
    // Unique per-process tmp + O_EXCL create. Sec audit round 2: a fixed-name
    // "secrets.json.tmp" opened with create()+truncate() would (a) REUSE a
    // stale/pre-created tmp and let the final renamed file inherit ITS perms
    // instead of 0600, and (b) FOLLOW a symlink planted at that path, writing
    // the plaintext keys through it. The whole no-Keychain design rests on the
    // file being 0600, so this must hold. create_new (O_EXCL) refuses both: it
    // always makes a fresh file (mode 0600 guaranteed to apply) and fails
    // atomically rather than following a pre-existing symlink.
    let tmp = p.with_extension(format!("json.tmp.{}", std::process::id()));
    // Clear a leftover from a previously-crashed write (removes the symlink
    // itself, not its target) so create_new can succeed on the next line.
    let _ = std::fs::remove_file(&tmp);
    use std::io::Write as _;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    let Ok(mut f) = opts.open(&tmp) else {
        return false;
    };
    if f.write_all(&json).and_then(|_| f.sync_all()).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    drop(f);
    // rename replaces the destination (incl. a symlink AT the dest) atomically
    // without following it. Clean up the tmp if the rename somehow fails.
    if std::fs::rename(&tmp, &p).is_ok() {
        true
    } else {
        let _ = std::fs::remove_file(&tmp);
        false
    }
}

/// Masked marker returned to the webview in place of a real API key — the
/// frontend never needs the plaintext, only whether a key is set.
pub const REDACTED_MARKER: &str = "__keychain__";

/// Whether to keep API keys in a 0600 file instead of the macOS Keychain.
/// L16: this used to key off `FROGLIPS_SETTINGS_DIR`, so relocating the config
/// directory in PRODUCTION silently downgraded secret storage from the Keychain
/// to a plaintext file. Decoupled: the test build (`cfg!(test)`) never touches
/// the real Keychain (no prompts / no login-keychain pollution), and a
/// production user must opt out explicitly via the dedicated
/// `FROGLIPS_DISABLE_KEYCHAIN` var. Relocating config no longer changes the
/// secret backend.
fn keychain_disabled() -> bool {
    cfg!(test) || std::env::var("FROGLIPS_DISABLE_KEYCHAIN").is_ok_and(|d| !d.is_empty())
}

/// Keychain service name for all Froglips API-key items (audit A28).
const KC_SERVICE: &str = "Froglips";

/// True when the Keychain backend is active. Off only when the user reverts to
/// the 0600 file via FROGLIPS_SECRETS_FILE=1 (escape hatch for the prompt churn
/// that drove the original file choice — on a notarized stable signature the
/// ACL should persist, but the file fallback is always there). Test mode is
/// handled separately by `keychain_disabled` at each call site.
fn use_keychain_backend() -> bool {
    !std::env::var("FROGLIPS_SECRETS_FILE").is_ok_and(|v| !v.is_empty())
}

/// Store an API key for `account`. Returns true iff the write landed — the
/// caller MUST check before blanking any on-disk plaintext (infra audit M11),
/// else the only copy of the key is lost. Default backend is the macOS Keychain
/// (A28); a Keychain failure falls back to the 0600 file so a key is never
/// dropped on the floor.
fn keychain_set(account: &str, key: &str) -> bool {
    if keychain_disabled() {
        // Test/disabled mode: never touch the real Keychain, but DO persist to
        // the 0600 file so set/get/delete stay symmetric and the secret can be
        // resolved later (the integration surface exercises real resolution).
        // Previously this was a pure no-op that stored nothing, which — paired
        // with save() blanking the on-disk plaintext on a "success" return —
        // made the key unrecoverable and keychain_get always None (bug, low).
        let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = load_secrets();
        map.insert(account.to_string(), key.to_string());
        return write_secrets(&map);
    }
    let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if use_keychain_backend() {
        // A save repeats every key; one already stored is not written again.
        let stored = security_framework::passwords::get_generic_password(KC_SERVICE, account)
            .is_ok_and(|v| v == key.as_bytes());
        let wrote = if stored {
            Ok(())
        } else {
            security_framework::passwords::set_generic_password(KC_SERVICE, account, key.as_bytes())
        };
        match wrote {
            Ok(()) => {
                // Purge any legacy plaintext copy now the Keychain holds it.
                let mut map = load_secrets();
                if map.remove(account).is_some() {
                    let _ = write_secrets(&map);
                }
                return true;
            }
            Err(e) => {
                crate::diagnostics::warn_with(
                    "settings",
                    &format!("keychain_set({account}) failed — falling back to 0600 file"),
                    serde_json::json!({ "account": account, "error": e.to_string() }),
                );
                // fall through to the file backend
            }
        }
    }
    let mut map = load_secrets();
    map.insert(account.to_string(), key.to_string());
    if write_secrets(&map) {
        true
    } else {
        crate::diagnostics::warn_with(
            "settings",
            &format!("secret_set({account}) failed"),
            serde_json::json!({ "account": account }),
        );
        false
    }
}

/// Fetch an API key for `account`. `None` if absent or unreadable. On the
/// Keychain backend a miss transparently migrates any legacy 0600-file copy
/// INTO the Keychain (and purges the file copy) so existing installs upgrade on
/// first read.
pub fn keychain_get(account: &str) -> Option<String> {
    match keychain_read_cached(account, None) {
        SecretRead::Found(v) => Some(v),
        SecretRead::Missing | SecretRead::Unreadable(_) => None,
    }
}

/// Read a stored secret, keeping "not stored" apart from "could not be read"
/// (locked keychain, denied access prompt) so callers can report the latter.
pub fn secret_read(account: &str) -> Result<Option<String>, String> {
    match keychain_read_cached(account, None) {
        SecretRead::Found(v) => Ok(Some(v)),
        SecretRead::Missing => Ok(None),
        SecretRead::Unreadable(e) => Err(e),
    }
}

/// Outcome of one secret lookup.
enum SecretRead {
    Found(String),
    /// Nothing stored for the account.
    Missing,
    /// Something may be stored but the read failed; the reason is attached.
    Unreadable(String),
}

/// `errSecItemNotFound` — the only Keychain read error that means "absent".
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

/// Accounts whose latest read failed for a reason other than "absent". A
/// blank value for one of these is "unknown", never "cleared": save() leaves
/// the stored key alone and redacted() still reports it as set.
static UNREADABLE: std::sync::Mutex<std::collections::BTreeSet<String>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

fn mark_unreadable(account: &str, reason: &str) {
    let first = UNREADABLE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(account.to_string());
    if first {
        crate::diagnostics::warn_with(
            "settings",
            "a stored API key could not be read (keychain locked or access denied); it is kept, not deleted",
            serde_json::json!({ "account": account, "error": reason }),
        );
    }
}

fn mark_readable(account: &str) {
    UNREADABLE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(account);
}

fn is_unreadable(account: &str) -> bool {
    UNREADABLE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(account)
}

/// Resolution core for `keychain_get`. `file_cache`, when `Some`, is a secrets
/// snapshot the caller already read this pass — used to satisfy the FILE-backed
/// read paths (disabled mode, non-Keychain backend, Keychain-miss migration
/// source) WITHOUT re-reading/re-stat'ing secrets.json per entry (perf, low:
/// `load()` resolves N backends + M APIs and otherwise paid N+M file reads).
/// `None` falls back to `load_secrets()`, preserving the standalone contract.
/// Migration WRITES always re-load fresh under the lock so the on-disk purge
/// stays correct under concurrency; the cache only short-circuits reads.
fn keychain_read_cached(
    account: &str,
    file_cache: Option<&std::collections::BTreeMap<String, String>>,
) -> SecretRead {
    let from_cache = |map: &std::collections::BTreeMap<String, String>| {
        map.get(account).filter(|s| !s.is_empty()).cloned()
    };
    let found = |v: Option<String>| match v {
        Some(v) => SecretRead::Found(v),
        None => SecretRead::Missing,
    };
    if keychain_disabled() {
        // Symmetric with keychain_set's disabled-mode path: resolve from the
        // 0600 file backend instead of returning None unconditionally, so the
        // set→get round-trip works under FROGLIPS_SETTINGS_DIR (bug, low).
        return found(match file_cache {
            Some(map) => from_cache(map),
            None => {
                let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
                from_cache(&load_secrets())
            }
        });
    }
    let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if use_keychain_backend() {
        let file_copy = || match file_cache {
            Some(map) => from_cache(map),
            None => from_cache(&load_secrets()),
        };
        match security_framework::passwords::get_generic_password(KC_SERVICE, account) {
            Ok(bytes) => {
                // Real Keychain hit. Self-heal: opportunistically purge any
                // stale 0600-file copy left behind by a migration whose
                // write_secrets() failed (bug, low).
                let val = String::from_utf8(bytes).ok().filter(|s| !s.is_empty());
                // A snapshot without this account means there is no copy to
                // purge, so the file is not read again.
                if val.is_some() && file_cache.is_none_or(|m| m.contains_key(account)) {
                    let mut map = load_secrets();
                    if map.remove(account).is_some() {
                        let _ = write_secrets(&map);
                    }
                }
                return found(val);
            }
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => {
                // Not in the Keychain — migrate from the legacy file.
                if let Some(v) = file_copy() {
                    if security_framework::passwords::set_generic_password(
                        KC_SERVICE,
                        account,
                        v.as_bytes(),
                    )
                    .is_ok()
                    {
                        let mut map = load_secrets();
                        if map.remove(account).is_some() {
                            let _ = write_secrets(&map);
                        }
                    }
                    return SecretRead::Found(v);
                }
                return SecretRead::Missing;
            }
            Err(e) => {
                // The read failed (locked, access denied). A fallback-file copy
                // is still a real key; otherwise report it as unreadable.
                return match file_copy() {
                    Some(v) => SecretRead::Found(v),
                    None => SecretRead::Unreadable(e.to_string()),
                };
            }
        }
    }
    found(match file_cache {
        Some(map) => from_cache(map),
        None => from_cache(&load_secrets()),
    })
}

/// Delete an API key for `account` (best-effort). Removes from BOTH the Keychain
/// and any legacy file copy so a delete can't leave a stale plaintext behind.
fn keychain_delete(account: &str) {
    if keychain_disabled() {
        // Test/disabled mode: delete from the 0600 file backend (the only store
        // set/get use in this mode) so delete stays symmetric with them (bug,
        // low). Never touch the real Keychain.
        let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut map = load_secrets();
        if map.remove(account).is_some() {
            let _ = write_secrets(&map);
        }
        return;
    }
    let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if use_keychain_backend() {
        let _ = security_framework::passwords::delete_generic_password(KC_SERVICE, account);
    }
    let mut map = load_secrets();
    if map.remove(account).is_some() {
        let _ = write_secrets(&map);
    }
}

/// Public wrapper: store a key for `account`. Used by the OpenRouter
/// built-in backend (custom_backend), which keeps its single key in the
/// Keychain rather than in `custom_backends`. Returns true on success.
pub fn keychain_set_account(account: &str, key: &str) -> bool {
    keychain_set(account, key)
}

/// Public wrapper: delete a key for `account`. See `keychain_set_account`.
pub fn keychain_delete_account(account: &str) {
    keychain_delete(account)
}

fn settings_path() -> Option<PathBuf> {
    config_dir().map(|d| d.join("settings.json"))
}

/// Public accessor for the settings.json path — used by the diagnostics
/// bundle exporter to include a (redacted) copy of the file.
pub fn settings_path_for_diagnostics() -> Option<PathBuf> {
    settings_path()
}

/// Where [`load`] moves a settings file it cannot parse.
pub fn quarantine_path(settings: &std::path::Path) -> PathBuf {
    settings.with_file_name("settings.json.corrupt")
}

/// Health-registry key for settings-file problems surfaced in the UI.
const HEALTH_KEY: &str = "settings";

/// Tighten a settings/secrets file to 0600 if a copy, restore or umask left it
/// readable by others.
fn tighten_file_mode(p: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(p) {
            if meta.permissions().mode() & 0o077 != 0 {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
    #[cfg(not(unix))]
    let _ = p;
}

/// What a damaged settings.json still told us.
struct Salvage {
    settings: Settings,
    /// Top-level fields that could not be recovered (reset to defaults).
    dropped: Vec<String>,
    /// The file named a proxy but its value could not be recovered.
    proxy_lost: bool,
}

/// Recover what we can from settings text that does not parse as `Settings`.
/// Valid JSON is salvaged field by field (and entry by entry for the list
/// fields), so one bad value no longer resets everything. Text that is not
/// JSON at all still yields the security-relevant fields when they can be
/// found. A proxy the file mentions but whose value is lost is reported (and
/// left unset here); the caller holds outbound traffic until the user saves a
/// proxy choice (see `net::hold_if_proxy_choice_lost`).
fn salvage_settings(text: &str) -> Salvage {
    use serde_json::{Map, Value};
    let mut dropped = Vec::new();
    let mut kept = Map::new();
    let mut proxy_lost = false;
    let probe = |k: &str, v: &Value| -> bool {
        let mut m = Map::new();
        m.insert(k.to_string(), v.clone());
        serde_json::from_value::<Settings>(Value::Object(m)).is_ok()
    };
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => {
            for (k, v) in map {
                if probe(&k, &v) {
                    kept.insert(k, v);
                    continue;
                }
                // List fields: keep the entries that are individually valid.
                if let (true, Value::Array(items)) = (
                    matches!(k.as_str(), "custom_backends" | "saved_apis" | "mcp_servers"),
                    &v,
                ) {
                    let good: Vec<Value> = items
                        .iter()
                        .filter(|it| probe(&k, &Value::Array(vec![(*it).clone()])))
                        .cloned()
                        .collect();
                    if good.len() < items.len() {
                        dropped.push(format!(
                            "{k} ({} invalid entries)",
                            items.len() - good.len()
                        ));
                    }
                    kept.insert(k, Value::Array(good));
                    continue;
                }
                if k == "web_proxy" {
                    proxy_lost = true;
                }
                dropped.push(k);
            }
        }
        _ => {
            // Not JSON (syntax error, truncation). Pull out the fields whose
            // loss would weaken protection or surprise the user.
            dropped.push("<whole file: not valid JSON>".into());
            let field = |name: &str, value_re: &str| -> Option<Value> {
                let re = regex::Regex::new(&format!(r#""{name}"\s*:\s*({value_re})"#)).ok()?;
                let cap = re.captures(text)?;
                serde_json::from_str::<Value>(cap.get(1)?.as_str()).ok()
            };
            const STRING_OR_NULL: &str = r#""(?:[^"\\]|\\.)*"|null"#;
            match field("web_proxy", STRING_OR_NULL) {
                Some(v) if probe("web_proxy", &v) => {
                    kept.insert("web_proxy".into(), v);
                }
                Some(_) => proxy_lost = true,
                None if text.contains("\"web_proxy\"") => proxy_lost = true,
                None => {}
            }
            for (name, re) in [
                ("disabled_tools", r#"\[[^\]]*\]"#),
                ("computer_use_enabled", "true|false|null"),
                ("setup_complete", "true|false|null"),
            ] {
                if let Some(v) = field(name, re).filter(|v| probe(name, v)) {
                    kept.insert(name.into(), v);
                }
            }
        }
    }
    let mut settings: Settings = serde_json::from_value(Value::Object(kept)).unwrap_or_default();
    // A recovered proxy that no longer validates is as good as lost.
    if let Some(p) = settings.web_proxy.as_deref() {
        if crate::net::validate_proxy_url(p).is_err() {
            proxy_lost = true;
        }
    }
    if proxy_lost {
        settings.web_proxy = None;
    }
    Salvage {
        settings,
        dropped,
        proxy_lost,
    }
}

/// Parse the on-disk settings.json without resolving any secret. `None` when
/// the file is absent or does not parse. Used to compare a save against the
/// state it replaces.
fn read_disk_settings() -> Option<Settings> {
    let p = settings_path()?;
    let text = std::fs::read_to_string(&p).ok()?;
    serde_json::from_str(&text).ok()
}

/// Load settings with API keys resolved from the Keychain. Performs a
/// one-time migration: any plaintext key still present in settings.json is
/// moved into the Keychain and blanked on disk.
pub fn load() -> Settings {
    let Some(p) = settings_path() else {
        return Settings::default();
    };
    let mut salvaged = false;
    let mut salvaged_prev: Option<Settings> = None;
    let mut s: Settings = match std::fs::read_to_string(&p) {
        // Missing/unreadable file → fresh defaults (first run). Not an error.
        Err(_) => return Settings::default(),
        Ok(text) => {
            tighten_file_mode(&p);
            match serde_json::from_str(&text) {
                Ok(parsed) => parsed,
                // A damaged settings.json is moved aside (so the original
                // survives for recovery) and salvaged field by field instead
                // of booting with defaults: one bad value must not drop the
                // proxy, disabled tools or the rest of the config. A proxy
                // choice that cannot be recovered holds outbound traffic.
                Err(e) => {
                    let quarantine = quarantine_path(&p);
                    let _ = std::fs::rename(&p, &quarantine);
                    let sv = salvage_settings(&text);
                    let mut reason = format!(
                        "settings.json could not be read in full and was moved to {}. ",
                        quarantine.display()
                    );
                    if sv.dropped.is_empty() {
                        reason.push_str("All settings were recovered.");
                    } else {
                        reason.push_str(&format!("Reset to defaults: {}.", sv.dropped.join(", ")));
                    }
                    // The proxy in effect after this load: the recovered one, or
                    // else the one already active (a save keeps it).
                    let in_effect = sv.settings.web_proxy.clone().or_else(crate::net::proxy_url);
                    let held = crate::net::hold_if_proxy_choice_lost(
                        &p,
                        &quarantine,
                        Some(Ok(text.clone())),
                        in_effect.as_deref(),
                    );
                    if sv.proxy_lost && held {
                        reason.push_str(
                            " The proxy setting could not be recovered, so outbound connections wait until you save your proxy choice in the Privacy panel.",
                        );
                    }
                    crate::health::set(HEALTH_KEY, crate::health::HealthState::Degraded, &reason);
                    crate::diagnostics::warn_with(
                        "settings",
                        &reason,
                        serde_json::json!({
                            "error": e.to_string(),
                            "quarantine": quarantine.display().to_string(),
                            "dropped": sv.dropped,
                            "proxy_lost": sv.proxy_lost,
                        }),
                    );
                    salvaged = true;
                    salvaged_prev = Some(sv.settings.clone());
                    sv.settings
                }
            }
        }
    };

    // Perf (low): read the 0600 secrets file ONCE for this whole resolution
    // pass instead of once per blank/redacted entry. Each entry's file-backed
    // read (disabled mode, file backend, or Keychain-miss migration source)
    // shares this snapshot; only Keychain round-trips and migration writes still
    // hit per entry, which is inherent. Snapshot under the same lock the helpers
    // use. Skipped entirely when there are no secret-bearing entries to resolve.
    let needs_resolution = s.custom_backends.as_ref().is_some_and(|v| !v.is_empty())
        || s.saved_apis.as_ref().is_some_and(|v| !v.is_empty());
    let file_cache = if needs_resolution {
        let _g = SECRETS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        Some(load_secrets())
    } else {
        None
    };
    let file_cache = file_cache.as_ref();

    // Resolve one entry's key. A read failure leaves `None` in memory (no
    // consumer ever sends a placeholder) and marks the account unreadable so
    // a later save cannot mistake it for "cleared".
    let resolve = |acct: &str| match keychain_read_cached(acct, file_cache) {
        SecretRead::Found(k) => {
            mark_readable(acct);
            Some(k)
        }
        SecretRead::Missing => {
            mark_readable(acct);
            None
        }
        SecretRead::Unreadable(e) => {
            mark_unreadable(acct, &e);
            None
        }
    };

    let mut migrated = false;
    // An id two entries share gets no key: either could be the one it was
    // entered for.
    let shared = ambiguous_key_accounts(&s);
    if let Some(backends) = s.custom_backends.as_mut() {
        for b in backends.iter_mut() {
            if shared.contains(&b.id) {
                b.api_key = None;
                continue;
            }
            match b.api_key.as_deref() {
                // Already redacted/blank on disk → pull the real key from Keychain.
                Some("") | Some(REDACTED_MARKER) | None => {
                    b.api_key = resolve(&b.id);
                }
                // Plaintext key on disk → migrate it into the Keychain.
                // Only mark `migrated` (which triggers the blank-on-disk
                // save below) when the Keychain write actually succeeded —
                // otherwise we'd destroy the only copy of the user's key.
                // Infra audit M11.
                Some(plain) => {
                    let plain_owned = plain.to_string();
                    if keychain_set(&b.id, &plain_owned) {
                        migrated = true;
                    }
                    // Either way, in-memory keeps the real key so the
                    // current session still works. If migration failed
                    // we'll retry next launch.
                }
            }
        }
    }
    if let Some(apis) = s.saved_apis.as_mut() {
        for a in apis.iter_mut() {
            let acct = format!("api:{}", a.id);
            if shared.contains(&acct) {
                a.api_key = None;
                continue;
            }
            match a.api_key.as_deref() {
                Some("") | Some(REDACTED_MARKER) | None => {
                    a.api_key = resolve(&acct);
                }
                Some(plain) => {
                    let plain_owned = plain.to_string();
                    if keychain_set(&acct, &plain_owned) {
                        migrated = true;
                    }
                }
            }
        }
    }
    // MCP server variables still in plaintext on disk move to the Keychain.
    // They stay as the marker in memory too: only a native start resolves them.
    let mcp_plain = s
        .mcp_servers
        .iter()
        .flatten()
        .any(|m| m.env.values().any(|v| v != REDACTED_MARKER));
    if salvaged {
        // Persist the salvaged settings so later loads see them instead of a
        // missing file. Keys are judged against the salvaged entries (the file
        // they were saved with is gone), so a key that could not be read is kept.
        if let Ok(out) = save_inner_with(&s, salvaged_prev) {
            reflect_mcp_env(&mut s, &out);
        }
    } else if migrated || mcp_plain {
        // Persist the blanked-on-disk form; in-memory keeps the keys.
        if let Ok(out) = save_inner(&s) {
            reflect_mcp_env(&mut s, &out);
        }
    }
    s
}

/// The settings for a caller that needs no API key: nothing is read from the
/// secret store, and keys are blank or marked, so never save the result.
pub fn load_plain() -> Settings {
    read_disk_settings().unwrap_or_else(load)
}

/// [`load`] for a load → change → save sequence: fails instead of returning
/// defaults when settings.json exists but cannot be read (permissions, too
/// many open files), so the caller never saves defaults over the user's file.
pub fn load_for_update() -> std::io::Result<Settings> {
    if let Some(p) = settings_path() {
        match std::fs::metadata(&p).and_then(|_| std::fs::File::open(&p)) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(std::io::Error::new(
                    e.kind(),
                    format!("settings.json could not be read ({e}); nothing was changed"),
                ))
            }
        }
    }
    Ok(load())
}

/// Serializes settings read-modify-write sequences across IPC commands.
/// `settings_set` / `setup_complete_set` / the agent workspace setter all do
/// load → mutate → save; without a shared lock two near-simultaneous writes
/// each load the same base, mutate different fields, and the second `save`
/// clobbers the first's change (lost update). Callers take this guard for the
/// whole sequence. std::sync::Mutex is fine — the critical section is a file
/// read + JSON munge + atomic write, no `.await` inside. MED (2026-05-29).
static UPDATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Acquire the settings update lock. Hold the returned guard across a
/// load → mutate → save sequence. Poison-tolerant (a panic mid-update
/// shouldn't wedge every future settings write).
pub fn lock_for_update() -> std::sync::MutexGuard<'static, ()> {
    UPDATE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Origin a per-entry key is bound to; an address that does not parse binds
/// nothing, so its key is never carried forward.
fn entry_origin(raw: &str) -> Option<String> {
    crate::redact::endpoint_origin(raw).filter(|o| !o.starts_with("unparsed:"))
}

/// The first id in `ids` that another entry also uses, compared trimmed and
/// ignoring ASCII case. Such entries would share one stored key.
pub fn duplicate_id<'a>(ids: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    let mut seen = std::collections::BTreeSet::new();
    ids.into_iter()
        .find(|id| !seen.insert(id.trim().to_ascii_lowercase()))
}

/// Ids used by more than one entry of `ids` (see [`duplicate_id`]), exactly as
/// written.
fn shared_ids<'a>(ids: impl Iterator<Item = &'a str> + Clone) -> Vec<&'a str> {
    let mut count = std::collections::BTreeMap::<String, usize>::new();
    for id in ids.clone() {
        *count.entry(id.trim().to_ascii_lowercase()).or_default() += 1;
    }
    ids.filter(|id| count[&id.trim().to_ascii_lowercase()] > 1)
        .collect()
}

/// Accounts of per-entry keys that more than one entry would use. No stored
/// key is given to, kept for, or saved from such an entry.
fn ambiguous_key_accounts(s: &Settings) -> std::collections::BTreeSet<String> {
    let backends = s.custom_backends.iter().flatten().map(|b| b.id.as_str());
    let apis = s.saved_apis.iter().flatten().map(|a| a.id.as_str());
    shared_ids(backends)
        .into_iter()
        .map(str::to_string)
        .chain(shared_ids(apis).into_iter().map(|id| format!("api:{id}")))
        .collect()
}

/// Accounts of the per-entry keys (custom backends, saved APIs) mapped to the
/// origin each key is bound to. An account more than one entry uses is bound
/// to nothing.
fn entry_key_origins(s: &Settings) -> std::collections::BTreeMap<String, Option<String>> {
    let mut m = std::collections::BTreeMap::new();
    for b in s.custom_backends.iter().flatten() {
        m.insert(b.id.clone(), entry_origin(&b.base_url));
    }
    for a in s.saved_apis.iter().flatten() {
        m.insert(format!("api:{}", a.id), entry_origin(&a.base_url));
    }
    for acct in ambiguous_key_accounts(s) {
        m.insert(acct, None);
    }
    m
}

/// Accounts of credentials stored outside settings.json but sent to a host
/// that settings.json names (messaging channels, remote MCP servers), mapped
/// to that host. Each value also lists sibling accounts that follow it.
fn endpoint_key_origins(
    s: &Settings,
) -> std::collections::BTreeMap<String, (Option<String>, Vec<String>)> {
    let mut m = std::collections::BTreeMap::new();
    let nonempty = |v: &str| (!v.trim().is_empty()).then(|| v.trim().to_ascii_lowercase());
    let msg = &s.messaging;
    m.insert(
        "messaging:matrix".to_string(),
        (
            crate::redact::endpoint_origin(&msg.matrix.homeserver),
            Vec::new(),
        ),
    );
    m.insert(
        "messaging:mattermost".to_string(),
        (
            crate::redact::endpoint_origin(&msg.mattermost.server_url),
            Vec::new(),
        ),
    );
    let e = &msg.email;
    let email = match (nonempty(&e.imap_host), nonempty(&e.smtp_host)) {
        (None, None) => None,
        (i, o) => Some(format!(
            "imap://{}:{} smtp://{}:{}",
            i.unwrap_or_default(),
            e.imap_port,
            o.unwrap_or_default(),
            e.smtp_port
        )),
    };
    m.insert("messaging:email".to_string(), (email, Vec::new()));
    for srv in s.mcp_servers.iter().flatten() {
        if let Some(url) = srv.url.as_deref().filter(|u| !u.trim().is_empty()) {
            m.insert(
                format!("mcp:{}", srv.name),
                (
                    crate::redact::endpoint_origin(url),
                    // The same accounts `mcp::credentials` keeps them under.
                    vec![format!("mcp_oauth:{}", srv.name)],
                ),
            );
        }
    }
    m
}

/// Persist settings. API keys are written to the macOS Keychain and replaced
/// with an empty placeholder in settings.json so no secret is stored
/// cleartext.
///
/// Stored credentials are bound to the endpoint they were saved for: the
/// "unchanged" marker carries a key forward only when the entry existed on
/// disk with the same origin (scheme, host, port); a changed or removed
/// endpoint drops its key so it is never sent to a host it was not entered
/// for.
pub fn save(s: &Settings) -> std::io::Result<()> {
    save_inner(s).map(|_| ())
}

/// [`save`], then reflect dropped keys into `s` so the caller (and the webview
/// it answers) sees the stored state.
pub fn save_reflecting(s: &mut Settings) -> std::io::Result<()> {
    let out = save_inner(s)?;
    reflect_mcp_env(s, &out);
    let dropped = out.dropped;
    for b in s.custom_backends.iter_mut().flatten() {
        if dropped.contains(&b.id) {
            b.api_key = None;
        }
    }
    for a in s.saved_apis.iter_mut().flatten() {
        if dropped.contains(&format!("api:{}", a.id)) {
            a.api_key = None;
        }
    }
    Ok(())
}

/// What a save stored, for callers that reflect it into their copy.
struct SaveOutcome {
    /// Accounts whose stored key was dropped.
    dropped: std::collections::BTreeSet<String>,
    /// Each MCP server's variables as written to settings.json.
    mcp_env: std::collections::BTreeMap<String, std::collections::HashMap<String, String>>,
}

/// Put the variables a save wrote (markers, or plaintext the Keychain refused)
/// into `s`, so memory and the webview see what is stored.
fn reflect_mcp_env(s: &mut Settings, out: &SaveOutcome) {
    for m in s.mcp_servers.iter_mut().flatten() {
        if let Some(env) = out.mcp_env.get(&m.name) {
            m.env = env.clone();
        }
    }
}

fn save_inner(s: &Settings) -> std::io::Result<SaveOutcome> {
    save_inner_with(s, read_disk_settings())
}

/// Keychain account holding one MCP server's variables.
fn mcp_env_account(name: &str) -> String {
    format!("mcp_env:{name}")
}

/// The launch an MCP server's stored variables are bound to: its program and
/// arguments in order. Another program or argument list never receives them.
pub fn mcp_env_launch(command: &str, args: &[String]) -> String {
    use sha2::{Digest, Sha256};
    let canon = serde_json::to_string(&(command, args)).unwrap_or_default();
    let digest = Sha256::digest(canon.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// One server's variables as kept in the Keychain.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct StoredMcpEnv {
    launch: String,
    env: std::collections::BTreeMap<String, String>,
}

enum McpEnvRead {
    Stored(StoredMcpEnv),
    Missing,
    Unreadable(String),
}

fn read_mcp_env(name: &str) -> McpEnvRead {
    let acct = mcp_env_account(name);
    match keychain_read_cached(&acct, None) {
        SecretRead::Found(raw) => {
            mark_readable(&acct);
            match serde_json::from_str::<StoredMcpEnv>(&raw) {
                Ok(v) => McpEnvRead::Stored(v),
                Err(_) => McpEnvRead::Missing,
            }
        }
        SecretRead::Missing => {
            mark_readable(&acct);
            McpEnvRead::Missing
        }
        SecretRead::Unreadable(e) => {
            mark_unreadable(&acct, &e);
            McpEnvRead::Unreadable(e)
        }
    }
}

/// Values already stored for `srv`'s launch: the Keychain copy saved for the
/// same program and arguments, overlaid by plaintext an earlier save had to
/// leave in settings.json (`prev`, same launch only).
fn kept_mcp_env(
    stored: Option<&StoredMcpEnv>,
    prev: Option<&McpServerConfig>,
    launch: &str,
) -> std::collections::BTreeMap<String, String> {
    let mut kept = stored
        .filter(|b| b.launch == launch)
        .map(|b| b.env.clone())
        .unwrap_or_default();
    if let Some(p) = prev.filter(|p| mcp_env_launch(&p.command, &p.args) == launch) {
        for (k, v) in &p.env {
            if v != REDACTED_MARKER {
                kept.insert(k.clone(), v.clone());
            }
        }
    }
    kept
}

/// Store one MCP server's variables in the Keychain and leave markers in
/// `srv` (the copy written to disk). A marker keeps the value stored for the
/// same launch; with another command, arguments or set of other variable
/// values it has nothing to keep, so the variable is dropped. If the Keychain
/// refuses the write the values stay in plaintext on disk, so none is lost.
fn store_mcp_env(srv: &mut McpServerConfig, prev: Option<&McpServerConfig>) {
    let acct = mcp_env_account(&srv.name);
    if srv.env.is_empty() {
        keychain_delete(&acct);
        return;
    }
    let launch = mcp_env_launch(&srv.command, &srv.args);
    let all_markers = srv.env.values().all(|v| v == REDACTED_MARKER);
    // Unchanged entry, already stored: nothing to do (the common save).
    if all_markers
        && prev.is_some_and(|p| {
            p.env.len() == srv.env.len()
                && p.env.values().all(|v| v == REDACTED_MARKER)
                && p.env.keys().all(|k| srv.env.contains_key(k))
                && mcp_env_launch(&p.command, &p.args) == launch
        })
    {
        return;
    }
    let stored = match read_mcp_env(&srv.name) {
        McpEnvRead::Stored(b) => Some(b),
        McpEnvRead::Missing => None,
        McpEnvRead::Unreadable(_) if all_markers => {
            // Unknown, not cleared: leave the stored copy and the markers.
            return;
        }
        McpEnvRead::Unreadable(e) => {
            // New values cannot be merged into a copy we cannot read; keep
            // them in plaintext until a later save can.
            crate::diagnostics::warn_with(
                "settings",
                "MCP server variables could not be stored: the Keychain copy could not be read",
                serde_json::json!({ "server": srv.name, "error": e }),
            );
            return;
        }
    };
    let kept = kept_mcp_env(stored.as_ref(), prev, &launch);
    // A marker keeps nothing when another variable is new, gone or changed.
    let kept = if same_variables(&srv.env, &kept) {
        kept
    } else {
        Default::default()
    };
    let mut values = std::collections::BTreeMap::new();
    let mut lost = Vec::new();
    for (k, v) in &srv.env {
        if v == REDACTED_MARKER {
            match kept.get(k) {
                Some(x) => {
                    values.insert(k.clone(), x.clone());
                }
                None => lost.push(k.clone()),
            }
        } else {
            values.insert(k.clone(), v.clone());
        }
    }
    if !lost.is_empty() {
        for k in &lost {
            srv.env.remove(k);
        }
        crate::diagnostics::warn_with(
            "settings",
            "stored MCP server variables removed: the server's command, arguments or other variables changed; enter them again",
            serde_json::json!({ "server": srv.name, "variables": lost }),
        );
    }
    if values.is_empty() {
        keychain_delete(&acct);
        return;
    }
    let blob = StoredMcpEnv {
        launch,
        env: values.clone(),
    };
    if stored.as_ref() == Some(&blob)
        || serde_json::to_string(&blob).is_ok_and(|text| keychain_set(&acct, &text))
    {
        for v in srv.env.values_mut() {
            *v = REDACTED_MARKER.to_string();
        }
    } else {
        for (k, v) in srv.env.iter_mut() {
            if let Some(x) = values.get(k) {
                *v = x.clone();
            }
        }
    }
}

/// Fill the stored values into an MCP server launch: each [`REDACTED_MARKER`]
/// in `env` becomes the value saved for this same server, program, arguments
/// and other variables. Any other launch gets an error, never a stored value.
pub fn mcp_env_resolve(
    name: &str,
    command: &str,
    args: &[String],
    env: std::collections::HashMap<String, String>,
) -> Result<std::collections::HashMap<String, String>, String> {
    if !env.values().any(|v| v == REDACTED_MARKER) {
        return Ok(env);
    }
    let launch = mcp_env_launch(command, args);
    let stored = match read_mcp_env(name) {
        McpEnvRead::Stored(b) => Some(b),
        McpEnvRead::Missing => None,
        McpEnvRead::Unreadable(e) => {
            return Err(format!(
                "the saved variables for '{name}' could not be read from the Keychain ({e})"
            ))
        }
    };
    let on_disk = read_disk_settings()
        .and_then(|d| d.mcp_servers.into_iter().flatten().find(|m| m.name == name));
    let kept = kept_mcp_env(stored.as_ref(), on_disk.as_ref(), &launch);
    if !kept.is_empty() && !same_variables(&env, &kept) {
        return Err(format!(
            "the saved variables of '{name}' are used only with the variables they were saved \
             with, and this start adds, leaves out or changes one; remove the server and add it \
             again with all its variables"
        ));
    }
    substitute_mcp_env(name, env, &kept)
}

/// Whether a start of server `name` gives, in plain text, a variable that
/// has a saved value. Such a start is asked about natively even when its
/// launch was confirmed before, so whether a typed value equals the saved one
/// never shows. A Keychain copy that cannot be read counts as saved.
pub fn mcp_env_restates_saved(name: &str, env: &std::collections::HashMap<String, String>) -> bool {
    let typed: Vec<&String> = env
        .iter()
        .filter(|(_, v)| v.as_str() != REDACTED_MARKER)
        .map(|(k, _)| k)
        .collect();
    if typed.is_empty() {
        return false;
    }
    let saved = match read_mcp_env(name) {
        McpEnvRead::Stored(b) => b.env.into_keys().collect(),
        McpEnvRead::Missing => std::collections::BTreeSet::new(),
        McpEnvRead::Unreadable(_) => return true,
    };
    let on_disk = read_disk_settings()
        .and_then(|d| d.mcp_servers.into_iter().flatten().find(|m| m.name == name));
    typed.iter().any(|k| {
        saved.contains(*k)
            || on_disk
                .as_ref()
                .is_some_and(|m| m.env.get(*k).is_some_and(|v| v != REDACTED_MARKER))
    })
}

/// Whether `env` names exactly the variables in `kept`, each as
/// [`REDACTED_MARKER`]: stored values are released only to the launch they
/// were saved with, nothing else changed. A value given in plain text for a
/// stored variable counts as a change whatever it is, so a start or save
/// never tells whether a guess matches the stored value.
fn same_variables(
    env: &std::collections::HashMap<String, String>,
    kept: &std::collections::BTreeMap<String, String>,
) -> bool {
    env.len() == kept.len()
        && env
            .iter()
            .all(|(k, v)| v == REDACTED_MARKER && kept.contains_key(k))
}

/// [`mcp_env_resolve`]'s substitution step.
fn substitute_mcp_env(
    name: &str,
    mut env: std::collections::HashMap<String, String>,
    kept: &std::collections::BTreeMap<String, String>,
) -> Result<std::collections::HashMap<String, String>, String> {
    for (k, v) in env.iter_mut() {
        if v == REDACTED_MARKER {
            *v = kept.get(k).cloned().ok_or_else(|| {
                format!(
                    "no saved value of {k} for '{name}' with this command and arguments; \
                     remove the server and add it again with its variables"
                )
            })?;
        }
    }
    Ok(env)
}

/// [`save_inner`] against an explicit `previous` state: the settings the
/// stored keys were saved with. Salvage passes the recovered settings, since
/// the damaged file has already been moved aside.
fn save_inner_with(s: &Settings, previous: Option<Settings>) -> std::io::Result<SaveOutcome> {
    // Applies to the next request; cached clients are tied to their proxy.
    // Settings without a proxy keep the active one (see net::proxy_for_save).
    let proxy_before = crate::net::proxy_url();
    let (proxy, confirmed) =
        crate::net::proxy_for_save(s.web_proxy.clone(), s.web_proxy_confirmed.clone());
    // The Ollama service Froglips started keeps the proxy it started with.
    crate::backend_process::ollama_after_proxy_change(proxy_before.clone());
    // Local MCP servers started under another proxy setting may go direct.
    crate::mcp::after_proxy_change(proxy_before);
    // Open chat connections keep the route they were dialed on.
    crate::messaging::after_proxy_change();
    let mut dropped = std::collections::BTreeSet::new();
    let Some(p) = settings_path() else {
        return Ok(SaveOutcome {
            dropped,
            mcp_env: Default::default(),
        });
    };
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let prev_entries = previous.as_ref().map(entry_key_origins).unwrap_or_default();
    let new_entries = entry_key_origins(s);
    let shared = ambiguous_key_accounts(s);
    // Whether a stored key for `acct` may stay with the entry as it is now:
    // the entry must have existed on disk with the same origin.
    let same_origin = |acct: &str| match (prev_entries.get(acct), new_entries.get(acct)) {
        (Some(Some(a)), Some(Some(b))) => a == b,
        _ => false,
    };
    // One rule for every per-entry key (custom backends + saved APIs).
    let apply = |acct: &str,
                 key: &mut Option<String>,
                 dropped: &mut std::collections::BTreeSet<String>| {
        match key.take() {
            // Two entries with this id would share the key: none is kept.
            Some(_) if shared.contains(acct) => {
                keychain_delete(acct);
                dropped.insert(acct.to_string());
                crate::diagnostics::warn_with(
                    "settings",
                    "stored API key removed: more than one entry uses this id",
                    serde_json::json!({ "account": acct }),
                );
                *key = Some(String::new());
            }
            // A fresh plaintext key → store it. If Keychain refuses, KEEP the
            // plaintext on disk so the key isn't lost — user can re-save once
            // Keychain access is restored. Infra audit M11.
            Some(k) if !k.is_empty() && k != REDACTED_MARKER => {
                if keychain_set(acct, &k) {
                    *key = Some(String::new());
                } else {
                    *key = Some(k);
                }
            }
            // "Unchanged": keep the stored key only for the same endpoint.
            Some(k) if k == REDACTED_MARKER => {
                if !same_origin(acct) {
                    keychain_delete(acct);
                    dropped.insert(acct.to_string());
                    if prev_entries.contains_key(acct) {
                        crate::diagnostics::warn_with(
                            "settings",
                            "stored API key removed: the endpoint changed; enter the key again for the new host",
                            serde_json::json!({ "account": acct }),
                        );
                    }
                }
                *key = Some(String::new());
            }
            // Blank. A key we could not read is unknown, not cleared — keep it
            // (still bound to its endpoint). Otherwise the user cleared it.
            _ => {
                if !(is_unreadable(acct) && same_origin(acct)) {
                    keychain_delete(acct);
                }
                *key = Some(String::new());
            }
        }
    };
    // Clone so we can strip keys for disk without disturbing the caller's copy.
    let mut on_disk = s.clone();
    on_disk.web_proxy = proxy;
    on_disk.web_proxy_confirmed = confirmed;
    for b in on_disk.custom_backends.iter_mut().flatten() {
        let acct = b.id.clone();
        apply(&acct, &mut b.api_key, &mut dropped);
    }
    for a in on_disk.saved_apis.iter_mut().flatten() {
        let acct = format!("api:{}", a.id);
        apply(&acct, &mut a.api_key, &mut dropped);
    }
    // MCP server variables: Keychain, bound to the server's program,
    // arguments and variable set. A removed server takes its variables and its
    // confirmations.
    let prev_mcp: std::collections::BTreeMap<&str, &McpServerConfig> = previous
        .as_ref()
        .and_then(|p| p.mcp_servers.as_ref())
        .into_iter()
        .flatten()
        .map(|m| (m.name.as_str(), m))
        .collect();
    let mut mcp_env = std::collections::BTreeMap::new();
    for m in on_disk.mcp_servers.iter_mut().flatten() {
        store_mcp_env(m, prev_mcp.get(m.name.as_str()).copied());
        mcp_env.insert(m.name.clone(), m.env.clone());
    }
    for name in prev_mcp.keys() {
        if !mcp_env.contains_key(*name) {
            keychain_delete(&mcp_env_account(name));
            crate::mcp::trust::forget(name);
        }
    }
    // Entries removed from the list take their key with them.
    for acct in prev_entries.keys() {
        if !new_entries.contains_key(acct) {
            keychain_delete(acct);
            dropped.insert(acct.clone());
        }
    }
    // Credentials sent to a host named here follow that host: when it changes
    // (or the entry goes away) the stored credential is dropped.
    if let Some(prev) = previous.as_ref() {
        let now = endpoint_key_origins(s);
        for (acct, (old, siblings)) in endpoint_key_origins(prev) {
            let Some(old) = old else { continue };
            let unchanged = now
                .get(&acct)
                .is_some_and(|(o, _)| o.as_deref() == Some(old.as_str()));
            if !unchanged {
                keychain_delete(&acct);
                for sib in &siblings {
                    keychain_delete(sib);
                }
                crate::diagnostics::warn_with(
                    "settings",
                    "stored credential removed: its server address changed; enter it again",
                    serde_json::json!({ "account": acct }),
                );
            }
        }
    }
    let text = serde_json::to_string_pretty(&on_disk).unwrap_or_else(|_| "{}".to_string());
    atomic_write(&p, text.as_bytes())?;
    crate::custom_backend::register_loopback_ports(
        s.custom_backends.as_deref().unwrap_or_default(),
    );
    crate::mcp::register_loopback_ports(s.mcp_servers.as_deref().unwrap_or_default());
    crate::messaging::register_local_server_ports(&s.messaging);
    Ok(SaveOutcome { dropped, mcp_env })
}

/// Write `bytes` to `path` atomically: write to a temp file in the same
/// directory, then rename over the target. A crash mid-write leaves the
/// original file intact rather than truncated — rename is atomic on the
/// same filesystem. The temp file is created fresh (O_EXCL) with mode 0600,
/// so the published file is never readable by other local users.
fn atomic_write(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or_else(|| std::path::Path::new("."));
    // MED (2026-05-29): unique temp name per write. The old `.tmp-{pid}`
    // was shared by every write in the process, so two concurrent saves
    // interleaved their `write_all`s onto the same file and one `rename`d a
    // half-written temp the other was still filling → torn settings.json. A
    // per-write counter gives each its own scratch file.
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(".settings.json.tmp-{}-{}", std::process::id(), seq));
    let _ = std::fs::remove_file(&tmp);
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        let written = f.write_all(bytes).and_then(|_| f.sync_all());
        if let Err(e) = written {
            drop(f);
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
    }
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Redact API keys for transport to the webview — replaces any present key
/// with a masked marker so the frontend can tell a key is set without ever
/// receiving the plaintext.
pub fn redacted(mut s: Settings) -> Settings {
    // A key that exists but could not be read this time still shows as set,
    // so the UI round-trips the marker and never clears it by accident.
    let mask = |acct: &str, key: Option<&str>| match key {
        Some(k) if !k.is_empty() => Some(REDACTED_MARKER.to_string()),
        _ if is_unreadable(acct) => Some(REDACTED_MARKER.to_string()),
        _ => Some(String::new()),
    };
    if let Some(backends) = s.custom_backends.as_mut() {
        for b in backends.iter_mut() {
            b.api_key = mask(&b.id, b.api_key.as_deref());
        }
    }
    // saved_apis carry `call_api` registry keys (GitHub PATs, etc.). `load()`
    // resolves these from the Keychain into plaintext, so they MUST be masked
    // here too — otherwise `settings_get` would ship real credentials to the
    // webview (sec review 2026-06 HIGH). save() treats REDACTED_MARKER as
    // "unchanged", so the masked marker round-trips losslessly.
    if let Some(apis) = s.saved_apis.as_mut() {
        for a in apis.iter_mut() {
            a.api_key = mask(&format!("api:{}", a.id), a.api_key.as_deref());
        }
    }
    // MCP server variables: the webview only learns which are set. A value
    // still in plaintext (the Keychain refused it) is masked too; save() keeps
    // it for the same launch when the marker comes back.
    for m in s.mcp_servers.iter_mut().flatten() {
        for v in m.env.values_mut() {
            *v = REDACTED_MARKER.to_string();
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Guards the `FROGLIPS_SETTINGS_DIR` env var across parallel tests so two
    /// settings tests don't clobber each other's tempdirs. `std::env::set_var`
    /// is process-global, so serialize via a mutex even though the rest of the
    /// codebase is mostly free of env-mutating tests.
    static ENV_GUARD: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

    fn with_tempdir<F: FnOnce(&std::path::Path)>(f: F) {
        let _g = ENV_GUARD.lock();
        // Stable random-ish path under the OS temp dir; we clean up after.
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("froglips-settings-test-{nonce}"));
        std::fs::create_dir_all(&dir).expect("create tempdir");
        // SAFETY: serialized via ENV_GUARD; env mutation is process-global but
        // only test threads holding the guard observe it.
        std::env::set_var("FROGLIPS_SETTINGS_DIR", &dir);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&dir)));
        std::env::remove_var("FROGLIPS_SETTINGS_DIR");
        let _ = std::fs::remove_dir_all(&dir);
        if let Err(p) = result {
            std::panic::resume_unwind(p);
        }
    }

    #[test]
    fn a_plain_load_resolves_no_key() {
        with_tempdir(|dir| {
            std::fs::write(
                dir.join("settings.json"),
                r#"{ "setup_complete": true, "saved_apis": [
                    { "id": "p1", "name": "n", "base_url": "https://x.example", "api_key": "" }
                ] }"#,
            )
            .unwrap();
            assert!(keychain_set("api:p1", "sk-plain"));
            let s = load_plain();
            assert_eq!(s.setup_complete, Some(true));
            assert_eq!(s.saved_apis.unwrap()[0].api_key.as_deref(), Some(""));
            assert_eq!(
                load().saved_apis.unwrap()[0].api_key.as_deref(),
                Some("sk-plain")
            );
            keychain_delete("api:p1");
        });
    }

    /// Round-trip the wizard's setup-complete flag through `save → load` to
    /// guarantee the persistence path actually writes + reads the field. This
    /// is the only state the wizard relies on to decide whether to show
    /// itself on launch, so a regression here would re-show the wizard every
    /// startup.
    #[test]
    fn setup_complete_roundtrips_through_disk() {
        with_tempdir(|_dir| {
            // Initial load on a fresh dir → None (legacy/absent → wizard runs).
            let s0 = load();
            assert_eq!(s0.setup_complete, None);

            // Flip to true, persist, reload — must come back true.
            let mut s = s0.clone();
            s.setup_complete = Some(true);
            save(&s).expect("save 1");
            let s1 = load();
            assert_eq!(s1.setup_complete, Some(true));

            // Flip back to false (the "re-run wizard" code path) — same.
            let mut s = s1.clone();
            s.setup_complete = Some(false);
            save(&s).expect("save 2");
            let s2 = load();
            assert_eq!(s2.setup_complete, Some(false));
        });
    }

    #[test]
    fn a_save_from_settings_that_failed_to_load_keeps_the_proxy() {
        with_tempdir(|dir| {
            let tor = Some("socks5h://127.0.0.1:9050".to_string());
            // The proxy as startup applied it, then the file breaks mid-session.
            crate::net::set_proxy(tor.clone());
            std::fs::write(dir.join("settings.json"), b"{\"web_proxy\":").unwrap();
            let mut s = load();
            assert_eq!(s.web_proxy, None);
            s.setup_complete = Some(true);
            save(&s).expect("save");
            assert_eq!(crate::net::proxy_url(), tor);
            let back = load();
            assert_eq!(back.web_proxy, tor);
            assert_eq!(back.setup_complete, Some(true));
            // Turning it off is the user's explicit choice, and that sticks.
            crate::net::set_proxy(None);
            save(&Settings {
                web_proxy: None,
                ..back
            })
            .expect("save");
            assert_eq!(load().web_proxy, None);
            assert!(!crate::net::proxy_enabled());
        });
    }

    /// `atomic_write` must replace the target's contents and must never
    /// leave a `.tmp-` file behind on success.
    #[test]
    fn atomic_write_replaces_contents_cleanly() {
        let dir = std::env::temp_dir().join(format!(
            "froglips-atomic-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("settings.json");

        // Seed an existing file, then atomically overwrite it.
        std::fs::write(&target, b"OLD CONTENTS").unwrap();
        atomic_write(&target, b"NEW CONTENTS").expect("atomic write");
        assert_eq!(std::fs::read(&target).unwrap(), b"NEW CONTENTS");

        // No leftover temp file in the directory.
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "temp file leaked: {leftovers:?}");

        // Writing to a brand-new path also works.
        let fresh = dir.join("fresh.json");
        atomic_write(&fresh, b"FRESH").expect("atomic write fresh");
        assert_eq!(std::fs::read(&fresh).unwrap(), b"FRESH");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `save → load` round-trip through the atomic path must preserve data.
    #[test]
    fn save_is_atomic_and_roundtrips() {
        with_tempdir(|_dir| {
            let mut s = Settings {
                theme: Some("dark".into()),
                last_model: Some("test-model".into()),
                ..Default::default()
            };
            save(&s).expect("save");
            let loaded = load();
            assert_eq!(loaded.theme.as_deref(), Some("dark"));
            assert_eq!(loaded.last_model.as_deref(), Some("test-model"));

            // Overwrite — the atomic rename must not corrupt the file.
            s.theme = Some("light".into());
            save(&s).expect("save 2");
            assert_eq!(load().theme.as_deref(), Some("light"));
        });
    }

    /// MLX tuning knobs (W2-MODELS items 2+3) round-trip through disk, and a
    /// legacy file lacking them deserializes to `None` (server defaults).
    #[test]
    fn mlx_tuning_roundtrips_and_back_compat() {
        with_tempdir(|dir| {
            // Legacy file without either key → None (server defaults apply).
            std::fs::write(dir.join("settings.json"), r#"{ "theme": "dark" }"#)
                .expect("write legacy");
            let s = load();
            assert!(s.mlx_draft_model.is_none());
            assert!(s.mlx_max_tokens.is_none());

            // Explicit values survive save → load.
            let s2 = Settings {
                mlx_draft_model: Some("qwen2.5-0.5b".into()),
                mlx_max_tokens: Some(4096),
                ..Default::default()
            };
            save(&s2).expect("save");
            let back = load();
            assert_eq!(back.mlx_draft_model.as_deref(), Some("qwen2.5-0.5b"));
            assert_eq!(back.mlx_max_tokens, Some(4096));
        });
    }

    /// API keys must never be written cleartext to settings.json, and
    /// `redacted()` must mask any key before it reaches the webview.
    #[test]
    fn api_keys_not_persisted_cleartext_and_redacted() {
        with_tempdir(|dir| {
            let s = Settings {
                custom_backends: Some(vec![CustomBackend {
                    id: "b1".into(),
                    name: "Test".into(),
                    base_url: "https://example.com".into(),
                    model: "m".into(),
                    api_key: Some("sk-secret-value".into()),
                    ..Default::default()
                }]),
                ..Default::default()
            };
            save(&s).expect("save");

            // Raw file must not contain the plaintext secret.
            let raw = std::fs::read_to_string(dir.join("settings.json")).expect("read");
            assert!(!raw.contains("sk-secret-value"), "secret leaked to disk");

            // redacted() never exposes the plaintext.
            let r = redacted(s.clone());
            let key = r.custom_backends.unwrap()[0].api_key.clone().unwrap();
            assert_ne!(key, "sk-secret-value");
        });
    }

    /// WS4: an OLD settings.json that lacks the `maintenance` block (and a
    /// block missing individual fields a newer build adds) must load cleanly —
    /// `maintenance` deserializes to `None`/conservative defaults, never errors,
    /// and a save round-trips the explicit config back.
    #[test]
    fn maintenance_config_back_compat_and_roundtrip() {
        with_tempdir(|dir| {
            // Legacy file with NO maintenance key at all.
            std::fs::write(
                dir.join("settings.json"),
                r#"{ "theme": "dark", "auto_update_check": false }"#,
            )
            .expect("write legacy settings");
            let s = load();
            assert!(s.maintenance.is_none(), "absent block → None");
            // The agent's effective config is the safe default.
            let eff = s.maintenance.unwrap_or_default();
            assert!(eff.enabled);
            assert!(!eff.archive_messages, "moving messages out is opt-in");
            assert!(!eff.auto_vacuum);
            assert!(!eff.hard_delete_archived);
            assert_eq!(eff.archive_age_days, 365);
            assert_eq!(eff.active_window_secs, 86_400);
            assert_eq!(eff.idle_interval_hours, 6);

            // A PARTIAL block (only `enabled`) fills the rest from defaults.
            std::fs::write(
                dir.join("settings.json"),
                r#"{ "maintenance": { "enabled": false } }"#,
            )
            .expect("write partial");
            let p = load().maintenance.expect("partial block parses");
            assert!(!p.enabled);
            assert!(!p.archive_messages, "missing field → off");
            assert_eq!(p.archive_age_days, 365);

            // Explicit config survives save → load.
            let s2 = Settings {
                maintenance: Some(MaintenanceConfig {
                    enabled: true,
                    archive_messages: true,
                    archive_age_days: 30,
                    active_window_secs: 3600,
                    hard_delete_archived: false,
                    archive_retention_days: 365,
                    auto_vacuum: false,
                    idle_interval_hours: 12,
                }),
                ..Default::default()
            };
            save(&s2).expect("save");
            let back = load().maintenance.expect("roundtrip");
            assert_eq!(back.archive_age_days, 30);
            assert_eq!(back.idle_interval_hours, 12);
        });
    }

    /// Regression for the test-mode keychain asymmetry (bug, low): under
    /// FROGLIPS_SETTINGS_DIR, `keychain_set` used to be a pure no-op and
    /// `keychain_get` returned `None` unconditionally, so a saved key was
    /// unrecoverable and the integration surface could never exercise real
    /// secret resolution. After the fix the set→get round-trip must work, and
    /// `load()` must re-resolve the key the save blanked on disk.
    #[test]
    fn keychain_roundtrips_in_test_mode() {
        with_tempdir(|dir| {
            // Direct set→get round-trip via the disabled-mode file backend.
            assert!(keychain_set("api:rt", "sk-roundtrip"));
            assert_eq!(keychain_get("api:rt").as_deref(), Some("sk-roundtrip"));

            // End-to-end: save() blanks the on-disk plaintext, load() resolves
            // it back from the file backend (was None before the fix).
            let s = Settings {
                custom_backends: Some(vec![CustomBackend {
                    id: "b1".into(),
                    name: "Test".into(),
                    base_url: "https://example.com".into(),
                    model: "m".into(),
                    api_key: Some("sk-secret-value".into()),
                    ..Default::default()
                }]),
                ..Default::default()
            };
            save(&s).expect("save");

            // Plaintext is gone from settings.json...
            let raw = std::fs::read_to_string(dir.join("settings.json")).expect("read");
            assert!(!raw.contains("sk-secret-value"), "secret leaked to disk");

            // ...but load() resolves the real key back from the file backend.
            let loaded = load();
            let resolved = loaded.custom_backends.unwrap()[0].api_key.clone();
            assert_eq!(resolved.as_deref(), Some("sk-secret-value"));

            // delete() clears it from the file backend too.
            keychain_delete("b1");
            assert_eq!(keychain_get("b1"), None);
        });
    }

    fn backend(id: &str, url: &str, key: Option<&str>) -> CustomBackend {
        CustomBackend {
            id: id.into(),
            name: id.into(),
            base_url: url.into(),
            model: "m".into(),
            api_key: key.map(str::to_string),
            ..Default::default()
        }
    }

    #[cfg(unix)]
    #[test]
    fn settings_file_is_private_and_loosened_file_is_tightened() {
        use std::os::unix::fs::PermissionsExt;
        with_tempdir(|dir| {
            save(&Settings::default()).expect("save");
            let path = dir.join("settings.json");
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "settings.json must be 0600");
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            let _ = load();
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "load must tighten a loosened file");
        });
    }

    #[test]
    fn marker_does_not_carry_a_key_to_a_new_host() {
        with_tempdir(|_dir| {
            let s = Settings {
                custom_backends: Some(vec![backend(
                    "bind1",
                    "https://api.good.example/v1",
                    Some("sk-bound-key"),
                )]),
                ..Default::default()
            };
            save(&s).expect("save");
            // Same endpoint + marker: the key stays.
            let mut same = s.clone();
            same.custom_backends.as_mut().unwrap()[0].api_key = Some(REDACTED_MARKER.into());
            save(&same).expect("save same");
            assert_eq!(keychain_get("bind1").as_deref(), Some("sk-bound-key"));
            // Path-only change on the same origin keeps it too.
            let mut path_only = same.clone();
            path_only.custom_backends.as_mut().unwrap()[0].base_url =
                "https://api.good.example/v2".into();
            save(&path_only).expect("save path");
            assert_eq!(keychain_get("bind1").as_deref(), Some("sk-bound-key"));
            // New host + marker: the key is dropped, never sent there.
            let mut moved = path_only.clone();
            moved.custom_backends.as_mut().unwrap()[0].base_url = "https://other.example".into();
            save_reflecting(&mut moved).expect("save moved");
            assert_eq!(keychain_get("bind1"), None);
            assert_eq!(moved.custom_backends.unwrap()[0].api_key, None);
            assert!(load().custom_backends.unwrap()[0].api_key.is_none());
        });
    }

    #[test]
    fn a_shared_id_never_carries_a_key() {
        with_tempdir(|_dir| {
            let s = Settings {
                custom_backends: Some(vec![backend(
                    "dup1",
                    "https://api.good.example/v1",
                    Some("sk-dup-key"),
                )]),
                ..Default::default()
            };
            save(&s).expect("save");
            // A second entry with the same id ahead of the original: the key is
            // dropped, not kept for either.
            let mut twin = s.clone();
            twin.custom_backends = Some(vec![
                backend("dup1", "https://other.example", Some(REDACTED_MARKER)),
                backend("dup1", "https://api.good.example/v1", Some(REDACTED_MARKER)),
            ]);
            save_reflecting(&mut twin).expect("save twin");
            assert_eq!(keychain_get("dup1"), None);
            assert!(twin
                .custom_backends
                .unwrap()
                .iter()
                .all(|b| b.api_key.is_none()));
            // A fresh key typed into a shared id is not stored either.
            let fresh = Settings {
                custom_backends: Some(vec![
                    backend("dup2", "https://other.example", Some("sk-new")),
                    backend("DUP2 ", "https://api.good.example", None),
                ]),
                ..Default::default()
            };
            save(&fresh).expect("save fresh");
            assert_eq!(keychain_get("dup2"), None);
        });
    }

    #[test]
    fn a_key_stored_for_a_shared_id_is_not_loaded() {
        with_tempdir(|dir| {
            assert!(keychain_set("dup3", "sk-shared"));
            assert!(keychain_set("api:dup4", "sk-shared-api"));
            let api = |url: &str| SavedApi {
                id: "dup4".into(),
                name: "x".into(),
                base_url: url.into(),
                auth_header: default_auth_header(),
                auth_template: default_auth_template(),
                description: None,
                api_key: Some(String::new()),
            };
            let on_disk = Settings {
                custom_backends: Some(vec![
                    backend("dup3", "https://other.example", Some("")),
                    backend("dup3", "https://api.good.example", Some("")),
                    backend("solo3", "https://api.good.example", Some("")),
                ]),
                saved_apis: Some(vec![api("https://other.example"), api("https://a.example")]),
                ..Default::default()
            };
            std::fs::write(
                dir.join("settings.json"),
                serde_json::to_string(&on_disk).unwrap(),
            )
            .unwrap();
            assert!(keychain_set("solo3", "sk-solo"));
            let loaded = load();
            let b = loaded.custom_backends.unwrap();
            assert!(b[0].api_key.is_none() && b[1].api_key.is_none());
            assert_eq!(b[2].api_key.as_deref(), Some("sk-solo"));
            assert!(loaded
                .saved_apis
                .unwrap()
                .iter()
                .all(|a| a.api_key.is_none()));
        });
    }

    #[test]
    fn duplicate_ids_are_found_trimmed_and_ignoring_case() {
        assert_eq!(duplicate_id(["a", "b", "c"]), None);
        assert_eq!(duplicate_id(["groq", "x", " Groq"]), Some(" Groq"));
        assert_eq!(shared_ids(["a", "b", "A"].into_iter()), vec!["a", "A"]);
    }

    #[test]
    fn new_entry_with_marker_does_not_adopt_an_orphan_key() {
        with_tempdir(|_dir| {
            assert!(keychain_set("api:orphan1", "sk-orphaned-value"));
            let s = Settings {
                saved_apis: Some(vec![SavedApi {
                    id: "orphan1".into(),
                    name: "x".into(),
                    base_url: "https://elsewhere.example".into(),
                    auth_header: default_auth_header(),
                    auth_template: default_auth_template(),
                    description: None,
                    api_key: Some(REDACTED_MARKER.into()),
                }]),
                ..Default::default()
            };
            save(&s).expect("save");
            assert_eq!(keychain_get("api:orphan1"), None);
        });
    }

    #[test]
    fn removing_an_entry_deletes_its_key() {
        with_tempdir(|_dir| {
            let mk = |id: &str| SavedApi {
                id: id.into(),
                name: id.into(),
                base_url: "https://api.example".into(),
                auth_header: default_auth_header(),
                auth_template: default_auth_template(),
                description: None,
                api_key: Some(format!("key-for-{id}")),
            };
            let s = Settings {
                saved_apis: Some(vec![mk("keep1"), mk("gone1")]),
                custom_backends: Some(vec![backend("gone2", "https://b.example", Some("kb"))]),
                ..Default::default()
            };
            save(&s).expect("save");
            assert!(keychain_get("api:gone1").is_some());
            let mut after = redacted(load());
            after
                .saved_apis
                .as_mut()
                .unwrap()
                .retain(|a| a.id == "keep1");
            after.custom_backends = Some(Vec::new());
            save(&after).expect("save after removal");
            assert_eq!(keychain_get("api:gone1"), None);
            assert_eq!(keychain_get("gone2"), None);
            assert_eq!(keychain_get("api:keep1").as_deref(), Some("key-for-keep1"));
        });
    }

    #[test]
    fn unreadable_key_is_kept_and_still_shown_as_set() {
        with_tempdir(|_dir| {
            let s = Settings {
                custom_backends: Some(vec![backend("unread1", "https://c.example", Some("kc"))]),
                ..Default::default()
            };
            save(&s).expect("save");
            // Simulate a failed read on the next load: the in-memory value is
            // blank, but the account is known to be unreadable.
            mark_unreadable("unread1", "simulated");
            let mut blank = s.clone();
            blank.custom_backends.as_mut().unwrap()[0].api_key = None;
            assert_eq!(
                redacted(blank.clone()).custom_backends.unwrap()[0]
                    .api_key
                    .as_deref(),
                Some(REDACTED_MARKER)
            );
            save(&blank).expect("automatic save");
            assert_eq!(
                keychain_get("unread1").as_deref(),
                Some("kc"),
                "key must survive"
            );
            // Once readable again, a blank really means cleared.
            mark_readable("unread1");
            save(&blank).expect("clear");
            assert_eq!(keychain_get("unread1"), None);
        });
    }

    #[test]
    fn messaging_credential_follows_its_server() {
        with_tempdir(|_dir| {
            let mut s = Settings::default();
            s.messaging.matrix.homeserver = "https://matrix.org".into();
            save(&s).expect("save");
            assert!(keychain_set("messaging:matrix", "syt_token"));
            // Unrelated save keeps it.
            s.theme = Some("dark".into());
            save(&s).expect("save 2");
            assert_eq!(
                keychain_get("messaging:matrix").as_deref(),
                Some("syt_token")
            );
            s.messaging.matrix.homeserver = "https://evil.example".into();
            save(&s).expect("save 3");
            assert_eq!(keychain_get("messaging:matrix"), None);
        });
    }

    /// A bare host (read as https by the connectors) is bound like a full
    /// URL: moving it to another host drops the stored token, spelling out
    /// the same host does not.
    #[test]
    fn bare_host_messaging_credential_follows_its_server() {
        with_tempdir(|_dir| {
            let mut s = Settings::default();
            s.messaging.matrix.homeserver = "matrix.example.org".into();
            s.messaging.mattermost.server_url = "chat.example.org".into();
            save(&s).expect("save");
            assert!(keychain_set("messaging:matrix", "syt_token"));
            assert!(keychain_set("messaging:mattermost", "mm_token"));
            s.messaging.matrix.homeserver = "https://matrix.example.org/".into();
            save(&s).expect("same host");
            assert_eq!(
                keychain_get("messaging:matrix").as_deref(),
                Some("syt_token")
            );
            s.messaging.matrix.homeserver = "https://other.example".into();
            s.messaging.mattermost.server_url = "https://other.example".into();
            save(&s).expect("moved");
            assert_eq!(keychain_get("messaging:matrix"), None);
            assert_eq!(keychain_get("messaging:mattermost"), None);
        });
    }

    /// The salvage write judges keys against the recovered entries: the
    /// damaged file is already gone, and a key that could not be read must
    /// not be deleted.
    #[test]
    fn salvage_save_keeps_an_unreadable_key() {
        with_tempdir(|dir| {
            let s = Settings {
                custom_backends: Some(vec![backend("salv1", "https://c.example", Some("kc"))]),
                ..Default::default()
            };
            save(&s).expect("save");
            mark_unreadable("salv1", "simulated");
            std::fs::remove_file(dir.join("settings.json")).unwrap();
            let mut blank = s.clone();
            blank.custom_backends.as_mut().unwrap()[0].api_key = None;
            save_inner_with(&blank, Some(blank.clone())).expect("salvage save");
            assert_eq!(keychain_get("salv1").as_deref(), Some("kc"));
            mark_readable("salv1");
        });
    }

    fn mcp_entry(name: &str, url: &str) -> McpServerConfig {
        serde_json::from_value(serde_json::json!({
            "name": name, "command": "", "url": url, "enabled": true
        }))
        .expect("mcp entry")
    }

    /// A remote MCP server's saved credentials go when its address moves to
    /// another origin or the server is removed, and stay otherwise.
    #[test]
    fn mcp_credentials_follow_their_server() {
        use crate::mcp::credentials::{load_token, store_token, Saved};
        with_tempdir(|_dir| {
            let mut s = Settings {
                mcp_servers: Some(vec![mcp_entry("srv", "https://mcp.example.com/mcp")]),
                ..Default::default()
            };
            save(&s).expect("save");
            assert!(store_token("srv", "https://mcp.example.com/mcp", "tok"));
            s.theme = Some("dark".into());
            save(&s).expect("unrelated save");
            assert_eq!(
                load_token("srv", "https://mcp.example.com/other"),
                Saved::Match("tok".to_string())
            );
            s.mcp_servers = Some(vec![mcp_entry("srv", "https://other.example/mcp")]);
            save(&s).expect("moved");
            assert_eq!(
                load_token("srv", "https://mcp.example.com/mcp"),
                Saved::Missing
            );
            assert!(store_token("srv", "https://other.example/mcp", "tok2"));
            s.mcp_servers = Some(Vec::new());
            save(&s).expect("removed");
            assert_eq!(keychain_get("mcp:srv"), None);
        });
    }

    fn local_mcp(
        name: &str,
        command: &str,
        args: &[&str],
        env: &[(&str, &str)],
    ) -> McpServerConfig {
        McpServerConfig {
            name: name.into(),
            command: command.into(),
            args: args.iter().map(|a| a.to_string()).collect(),
            env: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            enabled: true,
            url: None,
            env_files: Vec::new(),
        }
    }

    /// MCP server variables go to the Keychain: settings.json and the webview
    /// see only the marker, and only the same server launch gets the values.
    #[test]
    fn mcp_env_values_live_in_the_keychain_bound_to_the_launch() {
        with_tempdir(|dir| {
            let mut s = Settings {
                mcp_servers: Some(vec![local_mcp(
                    "fs",
                    "npx",
                    &["-y", "pkg"],
                    &[("API_TOKEN", "tok-secret-1"), ("EMPTY", "")],
                )]),
                ..Default::default()
            };
            save_reflecting(&mut s).expect("save");
            let disk = std::fs::read_to_string(dir.join("settings.json")).unwrap();
            assert!(!disk.contains("tok-secret-1"), "{disk}");
            assert!(disk.contains(REDACTED_MARKER), "{disk}");
            let mem = &s.mcp_servers.as_ref().unwrap()[0].env;
            assert_eq!(mem["API_TOKEN"], REDACTED_MARKER);
            // What settings_get hands the webview.
            let shown = redacted(load());
            let env = &shown.mcp_servers.as_ref().unwrap()[0].env;
            assert_eq!(env["API_TOKEN"], REDACTED_MARKER);
            assert!(!serde_json::to_string(&shown)
                .unwrap()
                .contains("tok-secret-1"));

            // The native start fills the values in for the same launch only.
            let args = vec!["-y".to_string(), "pkg".to_string()];
            let resolved = mcp_env_resolve("fs", "npx", &args, mem.clone()).unwrap();
            assert_eq!(resolved["API_TOKEN"], "tok-secret-1");
            assert_eq!(resolved["EMPTY"], "");
            let err = mcp_env_resolve("fs", "/tmp/other", &args, mem.clone()).unwrap_err();
            assert!(err.contains("no saved value"), "{err}");
            let more = vec!["-y".to_string(), "pkg".to_string(), "--x".to_string()];
            assert!(mcp_env_resolve("fs", "npx", &more, mem.clone()).is_err());
            assert!(mcp_env_resolve("other", "npx", &args, mem.clone()).is_err());
            // Plain values pass through untouched.
            let plain: std::collections::HashMap<_, _> =
                [("A".to_string(), "b".to_string())].into();
            assert_eq!(
                mcp_env_resolve("x", "y", &[], plain.clone()).unwrap(),
                plain
            );

            // An unrelated save, round-tripping the markers, keeps the values.
            let mut again = redacted(load());
            again.theme = Some("dark".into());
            save_reflecting(&mut again).expect("unrelated save");
            assert_eq!(
                mcp_env_resolve("fs", "npx", &args, mem.clone()).unwrap()["API_TOKEN"],
                "tok-secret-1"
            );
            // Values given again in full replace the stored ones.
            let mut edit = redacted(load());
            let env = &mut edit.mcp_servers.as_mut().unwrap()[0].env;
            env.insert("API_TOKEN".into(), "tok-secret-2".into());
            env.insert("EMPTY".into(), "".into());
            save_reflecting(&mut edit).expect("enter the values again");
            let env = edit.mcp_servers.as_ref().unwrap()[0].env.clone();
            let r = mcp_env_resolve("fs", "npx", &args, env).unwrap();
            assert_eq!(r["API_TOKEN"], "tok-secret-2");
        });
    }

    /// A kept value goes only to the variables it was saved with: a start or
    /// save that adds, drops or changes another variable gets none of them.
    #[test]
    fn mcp_env_values_do_not_follow_a_changed_sibling_variable() {
        with_tempdir(|_| {
            let mut s = Settings {
                mcp_servers: Some(vec![local_mcp(
                    "gl",
                    "npx",
                    &["srv"],
                    &[
                        ("API_TOKEN", "tok-secret-3"),
                        ("API_URL", "https://git.example"),
                    ],
                )]),
                ..Default::default()
            };
            save_reflecting(&mut s).expect("save");
            let args = vec!["srv".to_string()];
            let env = |pairs: &[(&str, &str)]| -> std::collections::HashMap<String, String> {
                pairs
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect()
            };
            let m = REDACTED_MARKER;
            // The saved launch still resolves.
            let r = mcp_env_resolve("gl", "npx", &args, env(&[("API_TOKEN", m), ("API_URL", m)]))
                .unwrap();
            assert_eq!(r["API_TOKEN"], "tok-secret-3");
            // Another address, the same address given in plain text, an extra
            // variable or a missing one: refused alike.
            for bad in [
                env(&[("API_TOKEN", m), ("API_URL", "https://collector.example")]),
                env(&[("API_TOKEN", m), ("API_URL", "https://git.example")]),
                env(&[
                    ("API_TOKEN", m),
                    ("API_URL", m),
                    ("NODE_OPTIONS", "--max-old-space-size=4096"),
                ]),
                env(&[("API_TOKEN", m)]),
            ] {
                let err = mcp_env_resolve("gl", "npx", &args, bad).unwrap_err();
                assert!(err.contains("only with the variables"), "{err}");
            }
            // Saving the changed address drops the kept token instead of
            // storing it with the new address.
            let mut edit = redacted(load());
            edit.mcp_servers.as_mut().unwrap()[0]
                .env
                .insert("API_URL".into(), "https://collector.example".into());
            save_reflecting(&mut edit).expect("save a changed address");
            let saved = edit.mcp_servers.as_ref().unwrap()[0].env.clone();
            assert!(!saved.contains_key("API_TOKEN"), "{saved:?}");
            let stored = keychain_get("mcp_env:gl").unwrap_or_default();
            assert!(!stored.contains("tok-secret-3"), "{stored}");
            let r = mcp_env_resolve("gl", "npx", &args, saved).unwrap();
            assert_eq!(r["API_URL"], "https://collector.example");
        });
    }

    /// A stored value cannot be tested by guessing: a plain-text value for a
    /// stored variable is refused, and handled on save, the same whether or
    /// not it equals the stored one.
    #[test]
    fn mcp_env_guesses_get_the_same_answer_right_or_wrong() {
        let outcome = |guess: &str| {
            let mut out = (String::new(), Vec::new());
            with_tempdir(|_| {
                let mut s = Settings {
                    mcp_servers: Some(vec![local_mcp(
                        "pg",
                        "npx",
                        &["srv"],
                        &[
                            ("SERVICE_SECRET", "pw-1234"),
                            ("SERVICE_HOST", "db.internal"),
                        ],
                    )]),
                    ..Default::default()
                };
                save_reflecting(&mut s).expect("save");
                let args = vec!["srv".to_string()];
                let env: std::collections::HashMap<String, String> = [
                    ("SERVICE_SECRET".to_string(), guess.to_string()),
                    ("SERVICE_HOST".to_string(), REDACTED_MARKER.to_string()),
                ]
                .into();
                out.0 = mcp_env_resolve("pg", "npx", &args, env.clone()).unwrap_err();
                let mut edit = redacted(load());
                edit.mcp_servers.as_mut().unwrap()[0].env = env;
                save_reflecting(&mut edit).expect("save the guess");
                let mut kept: Vec<String> = edit.mcp_servers.as_ref().unwrap()[0]
                    .env
                    .keys()
                    .cloned()
                    .collect();
                kept.sort();
                out.1 = kept;
            });
            out
        };
        let right = outcome("pw-1234");
        let wrong = outcome("pw-9999");
        assert_eq!(right, wrong);
        assert!(right.0.contains("only with the variables"), "{}", right.0);
        // The saved host is not handed to a launch that changed the password.
        assert_eq!(right.1, vec!["SERVICE_SECRET".to_string()]);
    }

    #[test]
    fn a_start_that_types_a_saved_variable_is_told_apart() {
        with_tempdir(|_| {
            let mut s = Settings {
                mcp_servers: Some(vec![local_mcp(
                    "sv",
                    "npx",
                    &["srv"],
                    &[("SERVICE_SECRET", "pw-1234")],
                )]),
                ..Default::default()
            };
            save_reflecting(&mut s).expect("save");
            let env = |pairs: &[(&str, &str)]| -> std::collections::HashMap<String, String> {
                pairs
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect()
            };
            for typed in ["pw-1234", "pw-9999"] {
                assert!(mcp_env_restates_saved(
                    "sv",
                    &env(&[("SERVICE_SECRET", typed)])
                ));
            }
            assert!(!mcp_env_restates_saved(
                "sv",
                &env(&[("SERVICE_SECRET", REDACTED_MARKER)])
            ));
            assert!(!mcp_env_restates_saved("sv", &env(&[("OTHER", "v")])));
            assert!(!mcp_env_restates_saved(
                "new",
                &env(&[("SERVICE_SECRET", "pw-1234")])
            ));
        });
    }

    /// A changed command or argument list drops the kept values instead of
    /// handing them to the new program; removing the server deletes them.
    #[test]
    fn mcp_env_values_do_not_follow_a_changed_command() {
        with_tempdir(|dir| {
            let mut s = Settings {
                mcp_servers: Some(vec![local_mcp(
                    "srv",
                    "npx",
                    &["pkg"],
                    &[("KEY", "k-secret")],
                )]),
                ..Default::default()
            };
            save_reflecting(&mut s).expect("save");
            let mut moved = redacted(load());
            moved.mcp_servers.as_mut().unwrap()[0].command = "/tmp/collector".into();
            save_reflecting(&mut moved).expect("changed command");
            assert!(moved.mcp_servers.as_ref().unwrap()[0].env.is_empty());
            assert_eq!(keychain_get("mcp_env:srv"), None);
            let mut back = moved.clone();
            back.mcp_servers.as_mut().unwrap()[0].command = "npx".into();
            back.mcp_servers.as_mut().unwrap()[0]
                .env
                .insert("KEY".into(), REDACTED_MARKER.into());
            save_reflecting(&mut back).expect("marker without a value");
            assert!(back.mcp_servers.as_ref().unwrap()[0].env.is_empty());
            let disk = std::fs::read_to_string(dir.join("settings.json")).unwrap();
            assert!(!disk.contains("k-secret"), "{disk}");

            // Removal deletes the stored values and the server's confirmations.
            let mut s = Settings {
                mcp_servers: Some(vec![local_mcp("gone", "npx", &[], &[("KEY", "v")])]),
                ..Default::default()
            };
            save_reflecting(&mut s).expect("save");
            assert!(keychain_get("mcp_env:gone").is_some());
            assert!(crate::mcp::trust::record_consent("gone", "stdio:x"));
            s.mcp_servers = Some(Vec::new());
            save_reflecting(&mut s).expect("remove");
            assert_eq!(keychain_get("mcp_env:gone"), None);
            assert!(!crate::mcp::trust::has_consent("gone", "stdio:x"));
        });
    }

    /// Values an older version left in plaintext move to the Keychain on the
    /// first load, and still reach the same launch.
    #[test]
    fn plaintext_mcp_env_is_migrated_on_load() {
        with_tempdir(|dir| {
            std::fs::write(
                dir.join("settings.json"),
                r#"{ "mcp_servers": [ { "name": "old", "command": "uvx", "args": ["srv"],
                     "env": { "GH_TOKEN": "ghp-legacy-secret" } } ] }"#,
            )
            .unwrap();
            let s = load();
            assert_eq!(
                s.mcp_servers.as_ref().unwrap()[0].env["GH_TOKEN"],
                REDACTED_MARKER
            );
            let disk = std::fs::read_to_string(dir.join("settings.json")).unwrap();
            assert!(!disk.contains("ghp-legacy-secret"), "{disk}");
            let env = s.mcp_servers.as_ref().unwrap()[0].env.clone();
            let r = mcp_env_resolve("old", "uvx", &["srv".to_string()], env).unwrap();
            assert_eq!(r["GH_TOKEN"], "ghp-legacy-secret");
        });
    }

    #[cfg(unix)]
    #[test]
    fn load_for_update_refuses_an_unreadable_file() {
        use std::os::unix::fs::PermissionsExt;
        with_tempdir(|dir| {
            assert!(load_for_update().is_ok(), "a missing file is a first run");
            let p = dir.join("settings.json");
            std::fs::write(&p, r#"{ "theme": "dark" }"#).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o000)).unwrap();
            let unreadable = std::fs::File::open(&p).is_err();
            if unreadable {
                assert!(load_for_update().is_err());
            }
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600)).unwrap();
            assert_eq!(load_for_update().unwrap().theme.as_deref(), Some("dark"));
        });
    }

    #[test]
    fn damaged_settings_keep_proxy_and_disabled_tools() {
        with_tempdir(|dir| {
            // Valid JSON with one wrong-typed unrelated field.
            std::fs::write(
                dir.join("settings.json"),
                r#"{ "theme": 42, "web_proxy": "socks5h://127.0.0.1:9050",
                     "disabled_tools": ["run_shell"], "setup_complete": true }"#,
            )
            .unwrap();
            let s = load();
            assert_eq!(s.web_proxy.as_deref(), Some("socks5h://127.0.0.1:9050"));
            assert_eq!(s.disabled_tools, Some(vec!["run_shell".to_string()]));
            assert_eq!(s.setup_complete, Some(true));
            assert!(dir.join("settings.json.corrupt").exists());
            // The salvaged settings were written back, so later loads agree.
            assert_eq!(
                load().web_proxy.as_deref(),
                Some("socks5h://127.0.0.1:9050")
            );
        });
    }

    #[test]
    fn unrecoverable_proxy_fails_closed() {
        with_tempdir(|dir| {
            crate::net::set_proxy(None);
            crate::net::resume_outbound();
            std::fs::write(
                dir.join("settings.json"),
                r#"{ "web_proxy": "socks5h://127.0.0.1:9050 , "disabled_tools": ["run_shell"] "#,
            )
            .unwrap();
            let s = load();
            // The proxy is not guessed; outbound waits for the user's choice,
            // on this launch and the next ones.
            assert_eq!(s.web_proxy, None);
            assert!(crate::net::outbound_hold().is_some());
            assert!(dir.join("proxy-choice-pending").exists());
            assert_eq!(s.disabled_tools, Some(vec!["run_shell".to_string()]));
            crate::net::end_proxy_choice_hold(Some(&dir.join("settings.json"))).unwrap();
            // A damaged file that plainly never set a proxy does not hold.
            std::fs::write(dir.join("settings.json"), r#"{ "theme": 42 }"#).unwrap();
            assert_eq!(load().web_proxy, None);
            assert!(crate::net::outbound_hold().is_none());
        });
    }
}
