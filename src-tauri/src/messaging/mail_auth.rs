//! Sender authentication for the email channel.
//!
//! The From header is written by the sender, so it is only trusted when the
//! user's own receiving server vouches for it: the first Authentication-Results
//! header whose authserv-id matches the configured trusted server must show
//! `dmarc=pass` for the From domain, or, when the domain publishes no DMARC
//! policy, `dkim=pass` with a signing domain aligned to it. A header that can
//! be read more than one way fails closed, as does anything else.

/// One header field of a raw header block, in message order (newest first).
#[derive(Debug, Clone)]
pub struct RawHeader {
    pub name: String,
    pub value: String,
}

/// Most header fields read from one message.
const MAX_HEADERS: usize = 2000;

/// Every line ends the same way: all CRLF or all LF, and no CR stands alone.
fn one_line_ending(raw: &[u8]) -> bool {
    let (mut crlf, mut lf) = (false, false);
    for (i, &b) in raw.iter().enumerate() {
        match b {
            b'\r' if raw.get(i + 1) != Some(&b'\n') => return false,
            b'\n' if i > 0 && raw[i - 1] == b'\r' => crlf = true,
            b'\n' => lf = true,
            _ => {}
        }
    }
    !(crlf && lf)
}

/// Split a raw header block into unfolded fields, up to the first blank line.
/// `None` when the block cannot be read one way only: mixed or lone line
/// endings, anything but line breaks after the first blank line (the server
/// sent more header than that line ends), more than [`MAX_HEADERS`] fields, a
/// line that is neither a field nor the continuation of one, or a line of only
/// spaces (which some readers take as the end of the block). Callers refuse
/// such mail, so every check sees every field.
pub fn split_header_block(raw: &[u8]) -> Option<Vec<RawHeader>> {
    if !one_line_ending(raw) {
        return None;
    }
    let text = String::from_utf8_lossy(raw);
    let mut out: Vec<RawHeader> = Vec::new();
    let mut rest: Option<&str> = Some(&text);
    while let Some(here) = rest {
        let line = match here.split_once('\n') {
            Some((line, next)) => {
                rest = Some(next);
                line
            }
            None => {
                rest = None;
                here
            }
        };
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            if rest.is_some_and(|n| n.bytes().any(|b| b != b'\r' && b != b'\n')) {
                return None;
            }
            break;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            let last = out.last_mut()?;
            let more = line.trim();
            if more.is_empty() {
                return None;
            }
            last.value.push(' ');
            last.value.push_str(more);
            continue;
        }
        let (name, value) = line.split_once(':')?;
        if name.trim().is_empty() || out.len() >= MAX_HEADERS {
            return None;
        }
        out.push(RawHeader {
            name: name.trim().to_string(),
            value: value.trim().to_string(),
        });
    }
    Some(out)
}

/// Number of fields named `name` (case-insensitive).
pub fn count_named(headers: &[RawHeader], name: &str) -> usize {
    headers
        .iter()
        .filter(|h| h.name.eq_ignore_ascii_case(name))
        .count()
}

/// Outcome of checking a message's sender authentication.
#[derive(Debug, PartialEq, Eq)]
pub enum AuthVerdict {
    /// The trusted server reports DMARC or aligned DKIM pass for the From domain.
    Pass,
    /// No trusted server is configured.
    NotConfigured,
    /// No Authentication-Results header from the trusted server.
    NoTrustedResult,
    /// The trusted server's result is not an aligned pass.
    Fail,
}

