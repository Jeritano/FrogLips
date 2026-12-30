//! Credential redaction shared by every path that writes text the user may
//! share or that outlives the call: the diagnostics bundle, the rolling log,
//! audit rows and MCP launch lines. Patterns come from `security-manifest.json`
//! (`secretPatterns`), which the TS redactor (`src/lib/secret-redact.ts`) reads too.

use once_cell::sync::Lazy;
use regex::{Captures, Regex};
use serde_json::Value;

/// Replacement text for a masked value.
pub const MASK: &str = "<redacted>";

struct Patterns {
    words: Vec<String>,
    exempt: Vec<String>,
    exempt_words: Vec<String>,
    url: Regex,
    auth_scheme: Regex,
    auth_header: Regex,
    flag_value: Regex,
    name_value: Regex,
    prefix_token: Regex,
    shapes: Vec<Regex>,
    whole_shapes: Vec<Regex>,
    telegram_path: Regex,
}

static PATTERNS: Lazy<Patterns> = Lazy::new(|| {
    let sp = &crate::security_manifest::manifest().secret_patterns;
    let words = sp
        .secret_name_words
        .iter()
        .map(|w| w.to_ascii_lowercase())
        .collect::<Vec<_>>();
    let word_alt = words
        .iter()
        .map(|w| regex::escape(w))
        .collect::<Vec<_>>()
        .join("|");
    let prefix_alt = sp
        .token_prefixes
        .iter()
        .map(|p| regex::escape(p))
        .collect::<Vec<_>>()
        .join("|");
    let body = sp.min_token_body.max(1);
    #[allow(
        clippy::expect_used,
        reason = "fixed patterns, with escaped words from the built-in manifest"
    )]
    let re = |s: &str| Regex::new(s).expect("redaction pattern must compile");
    Patterns {
        words,
        exempt: sp
            .name_exempt_suffixes
            .iter()
            .map(|w| w.to_ascii_lowercase())
            .collect(),
        exempt_words: sp
            .name_exempt_words
            .iter()
            .map(|w| w.to_ascii_lowercase())
            .collect(),
        url: re(r#"(?i)\b[a-z][a-z0-9+.\-]{1,15}://[^\s"'<>`]+"#),
        auth_scheme: re(
            r"(?i)\b(?P<scheme>bearer|basic|digest)(?P<ws>\s+)(?P<val>[A-Za-z0-9._~+/=\-]{8,})",
        ),
        auth_header: re(
            r#"(?i)(?P<name>\b(?:proxy-)?authorization)(?P<sep>[ \t]*:[ \t]*)(?:(?P<scheme>[A-Za-z][A-Za-z\-]{1,19})[ \t]+)?(?P<val>[^\s"',;]+)"#,
        ),
        flag_value: re(&format!(
            r#"(?i)(?P<flag>(?:^|\s)--?[a-z0-9_\-]*(?:{word_alt})[a-z0-9_\-]*)(?P<ws>\s+)(?P<val>"[^"]*"|'[^']*'|[^\s"'\-][^\s"']*)"#
        )),
        name_value: re(&format!(
            r#"(?i)(?P<name>["']?[a-z0-9_.\-]*(?:{word_alt})[a-z0-9_.\-]*["']?)(?P<sep>\s*[:=]\s*)(?P<val>"[^"]*"|'[^']*'|[^\s"',;&)\]}}]+)"#
        )),
        prefix_token: re(&format!(
            r"(?P<pre>^|[^A-Za-z0-9_])(?P<tok>(?:{prefix_alt})[A-Za-z0-9_.+/=\-]{{{body},}})"
        )),
        shapes: sp.token_shapes.iter().map(|s| re(s)).collect(),
        whole_shapes: sp
            .token_shapes
            .iter()
            .map(|s| re(&format!("^(?:{s})$")))
            .collect(),
        telegram_path: re(r"^bot[0-9]{6,12}:[A-Za-z0-9_-]{30,}$"),
    }
});

