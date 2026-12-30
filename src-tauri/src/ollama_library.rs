//! Model search on <https://ollama.com/search>.
//!
//! Ollama's REST API doesn't expose the public catalogue (only your local
//! `/api/tags`), so the search page and each model's version page are read as
//! HTML. The search page takes the same options as the site: words, abilities,
//! order and page number.
//!
//! The request goes through the shared checks and clients in `net`, and the
//! page is parsed in a child process (`parse_helper`).
//!
//! Pages are kept in memory for 10 minutes, which keeps us off Cloudflare's
//! bad list if a user spam-opens the model browser.

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use scraper::{ElementRef, Html, Selector};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::net::{self, Reach};
use crate::parse_helper::{self, Job};

/// One model in the search results.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct OllamaLibraryEntry {
    /// What `ollama pull` takes: `qwen3.6`, or `someone/model` for a model
    /// another user published.
    pub name: String,
    /// Capped at 500 chars to keep the IPC payload bounded.
    pub description: String,
    /// Lower-case abilities: `vision`, `tools`, `thinking`, `cloud`, …
    pub capabilities: Vec<String>,
    /// Parameter sizes offered, e.g. `7b`, `e4b`, `670b`.
    pub sizes: Vec<String>,
    /// Total downloads; 0 when the page gives none (cloud models).
    pub pulls: u64,
    /// Number of versions; 0 when the page gives none.
    pub tag_count: u32,
    /// Date of the last update as the page writes it: `October 30, 2026`.
    pub updated_relative: String,
}

/// One page of search results.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct OllamaPage {
    pub models: Vec<OllamaLibraryEntry>,
    /// Number of the next page, when there is one.
    pub next: Option<u32>,
    /// Ability filters the site offers. Only the first page lists them.
    pub filters: Vec<String>,
}

/// One downloadable version of a model.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct OllamaTag {
    /// Full name for `ollama pull`, e.g. `qwen3.6:27b`.
    pub name: String,
    /// Download size as written, e.g. `23GB`; empty for cloud versions.
    pub size: String,
    /// Context window, e.g. `256K`.
    pub context: String,
    /// What it accepts, e.g. `Text, Image`.
    pub input: String,
    /// `2 months ago`.
    pub updated: String,
}

/// What to search for.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct OllamaQuery {
    search: String,
    /// A model must have all of them.
    capabilities: Vec<String>,
    newest: bool,
    /// From 1; 0 counts as 1.
    page: u32,
}

impl OllamaQuery {
    fn url(&self) -> Result<url::Url, String> {
        let mut url = crate::fixed::fixed_url("https://ollama.com/search");
        {
            let mut q = url.query_pairs_mut();
            if self.page > 1 {
                q.append_pair("page", &self.page.to_string());
            }
            let words: String = self.search.trim().chars().take(200).collect();
            if !words.is_empty() {
                q.append_pair("q", &words);
            }
            for c in &self.capabilities {
                if c.is_empty() || c.len() > 30 || !c.bytes().all(|b| b.is_ascii_lowercase()) {
                    return Err(format!("unknown ability: {c}"));
                }
                q.append_pair("c", c);
            }
            if self.newest {
                q.append_pair("o", "newest");
            }
        }
        Ok(url)
    }
}

/// Bounds what one page can hand to the frontend.
const MAX_MODELS: usize = 500;
const MAX_TAGS: usize = 1000;
const DESC_CAP: usize = 500;
const CACHE_TTL: Duration = Duration::from_secs(600);
const MAX_CACHED_PAGES: usize = 100;
const MAX_PAGE_BYTES: usize = 4 * 1024 * 1024;

type Cache<T> = Lazy<Mutex<HashMap<String, (Instant, T)>>>;
static PAGES: Cache<OllamaPage> = Lazy::new(Default::default);
static TAGS: Cache<Vec<OllamaTag>> = Lazy::new(Default::default);

#[allow(clippy::expect_used, reason = "the selector is part of the source")]
fn selector(css: &'static str) -> Selector {
    Selector::parse(css).expect("valid selector")
}