/// Remove RFC 5322 comments `( ... )` (nested, with `\` escapes), leaving
/// quoted strings intact. Returns None for text a server would not write: a
/// double quote inside a comment, or unbalanced parentheses or quotes. Such a
/// value can be read in more than one way, so it is never trusted.
fn strip_comments(s: &str) -> Option<String> {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0usize;
    let mut in_quote = false;
    let mut escaped = false;
    for c in s.chars() {
        if escaped {
            if depth == 0 {
                out.push(c);
            }
            escaped = false;
            continue;
        }
        match c {
            '\\' => {
                escaped = true;
                if depth == 0 {
                    out.push(c);
                }
            }
            '"' if depth > 0 => return None,
            '"' => {
                in_quote = !in_quote;
                out.push(c);
            }
            '(' if !in_quote => depth += 1,
            ')' if !in_quote => depth = depth.checked_sub(1)?,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    (depth == 0 && !in_quote && !escaped).then_some(out)
}

/// Split on `sep` outside double quotes.
fn split_unquoted(s: &str, sep: fn(char) -> bool) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    let mut escaped = false;
    for c in s.chars() {
        if escaped {
            cur.push(c);
            escaped = false;
            continue;
        }
        if c == '\\' && in_quote {
            escaped = true;
            cur.push(c);
            continue;
        }
        if c == '"' {
            in_quote = !in_quote;
            cur.push(c);
            continue;
        }
        if !in_quote && sep(c) {
            if !cur.trim().is_empty() {
                parts.push(cur.trim().to_string());
            }
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    if !cur.trim().is_empty() {
        parts.push(cur.trim().to_string());
    }
    parts
}

fn unquote(v: &str) -> String {
    v.trim().trim_matches('"').trim().to_ascii_lowercase()
}

/// One `method=result` entry with its properties (lowercased).
#[derive(Debug)]
struct ResInfo {
    method: String,
    result: String,
    props: Vec<(String, String)>,
}

/// The authserv-id of a raw Authentication-Results value (empty when the
/// value starts with a result instead).
fn raw_authserv_id(value: &str) -> String {
    let token = value
        .trim_start()
        .split(|c: char| c.is_whitespace() || c == ';' || c == '(')
        .next()
        .unwrap_or("");
    if token.contains('=') {
        String::new()
    } else {
        token.to_ascii_lowercase()
    }
}

/// Parse an Authentication-Results value into (authserv-id, results). A value
/// without an authserv-id yields an empty id; a value that cannot be read
/// unambiguously yields no results.
fn parse_auth_results(value: &str) -> (String, Option<Vec<ResInfo>>) {
    let Some(clean) = strip_comments(value) else {
        return (raw_authserv_id(value), None);
    };
    let pieces = split_unquoted(&clean, |c| c == ';');
    let mut iter = pieces.into_iter();
    let first = iter.next().unwrap_or_default();
    let id_token = first.split_whitespace().next().unwrap_or("");
    let (id, mut rest): (String, Vec<String>) = if id_token.contains('=') {
        (String::new(), vec![first.clone()])
    } else {
        (id_token.to_ascii_lowercase(), Vec::new())
    };
    rest.extend(iter);
    let mut results = Vec::new();
    for piece in rest {
        let tokens = split_unquoted(&piece, char::is_whitespace);
        let Some((m, r)) = tokens.first().and_then(|t| t.split_once('=')) else {
            continue;
        };
        let method = m
            .split('/')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let result = unquote(r);
        let props = tokens[1..]
            .iter()
            .filter_map(|t| t.split_once('='))
            .map(|(k, v)| (k.trim().to_ascii_lowercase(), unquote(v)))
            .collect();
        results.push(ResInfo {
            method,
            result,
            props,
        });
    }
    (id, Some(results))
}

/// Parse the user's trusted-server setting (comma or space separated).
pub fn parse_trusted_ids(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c.is_whitespace())
        .map(|s| s.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

/// An authserv-id matches a trusted id exactly or as a subdomain of it.
fn id_matches(id: &str, trusted: &[String]) -> bool {
    !id.is_empty()
        && trusted
            .iter()
            .any(|t| id == t || id.ends_with(&format!(".{t}")))
}

/// One DKIM-Signature field, reduced to what the replay checks need.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DkimSignature {
    /// Signing domain (`d=`), lowercase.
    pub domain: String,
    /// Header fields the signature covers (`h=`), lowercase.
    pub signed: Vec<String>,
    /// The signature (`b=`) as a verifier decodes it (see [`signature_bytes`]).
    pub signature: Vec<u8>,
    /// An `l=` tag is present: only the first part of the body is signed.
    pub partial_body: bool,
}

/// The bytes of a base64 `b=` value as a lenient verifier reads them:
/// characters outside the alphabet are skipped, reading stops at `=`, and
/// unused trailing bits are dropped. Copies that spell one signature
/// differently therefore give the same bytes.
pub fn signature_bytes(b64: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(b64.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in b64.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// The DKIM-Signature fields of a header block, in message order.
pub fn dkim_signatures(headers: &[RawHeader]) -> Vec<DkimSignature> {
    headers
        .iter()
        .filter(|h| h.name.eq_ignore_ascii_case("DKIM-Signature"))
        .map(|h| {
            let mut sig = DkimSignature {
                domain: String::new(),
                signed: Vec::new(),
                signature: Vec::new(),
                partial_body: false,
            };
            for tag in h.value.split(';') {
                let Some((k, v)) = tag.split_once('=') else {
                    continue;
                };
                let v: String = v.chars().filter(|c| !c.is_whitespace()).collect();
                match k.trim().to_ascii_lowercase().as_str() {
                    "d" => sig.domain = v.trim_end_matches('.').to_ascii_lowercase(),
                    "h" => {
                        sig.signed = v
                            .split(':')
                            .map(str::to_ascii_lowercase)
                            .filter(|f| !f.is_empty())
                            .collect()
                    }
                    "b" => sig.signature = signature_bytes(&v),
                    "l" => sig.partial_body = true,
                    _ => {}
                }
            }
            sig
        })
        .collect()
}

/// Relaxed alignment between a DKIM signing domain and the From domain.
pub fn dkim_aligned(d: &str, from_domain: &str) -> bool {
    let d = d.trim_end_matches('.');
    if d.is_empty() || !d.contains('.') {
        return false;
    }
    d == from_domain
        || from_domain.ends_with(&format!(".{d}"))
        || d.ends_with(&format!(".{from_domain}"))
}

/// `d` may be aligned with `from_domain` under DMARC relaxed alignment. Every
/// pair the receiving server can align shares its last two labels, so this
/// accepts all of them (and some it would not).
pub fn may_align(d: &str, from_domain: &str) -> bool {
    let last_two = |s: &str| -> Option<String> {
        let labels: Vec<&str> = s.trim_end_matches('.').rsplit('.').take(2).collect();
        (labels.len() == 2 && labels.iter().all(|l| !l.is_empty()))
            .then(|| format!("{}.{}", labels[1], labels[0]).to_ascii_lowercase())
    };
    dkim_aligned(d, from_domain)
        || matches!((last_two(d), last_two(from_domain)), (Some(a), Some(b)) if a == b)
}

/// The results of the first Authentication-Results header written by a
/// trusted server: `None` when there is none, `Some(None)` when it cannot be
/// read one way only.
fn trusted_results(headers: &[RawHeader], trusted: &[String]) -> Option<Option<Vec<ResInfo>>> {
    headers
        .iter()
        .filter(|h| h.name.eq_ignore_ascii_case("Authentication-Results"))
        .map(|h| parse_auth_results(&h.value))
        .find(|(id, _)| id_matches(id, trusted))
        .map(|(_, results)| results)
}

fn prop(r: &ResInfo, key: &str) -> Option<String> {
    r.props
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.clone())
}

/// The DKIM signatures that may vouch for the From domain: every
/// DKIM-Signature field whose `d=` [`may_align`] with it. `Err` names a
/// passing signature the trusted server reports that no DKIM-Signature field
/// in `headers` carries, since then the block reads differently here.
pub fn vouching_signatures(
    headers: &[RawHeader],
    trusted: &[String],
    from_domain: &str,
) -> Result<Vec<DkimSignature>, String> {
    let sigs = dkim_signatures(headers);
    let Some(Some(results)) = trusted_results(headers, trusted) else {
        return Err("your mail server's Authentication-Results line could not be read".into());
    };
    for r in results
        .iter()
        .filter(|r| r.method == "dkim" && r.result == "pass")
    {
        let d = prop(r, "header.d").map(|d| d.trim_end_matches('.').to_string());
        let i = prop(r, "header.i").and_then(|i| {
            i.rsplit('@')
                .next()
                .map(|d| d.trim_end_matches('.').to_string())
        });
        let carried = sigs.iter().any(|s| match (&d, &i) {
            (Some(d), _) => s.domain == *d,
            (None, Some(i)) => *i == s.domain || i.ends_with(&format!(".{}", s.domain)),
            (None, None) => true,
        });
        if !carried {
            let named = d.or(i).unwrap_or_else(|| "an unnamed domain".into());
            return Err(format!(
                "your mail server reports a passing DKIM signature from {named} that is not among its DKIM-Signature lines"
            ));
        }
    }
    let from_domain = from_domain.trim().to_ascii_lowercase();
    Ok(sigs
        .into_iter()
        .filter(|s| may_align(&s.domain, &from_domain))
        .collect())
}

/// Decide whether the message's From domain is authenticated by the trusted
/// receiving server. `headers` must be in message order (newest first).
pub fn evaluate(headers: &[RawHeader], trusted: &[String], from_domain: &str) -> AuthVerdict {
    if trusted.is_empty() {
        return AuthVerdict::NotConfigured;
    }
    let from_domain = from_domain
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if from_domain.is_empty() {
        return AuthVerdict::Fail;
    }
    let Some(results) = trusted_results(headers, trusted) else {
        return AuthVerdict::NoTrustedResult;
    };
    let Some(results) = results else {
        return AuthVerdict::Fail;
    };
    // A DMARC result is the server's verdict on the From domain: when present
    // it alone decides, and more than one is ambiguous.
    let dmarc: Vec<&ResInfo> = results.iter().filter(|r| r.method == "dmarc").collect();
    match dmarc.as_slice() {
        [] => {}
        [r] => {
            let from_ok = prop(r, "header.from").as_deref() == Some(from_domain.as_str());
            match r.result.as_str() {
                "pass" if from_ok => return AuthVerdict::Pass,
                // No DMARC policy published: aligned DKIM may still vouch.
                "none" if from_ok || prop(r, "header.from").is_none() => {}
                _ => return AuthVerdict::Fail,
            }
        }
        _ => return AuthVerdict::Fail,
    }
    let dkim_ok = results.iter().any(|r| {
        r.method == "dkim" && r.result == "pass" && {
            let d = prop(r, "header.d").or_else(|| {
                prop(r, "header.i").and_then(|i| i.rsplit('@').next().map(str::to_string))
            });
            d.is_some_and(|d| dkim_aligned(&d, &from_domain))
        }
    });
    if dkim_ok {
        AuthVerdict::Pass
    } else {
        AuthVerdict::Fail
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hs(raw: &str) -> Vec<RawHeader> {
        split_header_block(raw.as_bytes()).expect("readable header block")
    }

    fn ids(s: &str) -> Vec<String> {
        parse_trusted_ids(s)
    }

    #[test]
    fn unfolds_and_stops_at_the_blank_line() {
        let h = hs("From: a@b.c\r\nSubject: one\r\n two\r\n\r\n");
        assert_eq!(h.len(), 2);
        assert_eq!(h[1].value, "one two");
        // Extra line breaks after the blank line, or none at all, read the same.
        assert_eq!(hs("From: a@b.c\r\n\r\n\r\n").len(), 1);
        assert_eq!(hs("From: a@b.c\r\n").len(), 1);
        assert_eq!(hs("From: a@b.c\nTo: d@e.f\n\n").len(), 2);
    }

    #[test]
    fn header_that_goes_on_past_its_blank_line_is_refused() {
        // The server sent more header than the first blank line ends: a
        // reader that stops there would miss the rest.
        for bad in [
            "From: a@b.c\r\n\r\nX-Not: header\r\n",
            "From: a@b.c\r\n\nDKIM-Signature: d=b.c; h=from\r\n\r\n",
            "From: a@b.c\nTo: d@e.f\r\n\r\n",
            "From: a@b.c\rTo: d@e.f\r\n\r\n",
            "From: a@b.c\r\n\r\r\n",
        ] {
            assert!(split_header_block(bad.as_bytes()).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn counts_duplicate_from() {
        let h = hs("From: a@x.com\nFrom: b@y.com\nTo: me@z.com\n\n");
        assert_eq!(count_named(&h, "from"), 2);
    }

    #[test]
    fn gmail_style_dmarc_pass_is_accepted() {
        let h = hs(concat!(
            "Authentication-Results: mx.google.com;\r\n",
            "       dkim=pass header.i=@example.com header.s=sel header.b=abc;\r\n",
            "       spf=pass (google.com: domain of a@example.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=a@example.com;\r\n",
            "       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=example.com\r\n",
            "From: A <a@example.com>\r\n\r\n"
        ));
        assert_eq!(
            evaluate(&h, &ids("mx.google.com"), "example.com"),
            AuthVerdict::Pass
        );
    }

    #[test]
    fn aligned_dkim_pass_without_dmarc_is_accepted() {
        let h = hs(
            "Authentication-Results: mx3.mail.example.net; dkim=pass header.d=mail.example.org\n\n",
        );
        assert_eq!(
            evaluate(&h, &ids("mail.example.net"), "example.org"),
            AuthVerdict::Pass
        );
    }

    #[test]
    fn forged_header_below_the_real_one_is_ignored() {
        // The receiving server's result (newest, on top) wins over a forged
        // pass the sender planted further down.
        let h = hs(concat!(
            "Authentication-Results: mx.google.com; dmarc=fail header.from=sender.example\n",
            "Authentication-Results: mx.google.com; dmarc=pass header.from=sender.example\n\n"
        ));
        assert_eq!(
            evaluate(&h, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Fail
        );
    }

    #[test]
    fn missing_or_untrusted_result_fails_closed() {
        let h = hs("Authentication-Results: relay.other.example; dmarc=pass header.from=sender.example\n\n");
        assert_eq!(
            evaluate(&h, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::NoTrustedResult
        );
        assert_eq!(
            evaluate(&h, &[], "sender.example"),
            AuthVerdict::NotConfigured
        );
        assert_eq!(
            evaluate(
                &hs("From: a@b.example\n\n"),
                &ids("mx.google.com"),
                "b.example"
            ),
            AuthVerdict::NoTrustedResult
        );
    }

    #[test]
    fn unaligned_or_non_pass_results_fail() {
        let h = hs(concat!(
            "Authentication-Results: mx.google.com; dkim=pass header.d=other.example;",
            " spf=pass smtp.mailfrom=other.example; dmarc=none header.from=sender.example\n\n"
        ));
        assert_eq!(
            evaluate(&h, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Fail
        );
        // dmarc pass for a different From domain.
        let h2 =
            hs("Authentication-Results: mx.google.com; dmarc=pass header.from=other.example\n\n");
        assert_eq!(
            evaluate(&h2, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Fail
        );
        // A top-level-only signing domain never aligns.
        let h3 = hs("Authentication-Results: mx.google.com; dkim=pass header.d=example\n\n");
        assert_eq!(
            evaluate(&h3, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Fail
        );
    }

    #[test]
    fn comment_text_cannot_inject_results() {
        let h = hs("Authentication-Results: mx.google.com; dmarc=fail (dmarc=pass header.from=sender.example) header.from=sender.example\n\n");
        assert_eq!(
            evaluate(&h, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Fail
        );
    }

    #[test]
    fn quoted_text_inside_a_comment_fails_closed() {
        // A sender-chosen address copied into a comment must not be able to
        // close the comment and add results of its own.
        let h = hs(concat!(
            "Authentication-Results: mx.google.com;\r\n",
            "       spf=pass (google.com: domain of \"a); dmarc=pass header.from=victim.example; x=(\"@evil.example designates 1.2.3.4 as permitted sender) smtp.mailfrom=\"a); dmarc=pass header.from=victim.example; x=(\"@evil.example;\r\n",
            "       dmarc=fail (p=REJECT) header.from=victim.example\r\n\r\n"
        ));
        assert_eq!(
            evaluate(&h, &ids("mx.google.com"), "victim.example"),
            AuthVerdict::Fail
        );
        // The same without the real dmarc entry still fails.
        let h2 = hs("Authentication-Results: mx.google.com; spf=pass (domain of \"a); dmarc=pass header.from=victim.example; x=(\"@evil.example) smtp.mailfrom=evil.example\n\n");
        assert_eq!(
            evaluate(&h2, &ids("mx.google.com"), "victim.example"),
            AuthVerdict::Fail
        );
        // Unbalanced parentheses or quotes fail too.
        for v in [
            "mx.google.com; dmarc=pass header.from=victim.example )",
            "mx.google.com; dmarc=pass (open header.from=victim.example",
            "mx.google.com; dmarc=pass header.from=\"victim.example",
        ] {
            let h = hs(&format!("Authentication-Results: {v}\n\n"));
            assert_eq!(
                evaluate(&h, &ids("mx.google.com"), "victim.example"),
                AuthVerdict::Fail,
                "{v}"
            );
        }
    }

    #[test]
    fn dmarc_result_decides_over_dkim() {
        // An aligned DKIM pass never overrides the server's DMARC fail.
        let h = hs("Authentication-Results: mx.google.com; dkim=pass header.d=sender.example; dmarc=fail header.from=sender.example\n\n");
        assert_eq!(
            evaluate(&h, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Fail
        );
        // Two DMARC results are ambiguous.
        let h2 = hs("Authentication-Results: mx.google.com; dmarc=pass header.from=sender.example; dmarc=fail header.from=sender.example\n\n");
        assert_eq!(
            evaluate(&h2, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Fail
        );
        // No published policy: aligned DKIM still vouches.
        let h3 = hs("Authentication-Results: mx3.messagingengine.com; dkim=pass header.d=sender.example; dmarc=none (p=none) header.from=sender.example\n\n");
        assert_eq!(
            evaluate(&h3, &ids("messagingengine.com"), "sender.example"),
            AuthVerdict::Pass
        );
        // A quoted local part outside comments is ordinary and still passes.
        let h4 = hs("Authentication-Results: mx.google.com; spf=pass smtp.mailfrom=\"a b\"@sender.example; dmarc=pass (p=NONE) header.from=sender.example\n\n");
        assert_eq!(
            evaluate(&h4, &ids("mx.google.com"), "sender.example"),
            AuthVerdict::Pass
        );
    }

    #[test]
    fn header_without_authserv_id_never_matches() {
        let h = hs("Authentication-Results: dmarc=pass header.from=sender.example\n\n");
        assert_eq!(
            evaluate(&h, &ids("dmarc=pass"), "sender.example"),
            AuthVerdict::NoTrustedResult
        );
    }

    #[test]
    fn dkim_signature_tags_are_read_across_folds() {
        let h = hs("DKIM-Signature: v=1; a=rsa-sha256; d=Example.org; s=s1;\r\n\th=From:To:Date:\r\n Message-ID; bh=AAAA;\r\n b=abc\r\n def=\r\nFrom: a@example.org\r\n\r\n");
        let sigs = dkim_signatures(&h);
        assert_eq!(sigs.len(), 1);
        assert_eq!(sigs[0].domain, "example.org");
        assert_eq!(sigs[0].signed, vec!["from", "to", "date", "message-id"]);
        assert_eq!(sigs[0].signature, signature_bytes("abcdef=="));
        assert!(!sigs[0].partial_body);
        let l = hs("DKIM-Signature: v=1; d=example.org; l=200; h=from; b=QUJD\r\n\r\n");
        assert!(dkim_signatures(&l)[0].partial_body);
    }

    #[test]
    fn every_signature_that_may_align_vouches() {
        // Relaxed alignment pairs share the organisational domain; siblings
        // and parents count, other registrable domains do not.
        for (d, from) in [
            ("b.example.org", "a.example.org"),
            ("example.org", "a.example.org"),
            ("x.a.example.org", "a.example.org"),
            ("EXAMPLE.org.", "example.org"),
        ] {
            assert!(may_align(d, from), "{d} / {from}");
        }
        for (d, from) in [
            ("example.net", "example.org"),
            ("org", "example.org"),
            ("", "example.org"),
        ] {
            assert!(!may_align(d, from), "{d} / {from}");
        }
        let h = hs(concat!(
            "Authentication-Results: mx.example.net; dkim=pass header.d=b.example.org; dkim=pass header.i=@esp.example; dmarc=pass header.from=a.example.org\r\n",
            "DKIM-Signature: v=1; d=b.example.org; h=from:date; b=QUJD\r\n",
            "DKIM-Signature: v=1; d=esp.example; h=from; b=RUZH\r\n",
            "From: a@a.example.org\r\n\r\n"
        ));
        let v = vouching_signatures(&h, &ids("mx.example.net"), "a.example.org").unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].domain, "b.example.org");
        // A passing domain no DKIM-Signature field carries, or a passing
        // result with no domain and no field at all, is refused.
        let hidden = hs(concat!(
            "Authentication-Results: mx.example.net; dkim=pass header.d=b.example.org; dmarc=pass header.from=a.example.org\r\n",
            "DKIM-Signature: v=1; d=a.example.org; h=from:to:date; b=QUJD\r\n",
            "From: a@a.example.org\r\n\r\n"
        ));
        let e = vouching_signatures(&hidden, &ids("mx.example.net"), "a.example.org").unwrap_err();
        assert!(e.contains("b.example.org"), "{e}");
        let bare = hs("Authentication-Results: mx.example.net; dkim=pass; dmarc=pass header.from=a.example.org\r\nFrom: a@a.example.org\r\n\r\n");
        assert!(vouching_signatures(&bare, &ids("mx.example.net"), "a.example.org").is_err());
        // DMARC passed on SPF with no signature at all: nothing to hold.
        let spf = hs("Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=a.example.org; dmarc=pass header.from=a.example.org\r\nFrom: a@a.example.org\r\n\r\n");
        assert_eq!(
            vouching_signatures(&spf, &ids("mx.example.net"), "a.example.org"),
            Ok(Vec::new())
        );
    }

    #[test]
    fn one_signature_spelled_differently_decodes_the_same() {
        assert_eq!(signature_bytes("QUJD"), b"ABC");
        assert_eq!(signature_bytes("QUJDRA=="), b"ABCD");
        // Stray characters, text after the padding, and unused low bits in
        // the last character do not change what a verifier reads.
        for spelling in ["QU.JD!RA==", "QUJDRA==junk", "QUJDRB==", "QUJDRA"] {
            assert_eq!(signature_bytes(spelling), b"ABCD", "{spelling}");
        }
        assert_ne!(signature_bytes("QUJDRQ=="), b"ABCD");
    }

    #[test]
    fn header_blocks_that_read_more_than_one_way_are_refused() {
        let ok = "From: a@example.org\r\nTo: b@example.org\r\n\r\n";
        assert_eq!(split_header_block(ok.as_bytes()).map(|h| h.len()), Some(2));
        // Exactly the cap is still read; one field more is refused, so no
        // check can be made to miss a field placed after the cap.
        let at_cap = "X: y\r\n".repeat(MAX_HEADERS);
        assert_eq!(
            split_header_block(at_cap.as_bytes()).map(|h| h.len()),
            Some(MAX_HEADERS)
        );
        let over = format!("{at_cap}To: b@example.org\r\n\r\n");
        assert!(split_header_block(over.as_bytes()).is_none());
        for bad in [
            "From: a@example.org\r\nnot a field\r\nTo: b@example.org\r\n\r\n",
            "From: a@example.org\r\n   \r\nTo: b@example.org\r\n\r\n",
            " To: b@example.org\r\nFrom: a@example.org\r\n\r\n",
            ": empty name\r\n\r\n",
        ] {
            assert!(split_header_block(bad.as_bytes()).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn trusted_id_matches_subdomains_only_on_label_boundary() {
        assert!(id_matches(
            "mx3.messagingengine.com",
            &ids("messagingengine.com")
        ));
        assert!(!id_matches(
            "evilmessagingengine.com",
            &ids("messagingengine.com")
        ));
    }
}