/// Whether a key, header, flag or query-parameter NAME marks its value as a
/// secret (`api_key`, `X-Api-Key`, `--access-token`, `GITHUB_PAT`). Names are
/// compared word by word, so `tokenizer`, `author` or `keyword` are not secret.
pub fn name_is_secret(name: &str) -> bool {
    let p = &*PATTERNS;
    let trimmed =
        name.trim_matches(|c: char| c == '-' || c == '"' || c == '\'' || c.is_whitespace());
    let l = trimmed.to_ascii_lowercase();
    if l.is_empty() || p.exempt.iter().any(|s| l.ends_with(s.as_str())) {
        return false;
    }
    if l == "pat" || l.ends_with("-pat") || l.ends_with("_pat") {
        return true;
    }
    name_words(trimmed)
        .iter()
        .any(|w| word_is_secret(p, w.as_str()))
}

/// Lower-cased words of a name, split at non-alphanumerics and camelCase.
fn name_words(name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut prev_lower = false;
    for ch in name.chars() {
        if !ch.is_ascii_alphanumeric() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            prev_lower = false;
            continue;
        }
        if ch.is_ascii_uppercase() && prev_lower && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
        cur.push(ch.to_ascii_lowercase());
        prev_lower = ch.is_ascii_lowercase() || ch.is_ascii_digit();
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// One name word is secret when it contains a listed word (`apikey`,
/// `password1`, `passwordconfirm`, `tokenvalue`), unless the word, without
/// trailing digits or a plural `s`, is one of the exempt ordinary words.
fn word_is_secret(p: &Patterns, word: &str) -> bool {
    let base = word.trim_end_matches(|c: char| c.is_ascii_digit());
    let exempt = |w: &str| p.exempt_words.iter().any(|e| e == w);
    if base.is_empty() || exempt(base) || base.strip_suffix('s').is_some_and(exempt) {
        return false;
    }
    p.words.iter().any(|w| base.contains(w.as_str()))
}

/// Whether `val` reads as an ordinary word rather than encoded data: letters
/// only, either all capitals or capitalised word parts (`JavaScript`,
/// `McDonalds`, `iPhone`).
fn is_word_shaped(val: &str) -> bool {
    if !val.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    if val.chars().all(|c| c.is_ascii_uppercase()) {
        return true;
    }
    let b = val.as_bytes();
    b.iter().enumerate().skip(1).all(|(i, c)| {
        !c.is_ascii_uppercase() || b.get(i + 1).is_some_and(|n| n.is_ascii_lowercase())
    })
}

/// Whether the value after an auth scheme is a credential rather than the
/// next word of prose: encoded-looking data (a digit, `=`, `+`, `/`, or mixed
/// case that is not word-shaped), or after `Bearer` also a long or punctuated
/// token.
fn auth_value_is_secret(scheme: &str, val: &str) -> bool {
    let encoded = val
        .chars()
        .any(|ch| ch.is_ascii_digit() || matches!(ch, '=' | '+' | '/'))
        || (val.chars().any(|ch| ch.is_ascii_uppercase()) && !is_word_shaped(val));
    if !scheme.eq_ignore_ascii_case("bearer") {
        return encoded;
    }
    encoded || val.len() >= 16 || val.chars().any(|ch| matches!(ch, '.' | '_' | '-' | '~'))
}

/// Schemes an `Authorization:` header value commonly starts with; after one
/// of these the value is masked whatever it looks like.
const AUTH_SCHEMES: &[&str] = &[
    "bearer",
    "basic",
    "digest",
    "token",
    "bot",
    "negotiate",
    "ntlm",
    "hoba",
    "mutual",
    "apikey",
    "key",
    "sso-key",
];

/// Whether an `Authorization:` header value is a credential. A lone value
/// always is. With a first word (`scheme`) it is when the scheme is a known
/// one or capitalised like a header (`Custom x`), or the rest looks like a
/// token; lower-case prose such as "required for all users" is left to the
/// name-value rule.
fn auth_header_value_is_secret(scheme: Option<&str>, val: &str) -> bool {
    let Some(scheme) = scheme else {
        return true;
    };
    AUTH_SCHEMES.iter().any(|k| scheme.eq_ignore_ascii_case(k))
        || scheme.starts_with(|c: char| c.is_ascii_uppercase())
        || auth_value_is_secret("bearer", val)
        || val.chars().any(|ch| matches!(ch, ':' | '%'))
}

fn has_auth_secret(s: &str) -> bool {
    PATTERNS
        .auth_scheme
        .captures_iter(s)
        .any(|c| auth_value_is_secret(&c["scheme"], &c["val"]))
}

/// Whether `s` contains a credential shape (known token prefix, token shape,
/// auth-scheme credential or URL userinfo). Uses the same rules as
/// [`redact_text`], so ordinary prose is not flagged.
pub fn looks_secret(s: &str) -> bool {
    let p = &*PATTERNS;
    p.prefix_token.is_match(s)
        || p.shapes.iter().any(|r| r.is_match(s))
        || has_auth_secret(s)
        || url_has_userinfo(s)
}

/// Whether the whole of `s` is one of the manifest's token shapes.
pub fn is_token_shape(s: &str) -> bool {
    PATTERNS.whole_shapes.iter().any(|r| r.is_match(s))
}

fn url_has_userinfo(s: &str) -> bool {
    s.split("://").nth(1).is_some_and(|rest| {
        rest.split(['/', '?', '#'])
            .next()
            .is_some_and(|authority| authority.contains('@'))
    })
}

fn mask_quoted(val: &str) -> String {
    match val.chars().next() {
        Some(q @ ('"' | '\'')) => format!("{q}{MASK}{q}"),
        _ => MASK.to_string(),
    }
}

/// A URL path segment shaped like a key even without a known prefix: a UUID,
/// or a long run of mixed letters and digits (hosted servers often put the
/// key in the path). Words, versions and model names stay readable.
fn path_segment_is_key_like(seg: &str) -> bool {
    let uuid = seg.len() == 36
        && seg.char_indices().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == '-'
            } else {
                c.is_ascii_hexdigit()
            }
        });
    uuid || seg.split(|c: char| !c.is_ascii_alphanumeric()).any(|run| {
        run.len() >= 20
            && run.chars().any(|c| c.is_ascii_digit())
            && run.chars().any(|c| c.is_ascii_alphabetic())
    })
}