static CARD_SEL: Lazy<Selector> = Lazy::new(|| selector("li"));
static LINK_SEL: Lazy<Selector> = Lazy::new(|| selector("a[href]"));
static NAME_SEL: Lazy<Selector> = Lazy::new(|| selector("h2"));
static DESC_SEL: Lazy<Selector> = Lazy::new(|| selector("p"));
/// Abilities and sizes are drawn as the same kind of chip.
static CHIP_SEL: Lazy<Selector> = Lazy::new(|| selector("span.rounded-md"));
static PULL_SEL: Lazy<Selector> = Lazy::new(|| selector(r#"span[title*="download"]"#));
static UPD_SEL: Lazy<Selector> = Lazy::new(|| selector(r#"span[title^="Updated"]"#));
static SPAN_SEL: Lazy<Selector> = Lazy::new(|| selector("span"));
static FILTER_SEL: Lazy<Selector> = Lazy::new(|| selector(r#"input[name="c"]"#));
static MORE_SEL: Lazy<Selector> = Lazy::new(|| selector("[hx-get]"));
static ROW_SEL: Lazy<Selector> = Lazy::new(|| selector("div.group"));
static COMMAND_SEL: Lazy<Selector> = Lazy::new(|| selector("input.command"));
static CELL_SEL: Lazy<Selector> = Lazy::new(|| selector(".col-span-2"));
static DATE_SEL: Lazy<Selector> = Lazy::new(|| selector("div.text-xs"));

/// One page of ollama.com's search.
pub async fn search(query: OllamaQuery) -> Result<OllamaPage, String> {
    let url = query.url()?;
    let page: OllamaPage = cached(&PAGES, url, Job::OllamaLibrary, query.page > 1).await?;
    // A first page without any model and without the filter row is a page we
    // no longer understand, not an empty result.
    if page.models.is_empty() && page.filters.is_empty() && query.page <= 1 {
        return Err("ollama.com changed its search page, so FrogLips can't read it".into());
    }
    Ok(page)
}

/// Every version of `model` that can be downloaded.
pub async fn tags(model: &str) -> Result<Vec<OllamaTag>, String> {
    let list: Vec<OllamaTag> = cached(&TAGS, tags_url(model)?, Job::OllamaTags, false).await?;
    if list.is_empty() {
        return Err(format!("ollama.com lists no versions of {model}"));
    }
    Ok(list)
}

fn tags_url(model: &str) -> Result<url::Url, String> {
    let ok = |s: &str| {
        s.starts_with(|c: char| c.is_ascii_alphanumeric())
            && s.len() <= 128
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && !s.contains("..")
    };
    let path = match model.split_once('/') {
        Some((user, name)) if ok(user) && ok(name) => format!("{user}/{name}"),
        None if ok(model) => format!("library/{model}"),
        _ => return Err(format!("not an Ollama model name: {model}")),
    };
    url::Url::parse(&format!("https://ollama.com/{path}/tags")).map_err(|e| e.to_string())
}

async fn cached<T: Clone + DeserializeOwned>(
    cache: &Cache<T>,
    url: url::Url,
    job: Job,
    partial: bool,
) -> Result<T, String> {
    let key = url.to_string();
    {
        let mut c = cache.lock();
        c.retain(|_, (when, _)| when.elapsed() < CACHE_TTL);
        if let Some((_, hit)) = c.get(&key) {
            return Ok(hit.clone());
        }
    }
    let html = fetch_html(url, partial).await?;
    let parsed = parse_helper::parse(job, html)
        .await
        .map_err(|e| format!("ollama.com page: {e}"))?;
    let value: T =
        serde_json::from_slice(&parsed.bytes).map_err(|e| format!("ollama.com page: {e}"))?;
    let mut c = cache.lock();
    if c.len() >= MAX_CACHED_PAGES {
        c.clear();
    }
    c.insert(key, (Instant::now(), value.clone()));
    Ok(value)
}

/// `partial` asks for the bare list the site loads when you scroll down; a
/// plain request for page 2 gets page 1 again.
async fn fetch_html(url: url::Url, partial: bool) -> Result<Vec<u8>, String> {
    let host = url.host_str().unwrap_or("").to_string();
    let port = url.port_or_known_default().unwrap_or(443);
    let route = net::route_to(&host, port, Reach::Public)
        .await
        .map_err(|e| e.to_string())?;
    let client =
        net::pinned_client(&host, &route, Duration::from_secs(15)).map_err(|e| e.to_string())?;
    let mut req = client.get(url);
    if partial {
        req = req.header("HX-Request", "true");
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("couldn't reach ollama.com: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("ollama.com returned HTTP {}", status.as_u16()));
    }
    net::read_limited(resp, MAX_PAGE_BYTES)
        .await
        .map_err(|e| format!("ollama.com: {e}"))
}

/// Reads a search page. Runs in the parser child.
pub fn parse_search(html: &str) -> OllamaPage {
    let doc = Html::parse_document(html);
    let attr = |sel: &Selector, name: &str| -> Vec<String> {
        doc.select(sel)
            .filter_map(|el| el.value().attr(name))
            .map(str::to_string)
            .collect()
    };
    OllamaPage {
        models: doc
            .select(&CARD_SEL)
            .filter_map(parse_card)
            .take(MAX_MODELS)
            .collect(),
        next: attr(&MORE_SEL, "hx-get").iter().find_map(|u| {
            let (_, rest) = u.split_once("page=")?;
            rest.split('&').next()?.parse().ok()
        }),
        filters: attr(&FILTER_SEL, "value")
            .into_iter()
            .filter(|v| !v.is_empty())
            .take(30)
            .collect(),
    }
}

/// Reads a model's version page. Runs in the parser child.
pub fn parse_tags(html: &str) -> Vec<OllamaTag> {
    let doc = Html::parse_document(html);
    doc.select(&ROW_SEL)
        .filter_map(|row| {
            let name = row.select(&COMMAND_SEL).next()?.value().attr("value")?;
            if !is_model_name(name) {
                return None;
            }
            let mut cells = row.select(&CELL_SEL).map(collect_text);
            let mut cell = || cells.next().unwrap_or_default();
            Some(OllamaTag {
                name: name.to_string(),
                size: cell(),
                context: cell(),
                input: cell(),
                updated: row
                    .select(&DATE_SEL)
                    .last()
                    .map(collect_text)
                    .and_then(|t| Some(t.rsplit_once('·')?.1.trim().to_string()))
                    .unwrap_or_default(),
            })
        })
        .take(MAX_TAGS)
        .collect()
}

fn is_model_name(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.len() <= 256
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-:/".contains(&b))
        && !s.contains("..")
}

/// `7b`, `e4b`, `8x7b`, `137m` — not `tools`.
fn is_size(chip: &str) -> bool {
    chip.strip_prefix('e')
        .unwrap_or(chip)
        .starts_with(|c: char| c.is_ascii_digit())
}

fn parse_card(card: ElementRef<'_>) -> Option<OllamaLibraryEntry> {
    card.select(&NAME_SEL).next()?;
    let path = card.select(&LINK_SEL).next()?.value().attr("href")?;
    let path = path.strip_prefix('/')?;
    let name = path.strip_prefix("library/").unwrap_or(path);
    if !is_model_name(name) {
        return None;
    }
    let first = |sel: &Selector| card.select(sel).next();
    let (sizes, capabilities) = card
        .select(&CHIP_SEL)
        .map(|el| collect_text(el).to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .partition(|s| is_size(s));
    Some(OllamaLibraryEntry {
        name: name.to_string(),
        description: first(&DESC_SEL)
            .map(|el| trim_to(&collect_text(el), DESC_CAP))
            .unwrap_or_default(),
        capabilities,
        sizes,
        pulls: first(&PULL_SEL)
            .and_then(|el| el.value().attr("title"))
            .map(parse_count)
            .unwrap_or(0),
        tag_count: card
            .select(&SPAN_SEL)
            .map(collect_text)
            .find_map(|t| {
                Some(parse_count(
                    t.strip_suffix("tags").or(t.strip_suffix("tag"))?,
                ))
            })
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(0),
        updated_relative: first(&UPD_SEL)
            .and_then(|el| el.value().attr("title"))
            .and_then(|t| t.strip_prefix("Updated"))
            .map(|t| t.trim().to_string())
            .unwrap_or_default(),
    })
}

/// Recursively pull text content, collapsing whitespace.
fn collect_text(el: ElementRef<'_>) -> String {
    let raw: String = el.text().collect::<Vec<_>>().concat();
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
            }
            prev_space = true;
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

fn trim_to(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// `8,498,290 downloads` → 8498290. 0 when there is no number.
fn parse_count(s: &str) -> u64 {
    let digits: String = s
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == ',')
        .filter(|c| *c != ',')
        .collect();
    digits.parse().unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Cut down from the live page of 2026-12-25; same tags and classes.
    const SEARCH: &str = r##"<!doctype html><html><body>
<label><input hx-get="/search" type="radio" name="c" value="" checked>Any</label>
<label><input hx-get="/search" type="radio" name="c" value="local">Local</label>
<label><input hx-get="/search" type="radio" name="c" value="tools">Tools</label>
<ul>
<li class="border-t"> <a href="/library/qwen3.6" class="group grid"> <div>
<h2 class="truncate" title="qwen3.6"> <span >qwen3.6</span> </h2>
<span class="flex-none tabular-nums" title="Updated October 30, 2026">1mo</span> </div>
<div><span class="inline-flex items-center rounded-md bg-indigo-50">vision</span><span class="inline-flex rounded-md bg-indigo-50">tools</span></div>
<p class="mt-1 line-clamp-2">Qwen3.6 delivers substantial upgrades &#34;in agentic coding&#34;.</p>
<div> <span class="tabular-nums" title="8,498,290 downloads"><svg></svg><span >8.5M</span></span>
<span class="tabular-nums"><svg></svg><span >35 tags</span></span>
<span class="inline-flex rounded-md bg-[#ddf4ff]">27b</span> <span class="rounded-md">e4b</span> </div> </a> </li>
<li> <a href="/someone/muse-glimmer-30b-tuned" class="group grid"> <div>
<h2 title="muse"> <span >someone/muse-glimmer-30b-tuned</span> </h2></div>
<p>Community model</p><div><span title="1 download"><span>1</span></span></div></a></li>
<li> <a href="/library/deepseek-v4.1-flash" class="group grid"> <h2><span>deepseek-v4.1-flash</span></h2>
<div><span class="rounded-md bg-cyan-50">cloud</span></div><p>Cloud</p>
<span title="Context window"><span>1M</span></span><span title="Medium usage"><span>$</span></span></a></li>
<li><a href="/pricing">Pricing</a></li>
<li><a href="//evil.example/x"><h2>x</h2></a></li>
</ul><div hx-get="/search?page=2&amp;q=qwen"></div></body></html>"##;

    #[test]
    fn reads_the_search_page() {
        let page = parse_search(SEARCH);
        assert_eq!(page.next, Some(2));
        assert_eq!(page.filters, ["local", "tools"]);
        let names: Vec<_> = page.models.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "qwen3.6",
                "someone/muse-glimmer-30b-tuned",
                "deepseek-v4.1-flash"
            ]
        );
        assert_eq!(
            page.models[0],
            OllamaLibraryEntry {
                name: "qwen3.6".into(),
                description: "Qwen3.6 delivers substantial upgrades \"in agentic coding\".".into(),
                capabilities: vec!["vision".into(), "tools".into()],
                sizes: vec!["27b".into(), "e4b".into()],
                pulls: 8_498_290,
                tag_count: 35,
                updated_relative: "October 30, 2026".into(),
            }
        );
        assert_eq!((page.models[1].pulls, page.models[1].tag_count), (1, 0));
        assert_eq!(page.models[2].capabilities, ["cloud"]);
        assert!(page.models[2].sizes.is_empty());
    }

    #[test]
    fn reads_the_version_page() {
        let html = r##"<div class="group px-4 py-3"><a href="/library/gpt-oss:20b" class="md:hidden group">
<span class="group-hover:underline">gpt-oss:20b</span></a><div class="hidden md:flex"><div class="grid grid-cols-12">
<span class="col-span-6 group"><a href="/library/gpt-oss:20b">gpt-oss:20b</a><input class="command hidden" value="gpt-oss:20b" /></span>
<p class="col-span-2 text-neutral-500">14GB</p><p class="col-span-2">128K</p><div class="col-span-2"> Text </div></div>
<div class="flex text-neutral-500 text-xs items-center"><span class="font-mono">f38a</span>&nbsp;·&nbsp;2 months ago </div></div></div>
<div class="group px-4 py-3"><div><div><span class="col-span-6"><input class="command hidden" value="gpt-oss:20b-cloud" /></span>
<p class="col-span-2 flex"><span class="block"></span></p><p class="col-span-2">128K</p><div class="col-span-2">Text, Image</div></div>
<div class="text-xs"><span>87</span>&nbsp;·&nbsp;1 year ago</div></div></div>
<div class="group"><input class="command" value="--bad name"></div>"##;
        let tag = |name: &str, size: &str, input: &str, updated: &str| OllamaTag {
            name: name.into(),
            size: size.into(),
            context: "128K".into(),
            input: input.into(),
            updated: updated.into(),
        };
        assert_eq!(
            parse_tags(html),
            [
                tag("gpt-oss:20b", "14GB", "Text", "2 months ago"),
                tag("gpt-oss:20b-cloud", "", "Text, Image", "1 year ago"),
            ]
        );
    }

    #[test]
    fn other_pages_give_nothing() {
        for html in ["", "not html <<<>>>", "<li><h2>no link</h2></li>"] {
            assert_eq!(parse_search(html), OllamaPage::default());
            assert!(parse_tags(html).is_empty());
        }
    }

    #[test]
    fn long_descriptions_are_cut() {
        let html = format!(
            r#"<li><a href="/library/x"><h2>x</h2><p>{}</p></a></li>"#,
            "a".repeat(DESC_CAP + 50)
        );
        let d = &parse_search(&html).models[0].description;
        assert!(d.chars().count() == DESC_CAP + 1 && d.ends_with('…'));
    }

    #[test]
    fn a_query_becomes_the_sites_own_address() {
        let q: OllamaQuery = serde_json::from_value(serde_json::json!({
            "search": " qwen & co ", "capabilities": ["tools", "vision"], "newest": true, "page": 2,
        }))
        .unwrap();
        assert_eq!(
            q.url().unwrap().as_str(),
            "https://ollama.com/search?page=2&q=qwen+%26+co&c=tools&c=vision&o=newest"
        );
        assert_eq!(OllamaQuery::default().url().unwrap().path(), "/search");
        let bad = OllamaQuery {
            capabilities: vec!["a&b".into()],
            ..Default::default()
        };
        assert!(bad.url().is_err());
    }

    #[test]
    fn only_model_names_reach_the_version_page() {
        let url = |m| tags_url(m).map(|u| u.to_string());
        assert_eq!(
            url("qwen3.6").unwrap(),
            "https://ollama.com/library/qwen3.6/tags"
        );
        assert_eq!(
            url("someone/Qwen4-tuned").unwrap(),
            "https://ollama.com/someone/Qwen4-tuned/tags"
        );
        for bad in ["", "../x", "a/b/c", "a?b", "x:1", "/x", "a/..", "-x"] {
            assert!(tags_url(bad).is_err(), "{bad}");
        }
    }

    /// `cargo test -- --ignored live_` tells whether the site still has the
    /// layout the parser knows.
    #[tokio::test]
    #[ignore = "needs the internet"]
    async fn live_ollama_pages_can_be_read() {
        let page = |q: OllamaQuery| async move {
            let html = fetch_html(q.url().unwrap(), q.page > 1).await.unwrap();
            parse_search(&String::from_utf8_lossy(&html))
        };
        let q = |page| OllamaQuery {
            search: "qwen".into(),
            capabilities: vec!["tools".into()],
            page,
            ..Default::default()
        };
        let one = page(q(1)).await;
        assert!(one.models.len() >= 10 && one.next == Some(2) && one.filters.len() >= 5);
        assert!(one
            .models
            .iter()
            .all(|m| m.capabilities.contains(&"tools".into())));
        assert!(one
            .models
            .iter()
            .any(|m| m.pulls > 1000 && m.tag_count > 1 && !m.sizes.is_empty()));
        assert!(one.models.iter().all(|m| !m.updated_relative.is_empty()));
        let two = page(q(2)).await;
        assert!(!two.models.is_empty() && two.models[0] != one.models[0]);
        let html = fetch_html(tags_url("gpt-oss").unwrap(), false)
            .await
            .unwrap();
        let tags = parse_tags(&String::from_utf8_lossy(&html));
        assert!(tags.iter().any(|t| t.name == "gpt-oss:20b"
            && t.size.ends_with("GB")
            && !t.context.is_empty()
            && t.updated.ends_with("ago")));
    }
}