/// Mask the credential-bearing parts of a URL: userinfo, every query value,
/// the fragment, and path segments that are themselves tokens (e.g. a bot
/// token in `/bot<id>:<token>/`). Scheme, host, port and the rest of the path
/// stay readable.
pub fn redact_url(raw: &str) -> String {
    let parsed = match url::Url::parse(raw) {
        Ok(u) if !u.cannot_be_a_base() => u,
        _ => return redact_tokens(raw),
    };
    let p = &*PATTERNS;
    let mut out = String::with_capacity(raw.len());
    out.push_str(parsed.scheme());
    out.push_str("://");
    if !parsed.username().is_empty() || parsed.password().is_some() {
        out.push_str(MASK);
        out.push('@');
    }
    if let Some(h) = parsed.host_str() {
        out.push_str(h);
    }
    if let Some(port) = parsed.port() {
        out.push(':');
        out.push_str(&port.to_string());
    }
    let path = parsed
        .path()
        .split('/')
        .map(|seg| {
            if p.telegram_path.is_match(seg) {
                format!("bot{MASK}")
            } else if looks_secret(seg) || path_segment_is_key_like(seg) {
                MASK.to_string()
            } else {
                seg.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("/");
    out.push_str(&path);
    if let Some(q) = parsed.query() {
        if !q.is_empty() {
            out.push('?');
            let masked = q
                .split('&')
                .map(|pair| match pair.split_once('=') {
                    Some((k, v)) if !v.is_empty() => format!("{k}={MASK}"),
                    Some((k, _)) => format!("{k}="),
                    None if pair.is_empty() => String::new(),
                    None => MASK.to_string(),
                })
                .collect::<Vec<_>>()
                .join("&");
            out.push_str(&masked);
        }
    }
    if parsed.fragment().is_some_and(|f| !f.is_empty()) {
        out.push('#');
        out.push_str(MASK);
    }
    out
}

/// The URL-free passes: known token prefixes and token shapes anywhere.
fn redact_tokens(s: &str) -> String {
    let p = &*PATTERNS;
    let mut out = p
        .prefix_token
        .replace_all(s, |c: &Captures| format!("{}{MASK}", &c["pre"]))
        .into_owned();
    for shape in &p.shapes {
        out = shape.replace_all(&out, MASK).into_owned();
    }
    out
}

/// Mask credentials anywhere in free text: URLs (via [`redact_url`]),
/// `Bearer <value>`, whole `Authorization:` header values, `--token <value>`, `name=value` / `"name": "value"` /
/// `Name: value` with a secret-looking name, known token prefixes and token
/// shapes. Ordinary words, paths and numbers stay readable.
pub fn redact_text(s: &str) -> String {
    if s.is_empty() {
        return String::new();
    }
    let p = &*PATTERNS;
    let out = p.url.replace_all(s, |c: &Captures| redact_url(&c[0]));
    let out = p.auth_scheme.replace_all(&out, |c: &Captures| {
        let scheme = &c["scheme"];
        if auth_value_is_secret(scheme, &c["val"]) {
            format!("{scheme}{}{MASK}", &c["ws"])
        } else {
            c[0].to_string()
        }
    });
    // An `Authorization:` header value (scheme and credential) is masked
    // whole when it carries a known scheme or looks like a credential.
    let out = p.auth_header.replace_all(&out, |c: &Captures| {
        let scheme = c.name("scheme").map(|m| m.as_str());
        if auth_header_value_is_secret(scheme, &c["val"]) {
            format!("{}{}{MASK}", &c["name"], &c["sep"])
        } else {
            c[0].to_string()
        }
    });
    let out = p.flag_value.replace_all(&out, |c: &Captures| {
        if name_is_secret(&c["flag"]) {
            format!("{}{}{}", &c["flag"], &c["ws"], mask_quoted(&c["val"]))
        } else {
            c[0].to_string()
        }
    });
    let out = p.name_value.replace_all(&out, |c: &Captures| {
        if name_is_secret(&c["name"]) && &c["val"] != MASK {
            format!("{}{}{}", &c["name"], &c["sep"], mask_quoted(&c["val"]))
        } else {
            c[0].to_string()
        }
    });
    redact_tokens(&out)
}

/// Redact a command line (MCP server args, a logged argv). Understands
/// `--token X`, `--api-key=X`, `-H "Authorization: Bearer X"` and URLs, and
/// falls back to [`redact_text`] for every other element.
pub fn redact_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut mask_next = false;
    for a in args {
        if mask_next {
            mask_next = false;
            if !a.starts_with('-') {
                out.push(MASK.to_string());
                continue;
            }
        }
        if a.starts_with('-') {
            match a.split_once('=') {
                Some((flag, v)) if name_is_secret(flag) => {
                    out.push(if v.is_empty() {
                        a.clone()
                    } else {
                        format!("{flag}={MASK}")
                    });
                    continue;
                }
                None if name_is_secret(a) => {
                    out.push(a.clone());
                    mask_next = true;
                    continue;
                }
                _ => {}
            }
        }
        // A header value passed positionally (`-H "X-Api-Key: abc"`).
        if let Some((name, _)) = a.split_once(':') {
            let header_like = !name.is_empty()
                && !a[name.len()..].starts_with("://")
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
            if header_like && name_is_secret(name) {
                out.push(format!("{name}: {MASK}"));
                continue;
            }
        }
        out.push(redact_text(a));
    }
    out
}

/// Redact a JSON value in place: string values under a secret-looking key and
/// everything under an `env` object are masked, all-string arrays are treated
/// as argv ([`redact_args`]), and every other string goes through
/// [`redact_text`].
pub fn redact_json(v: &mut Value) {
    redact_json_inner(v, false);
}

fn redact_json_inner(v: &mut Value, mask_all: bool) {
    match v {
        Value::String(s) => {
            *s = if mask_all {
                MASK.to_string()
            } else {
                redact_text(s)
            };
        }
        Value::Array(items) => {
            if !mask_all && !items.is_empty() && items.iter().all(Value::is_string) {
                let argv: Vec<String> = items
                    .iter()
                    .map(|x| x.as_str().unwrap_or_default().to_string())
                    .collect();
                *items = redact_args(&argv).into_iter().map(Value::String).collect();
            } else {
                for x in items.iter_mut() {
                    redact_json_inner(x, mask_all);
                }
            }
        }
        Value::Object(map) => {
            for (k, child) in map.iter_mut() {
                let child_all = mask_all || k.eq_ignore_ascii_case("env");
                if child.is_string() && (child_all || name_is_secret(k)) {
                    *child = Value::String(MASK.to_string());
                } else {
                    redact_json_inner(child, child_all);
                }
            }
        }
        _ => {}
    }
}

/// Redact a JSON document held as text; text that is not JSON (for example a
/// truncated payload) goes through [`redact_text`].
pub fn redact_json_text(s: &str) -> String {
    match serde_json::from_str::<Value>(s) {
        Ok(mut v) => {
            redact_json(&mut v);
            serde_json::to_string(&v).unwrap_or_else(|_| redact_text(s))
        }
        Err(_) => redact_text(s),
    }
}

/// `scheme://host[:port]` of a URL, lower-cased, or `None` when it does not
/// parse or has no host. Used to bind stored credentials to an endpoint.
pub fn url_origin(raw: &str) -> Option<String> {
    let u = url::Url::parse(raw.trim()).ok()?;
    let host = u.host_str()?.to_ascii_lowercase();
    let port = u
        .port_or_known_default()
        .map(|p| format!(":{p}"))
        .unwrap_or_default();
    Some(format!(
        "{}://{host}{port}",
        u.scheme().to_ascii_lowercase()
    ))
}

/// Origin a stored credential is bound to. Like [`url_origin`], but a value
/// without a scheme counts as `https://` (as the messaging connectors read a
/// bare host), and a non-empty value that still does not parse is kept as
/// written, so changing it always counts as a change. Blank is `None`.
pub fn endpoint_origin(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() {
        return None;
    }
    let with_scheme = if t.contains("://") {
        t.to_string()
    } else {
        format!("https://{t}")
    };
    url_origin(&with_scheme).or_else(|| Some(format!("unparsed:{}", t.to_ascii_lowercase())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn args_mask_flag_values_and_headers() {
        let out = redact_args(&s(&[
            "-y",
            "@acme/mcp-server",
            "--access-token",
            "opaque0123456789value",
            concat!("--api-key=", "k3y-v4lue-0123"),
            "--header",
            "Authorization: Bearer abcdefghijklmnop",
            "-H",
            "X-Api-Key: plainvalue",
            "postgres://user:hunter2@db.example/app",
            "https://api.example/v1?api_key=zzz&mode=x",
            "--max-tokens",
            "4096",
            "/Users/me/project",
        ]));
        let joined = out.join(" ");
        for leaked in [
            "opaque0123456789value",
            "k3y-v4lue-0123",
            "abcdefghijklmnop",
            "plainvalue",
            "hunter2",
            "zzz",
        ] {
            assert!(!joined.contains(leaked), "{leaked} survived: {joined}");
        }
        // Ordinary arguments stay readable.
        assert!(joined.contains("@acme/mcp-server"));
        assert!(joined.contains("--max-tokens 4096"));
        assert!(joined.contains("/Users/me/project"));
        assert!(joined.contains("db.example/app"));
    }

    #[test]
    fn text_masks_secrets_inside_tokens_and_quotes() {
        let line = concat!(
            "spawn --token=ghp_",
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ",
            "detail={\"api_key\":\"opaque-value-1\",\"note\":\"sk-ant-",
            "api03-AAAAAAAAAAAAAAAAAAAA\"} ",
            "Authorization: Bearer opaqueBearerValue1 ",
            "sendMessage failed: error sending request for url ",
            "(https://api.telegram.org/bot123456789:",
            "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ/sendMessage) ",
            "x-api-key: sk-or-v1-",
            "0123456789abcdef0123 ",
            "AIza",
            "SyA1234567890abcdefghijklmnopqrstuv"
        );
        let out = redact_text(line);
        for leaked in [
            concat!("ghp_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"),
            "opaque-value-1",
            "sk-ant-api03",
            "opaqueBearerValue1",
            "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ",
            "sk-or-v1",
            "AIzaSyA1234567890",
        ] {
            assert!(!out.contains(leaked), "{leaked} survived: {out}");
        }
        assert!(out.contains("api.telegram.org"));
        assert!(out.contains("sendMessage failed"));
    }

    #[test]
    fn text_keeps_ordinary_log_lines() {
        let line =
            "ingested 12 files from /Users/me/notes in 340ms (max_tokens=4096, model=qwen2.5)";
        assert_eq!(redact_text(line), line);
        let basic = "basic setup finished for the bearer of good news";
        assert_eq!(redact_text(basic), basic);
    }

    #[test]
    fn names_are_compared_word_by_word() {
        for secret in [
            "api_key",
            "apiKey",
            "X-Api-Key",
            "--access-token",
            "OPENAI_API_KEY",
            "Authorization",
            "Proxy-Authorization",
            "sessionid",
            "JSESSIONID",
            "set-cookie",
            "client_secret",
            "credentials",
            "GITHUB_PAT",
        ] {
            assert!(name_is_secret(secret), "{secret} should be secret");
        }
        for plain in [
            "tokenizer",
            "author",
            "keyword",
            "keyboard",
            "sessions",
            "max_tokens",
            "monkey",
            "authored_by",
        ] {
            assert!(!name_is_secret(plain), "{plain} should not be secret");
        }
        let line = "tokenizer: qwen2 author: Jane Roe sessions: 3 keyword=apple";
        assert_eq!(redact_text(line), line);
    }

    #[test]
    fn authorization_header_value_is_masked_whatever_the_scheme() {
        for line in [
            "Authorization: Token opaque0value1",
            "authorization: Bot abc.def.ghi",
            "Proxy-Authorization: Negotiate YIIabc",
        ] {
            let out = redact_text(line);
            assert!(out.ends_with(": <redacted>"), "{line} -> {out}");
        }
    }

    #[test]
    fn prose_after_auth_scheme_words_is_not_a_credential() {
        for prose in [
            "User prefers basic explanations without jargon",
            "Wants a weekly digest newsletter summary",
            "basic configuration of the router",
        ] {
            assert!(!looks_secret(prose), "{prose}");
            assert_eq!(redact_text(prose), prose);
        }
        assert!(looks_secret("Bearer abcdefghijklmnop0123"));
        assert!(looks_secret("Basic dXNlcjpwYXNz"));
    }

    #[test]
    fn names_with_digits_or_run_together_words_are_secret() {
        for secret in [
            "password1",
            "pwd2",
            "newPassword2",
            "x-api-key2",
            "passwordconfirm",
            "tokenvalue",
            "apikeyvalue",
            "privatekeypem",
        ] {
            assert!(name_is_secret(secret), "{secret} should be secret");
        }
        for plain in ["keywords", "authors", "keyboard2", "tokenizers"] {
            assert!(!name_is_secret(plain), "{plain} should not be secret");
        }
        let mut v = serde_json::json!({ "password1": "hunter2", "passwordconfirm": "hunter2" });
        redact_json(&mut v);
        assert!(!v.to_string().contains("hunter2"), "{v}");
        let line = "--password1 hunter2 passwordconfirm=hunter2";
        assert!(!redact_text(line).contains("hunter2"));
    }

    #[test]
    fn camel_case_words_after_auth_scheme_are_prose() {
        for prose in [
            "User prefers basic JavaScript explanations",
            "digest McDonalds menu",
            "basic PowerShell scripting",
        ] {
            assert!(!looks_secret(prose), "{prose}");
            assert_eq!(redact_text(prose), prose);
        }
        assert!(looks_secret("Basic QWxhZGRpbjpvcGVuU2VzYW1l"));
        assert!(redact_text("authorization: required for all users").contains("for all users"));
        assert_eq!(
            redact_text("Authorization: Custom opaquevalue"),
            "Authorization: <redacted>"
        );
    }

    #[test]
    fn endpoint_origin_reads_bare_hosts_as_https() {
        assert_eq!(
            endpoint_origin("matrix.example.org").as_deref(),
            Some("https://matrix.example.org:443")
        );
        assert_eq!(
            endpoint_origin("https://matrix.example.org/").as_deref(),
            endpoint_origin("matrix.example.org").as_deref()
        );
        assert_eq!(endpoint_origin("  "), None);
        assert_ne!(endpoint_origin("a b c"), endpoint_origin("d e f"));
        assert!(endpoint_origin("a b c").is_some());
    }

    #[test]
    fn url_masks_keys_in_the_path() {
        let key = concat!("a8F3kQ9z", "Lm2Xv7Pq4Rt6Wy1B");
        assert_eq!(
            redact_url(&format!("https://mcp.example/s/{key}/sse")),
            "https://mcp.example/s/<redacted>/sse"
        );
        assert_eq!(
            redact_url("https://mcp.example/server/0f8fad5b-d9cb-469f-a165-70867728950e/mcp"),
            "https://mcp.example/server/<redacted>/mcp"
        );
        let logged = redact_text(&format!("connect https://mcp.example/{key}/mcp ok"));
        assert!(!logged.contains(key), "{logged}");
        // Ordinary paths, model names and versions stay readable.
        for url in [
            "https://mcp.example/v1/mcp",
            "https://huggingface.co/mlx-community/Qwen2.5-7B-Instruct-4bit",
            "https://registry.example/v0/servers/io.github.user/server-filesystem",
        ] {
            assert_eq!(redact_url(url), url);
        }
    }

    #[test]
    fn url_query_values_are_masked_in_json_and_text() {
        let mut v = serde_json::json!({
            "mcp_servers": [
                {"name": "r", "command": "", "url": "https://h.example/mcp?api_key=SECRET"},
                {"name": "l", "command": "node", "args": ["--endpoint", "https://h.example/?k=S2"]}
            ],
            "ollama_url": "http://127.0.0.1:11434"
        });
        redact_json(&mut v);
        let out = v.to_string();
        assert!(!out.contains("SECRET") && !out.contains("S2"), "{out}");
        assert!(
            out.contains("https://h.example/mcp?api_key=<redacted>"),
            "{out}"
        );
        // Plain URLs stay readable.
        assert!(
            v["ollama_url"]
                .as_str()
                .is_some_and(|u| u.starts_with("http://127.0.0.1:11434")),
            "{out}"
        );
        assert_eq!(
            redact_text("starting https://h.example/mcp?key=abc now"),
            "starting https://h.example/mcp?key=<redacted> now"
        );
        // An '@' in the query is not userinfo; the host is kept.
        assert_eq!(
            redact_url("https://host.example/p?email=a@b.example"),
            "https://host.example/p?email=<redacted>"
        );
    }

    #[test]
    fn url_masks_userinfo_query_and_fragment() {
        let out = redact_url("https://u:p@host.example:8443/a/b?api_key=secret&x=1#frag");
        assert_eq!(
            out,
            "https://<redacted>@host.example:8443/a/b?api_key=<redacted>&x=<redacted>#<redacted>"
        );
        assert_eq!(
            redact_url("socks5h://127.0.0.1:9050"),
            "socks5h://127.0.0.1:9050"
        );
    }

    #[test]
    fn json_masks_by_name_env_and_value() {
        let mut v = serde_json::json!({
            "headers": { "x-api-key": "opaque", "Accept": "application/json" },
            "env": { "DATABASE_URL": "anything" },
            "args": ["--token", "opaque2"],
            "query": "find files",
            "max_tokens": 100,
        });
        redact_json(&mut v);
        let t = v.to_string();
        assert!(!t.contains("opaque"), "{t}");
        assert!(!t.contains("anything"), "{t}");
        assert!(t.contains("application/json"));
        assert!(t.contains("find files"));
        assert!(t.contains("100"));
    }

    #[test]
    fn origin_normalizes_default_ports() {
        assert_eq!(
            url_origin("https://API.example.com/v1").as_deref(),
            Some("https://api.example.com:443")
        );
        assert_eq!(
            url_origin("http://127.0.0.1:8000").as_deref(),
            Some("http://127.0.0.1:8000")
        );
        assert_eq!(url_origin("not a url"), None);
    }
}
