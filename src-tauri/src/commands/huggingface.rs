//! Hugging Face catalog calls for the model browser. They run here so they use
//! the proxy and the webview needs no access to the internet.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::net::{self, SharedClient};

const HOST: &str = "huggingface.co";
/// A page of 100 models with full metadata is a few MiB.
const MAX_BODY: usize = 16 * 1024 * 1024;

static CLIENT: SharedClient = SharedClient::new(|b| {
    b.timeout(Duration::from_secs(30))
        .redirect(net::redirects_within(|h| h == HOST))
});

/// The site's own filters. The same query lists models and counts them.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct HfModelQuery {
    search: String,
    /// User or organization that published the model.
    author: String,
    /// Empty means the site's own order (trending).
    sort: String,
    /// Smallest first; the site offers this for `num_parameters` only.
    ascending: bool,
    task: Option<String>,
    /// Library, language, license and other tags; a model must carry all.
    filter: Vec<String>,
    /// Apps that can run the model, e.g. `ollama`.
    apps: Vec<String>,
    providers: Vec<String>,
    /// `base`, `finetune`, `adapter`, `merge` or `quantized`.
    relation: Option<String>,
    /// Only models with (or without) terms to accept first.
    gated: Option<bool>,
    /// Size range, e.g. `6B` and `32B`.
    min_params: Option<String>,
    max_params: Option<String>,
    /// Only models served by an inference provider right now.
    inference: bool,
    /// Include the file list and other details.
    full: bool,
    /// Where the next page starts, from the page before it.
    cursor: Option<String>,
    limit: u32,
}

#[derive(Serialize)]
pub struct HfModelPage {
    models: Vec<Value>,
    /// Cursor of the next page; none on the last one.
    next: Option<String>,
}

/// What the model list needs to know about each model.
const DETAILS: [&str; 11] = [
    "downloads",
    "likes",
    "tags",
    "gated",
    "pipeline_tag",
    "library_name",
    "lastModified",
    "createdAt",
    "safetensors",
    "gguf",
    "inferenceProviderMapping",
];

impl HfModelQuery {
    fn url(&self) -> url::Url {
        let mut url = crate::fixed::fixed_url("https://huggingface.co/api/models");
        {
            let mut q = url.query_pairs_mut();
            if !self.sort.is_empty() {
                q.append_pair("sort", &self.sort);
                q.append_pair("direction", if self.ascending { "1" } else { "-1" });
            }
            q.append_pair("limit", &self.limit.clamp(1, 100).to_string());
            if let Some(cursor) = &self.cursor {
                q.append_pair("cursor", cursor);
            }
            if !self.filter.is_empty() {
                q.append_pair("filter", &self.filter.join(","));
            }
            if self.full {
                q.append_pair("full", "true");
            } else {
                for d in DETAILS {
                    q.append_pair("expand[]", d);
                }
            }
        }
        self.shared_filters(&mut url);
        url
    }

    /// The website's list, which is the only place that says how many models
    /// match.
    fn count_url(&self) -> url::Url {
        let mut url = crate::fixed::fixed_url("https://huggingface.co/models-json?withCount=true");
        if !self.filter.is_empty() {
            url.query_pairs_mut()
                .append_pair("other", &self.filter.join(","));
        }
        self.shared_filters(&mut url);
        url
    }

    /// Filters both addresses take under the same name.
    fn shared_filters(&self, url: &mut url::Url) {
        let mut q = url.query_pairs_mut();
        for (name, value) in [("search", &self.search), ("author", &self.author)] {
            if !value.trim().is_empty() {
                q.append_pair(name, value.trim());
            }
        }
        if let Some(task) = &self.task {
            q.append_pair("pipeline_tag", task);
        }
        for (name, list) in [
            ("apps", &self.apps),
            ("inference_provider", &self.providers),
        ] {
            for v in list {
                q.append_pair(name, v);
            }
        }
        if let Some(relation) = &self.relation {
            q.append_pair("base_model_relation", relation);
        }
        if let Some(gated) = self.gated {
            q.append_pair("gated", if gated { "true" } else { "false" });
        }
        let range: Vec<String> = [("min", &self.min_params), ("max", &self.max_params)]
            .into_iter()
            .filter_map(|(end, v)| Some(format!("{end}:{}", v.as_ref()?)))
            .collect();
        if !range.is_empty() {
            q.append_pair("num_parameters", &range.join(","));
        }
        if self.inference {
            q.append_pair("inference", "warm");
        }
    }
}

async fn get(url: url::Url) -> Result<reqwest::Response, String> {
    let resp = CLIENT
        .get()
        .map_err(|e| e.to_string())?
        .get(url)
        .send()
        .await
        .map_err(|e| format!("couldn't reach Hugging Face: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Hugging Face returned HTTP {}",
            resp.status().as_u16()
        ));
    }
    Ok(resp)
}

async fn json<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, String> {
    net::read_json_capped(resp, MAX_BODY)
        .await
        .map_err(|e| format!("Hugging Face: {e}"))
}

/// Cursor of the page after this one, from `Link: <…&cursor=…>; rel="next"`.
fn next_cursor(resp: &reqwest::Response) -> Option<String> {
    let link = resp.headers().get(reqwest::header::LINK)?.to_str().ok()?;
    cursor_in(link)
}

fn cursor_in(link: &str) -> Option<String> {
    link.split(", ").find_map(|part| {
        let (addr, rel) = part.trim().strip_prefix('<')?.split_once('>')?;
        if !rel.contains("next") {
            return None;
        }
        let url = url::Url::parse(addr).ok()?;
        let found = url.query_pairs().find(|(k, _)| k == "cursor")?.1;
        Some(found.into_owned())
    })
}

/// Replace the bulky per-format details with the few numbers the list shows.
fn slim(mut model: Value) -> Value {
    let Some(m) = model.as_object_mut() else {
        return model;
    };
    let weights = m.remove("safetensors").unwrap_or_default();
    let gguf = m.remove("gguf").unwrap_or_default();
    let providers = m.remove("inferenceProviderMapping").unwrap_or_default();
    if let Some(n) = gguf["total"].as_u64().or(weights["total"].as_u64()) {
        m.insert("numParameters".into(), n.into());
    }
    if let Some(n) = gguf["context_length"].as_u64() {
        m.insert("contextLength".into(), n.into());
    }
    let live: Vec<Value> = providers
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["status"] == "live")
        .map(|p| p["provider"].clone())
        .collect();
    m.insert("providers".into(), live.into());
    model
}

#[tauri::command]
pub async fn hf_list_models(query: HfModelQuery) -> Result<HfModelPage, String> {
    let resp = get(query.url()).await?;
    let next = next_cursor(&resp);
    let models: Vec<Value> = json(resp).await?;
    Ok(HfModelPage {
        models: if query.full {
            models
        } else {
            models.into_iter().map(slim).collect()
        },
        next,
    })
}

/// How many models match, when the site says so.
#[tauri::command]
pub async fn hf_count_models(query: HfModelQuery) -> Result<Option<u64>, String> {
    let page: Value = json(get(query.count_url()).await?).await?;
    Ok(page["numTotalItems"].as_u64())
}

/// One choice in a filter list.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct HfOption {
    id: String,
    label: String,
}

/// Every choice the site offers now, by filter.
#[derive(Serialize, Clone, Default)]
pub struct HfFilterOptions {
    tasks: Vec<HfOption>,
    libraries: Vec<HfOption>,
    apps: Vec<HfOption>,
    providers: Vec<HfOption>,
    languages: Vec<HfOption>,
    licenses: Vec<HfOption>,
    other: Vec<HfOption>,
}

static OPTIONS: Mutex<Option<(Instant, HfFilterOptions)>> = Mutex::new(None);
const OPTIONS_TTL: Duration = Duration::from_secs(3600);

/// The filter lists of huggingface.co/models. Apps and providers are only in
/// the page itself; when it can't be read those two come back empty.
#[tauri::command]
pub async fn hf_filter_options() -> Result<HfFilterOptions, String> {
    let known = OPTIONS.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some((when, o)) = known {
        if when.elapsed() < OPTIONS_TTL {
            return Ok(o);
        }
    }
    let (tags, page) = tokio::join!(
        async {
            json::<Value>(
                get(crate::fixed::fixed_url(
                    "https://huggingface.co/api/models-tags-by-type",
                ))
                .await?,
            )
            .await
        },
        async {
            let resp = get(crate::fixed::fixed_url("https://huggingface.co/models")).await?;
            net::read_limited(resp, MAX_BODY)
                .await
                .map_err(|e| e.to_string())
        },
    );
    let tags = tags?;
    let site = page
        .ok()
        .and_then(|b| page_filters(&String::from_utf8_lossy(&b)))
        .unwrap_or_default();
    let mut other = choices(&tags["other"]);
    other.extend(choices(&tags["deploy"]));
    other.extend(choices(&tags["region"]));
    let options = HfFilterOptions {
        tasks: choices(&tags["pipeline_tag"]),
        libraries: choices(&tags["library"]),
        apps: choices(&site["apps"]),
        providers: choices(&site["inference_provider"]),
        languages: choices(&tags["language"]),
        licenses: choices(&tags["license"]),
        other,
    };
    if !options.apps.is_empty() {
        *OPTIONS.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((Instant::now(), options.clone()));
    }
    Ok(options)
}

fn choices(list: &Value) -> Vec<HfOption> {
    let mut out: Vec<HfOption> = Vec::new();
    for v in list.as_array().into_iter().flatten() {
        if let Ok(o) = HfOption::deserialize(v) {
            if !out.iter().any(|x| x.id == o.id) {
                out.push(o);
            }
        }
    }
    out
}

/// The filter lists the models page hands to its own script, as JSON in an
/// attribute.
fn page_filters(html: &str) -> Option<Value> {
    let (_, rest) = html.split_once(r#"data-target="ModelList" data-props=""#)?;
    let (props, _) = rest.split_once('"')?;
    let json = props
        .replace("&quot;", "\"")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&amp;", "&");
    let mut v: Value = serde_json::from_str(&json).ok()?;
    Some(v["initialValues"]["tags"].take())
}

/// Every file of a model repo, folders included.
#[tauri::command]
pub async fn hf_repo_files(repo: String) -> Result<Vec<Value>, String> {
    let base = repo_files_url(&repo)?;
    let mut files: Vec<Value> = Vec::new();
    let mut url = base.clone();
    // The site answers with up to 1000 entries at a time.
    for _ in 0..10 {
        let resp = get(url).await?;
        let next = next_cursor(&resp);
        files.extend(json::<Vec<Value>>(resp).await?);
        let Some(cursor) = next else { break };
        url = base.clone();
        url.query_pairs_mut().append_pair("cursor", &cursor);
    }
    Ok(files)
}

fn repo_files_url(repo: &str) -> Result<url::Url, String> {
    super::validate_hf_repo(repo)?;
    url::Url::parse(&format!(
        "https://huggingface.co/api/models/{repo}/tree/main?recursive=true"
    ))
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_becomes_the_sites_own_requests() {
        let q: HfModelQuery = serde_json::from_value(serde_json::json!({
            "search": " llama & co ", "author": "Qwen", "sort": "num_parameters",
            "ascending": true, "task": "text-generation", "filter": ["gguf", "license:mit"],
            "apps": ["ollama", "lmstudio"], "providers": ["together"], "relation": "quantized",
            "gated": false, "min_params": "6B", "max_params": "32B", "inference": true,
            "cursor": "a=b", "limit": 100,
        }))
        .unwrap();
        let shared = "&search=llama+%26+co&author=Qwen&pipeline_tag=text-generation&apps=ollama\
                      &apps=lmstudio&inference_provider=together&base_model_relation=quantized\
                      &gated=false&num_parameters=min%3A6B%2Cmax%3A32B&inference=warm";
        let list = q.url().to_string();
        assert!(list.starts_with(
            "https://huggingface.co/api/models?sort=num_parameters&direction=1&limit=100\
             &cursor=a%3Db&filter=gguf%2Clicense%3Amit&expand%5B%5D=downloads&"
        ));
        assert!(list.ends_with(shared), "{list}");
        assert_eq!(
            q.count_url().to_string(),
            format!(
                "https://huggingface.co/models-json?withCount=true&other=gguf%2Clicense%3Amit{shared}"
            )
        );
        let plain = HfModelQuery {
            full: true,
            max_params: Some("3B".into()),
            ..Default::default()
        };
        assert_eq!(
            plain.url().as_str(),
            "https://huggingface.co/api/models?limit=1&full=true&num_parameters=max%3A3B"
        );
    }

    #[test]
    fn the_next_page_comes_from_the_link_header() {
        assert_eq!(
            cursor_in(r#"<https://huggingface.co/api/models?limit=1&cursor=eyI%3D>; rel="next""#)
                .as_deref(),
            Some("eyI=")
        );
        assert_eq!(cursor_in(r#"<https://x/?cursor=a>; rel="prev""#), None);
        assert_eq!(cursor_in("nonsense"), None);
    }

    #[test]
    fn a_model_keeps_only_what_the_list_shows() {
        let m = slim(serde_json::json!({
            "id": "a/b", "safetensors": {"total": 5}, "gguf": {"total": 7, "context_length": 9,
            "chat_template": "long"}, "inferenceProviderMapping": [
                {"provider": "together", "status": "live"}, {"provider": "x", "status": "staging"}],
        }));
        assert_eq!(
            m,
            serde_json::json!({"id": "a/b", "numParameters": 7, "contextLength": 9,
                "providers": ["together"]})
        );
        assert_eq!(
            slim(serde_json::json!({"id": "c"}))["providers"],
            serde_json::json!([])
        );
    }

    #[test]
    fn filter_lists_come_out_of_the_page() {
        let html = r#"<div data-target="ModelList" data-props="{&quot;initialValues&quot;:{&quot;tags&quot;:{&quot;apps&quot;:[{&quot;id&quot;:&quot;ollama&quot;,&quot;label&quot;:&quot;Ollama &amp;lt; &lt;3&quot;,&quot;type&quot;:&quot;apps&quot;},{&quot;id&quot;:&quot;ollama&quot;,&quot;label&quot;:&quot;again&quot;},{&quot;id&quot;:1}]}}}"></div>"#;
        let tags = page_filters(html).unwrap();
        assert_eq!(
            choices(&tags["apps"]),
            [HfOption {
                id: "ollama".into(),
                label: "Ollama &lt; <3".into()
            }]
        );
        assert!(choices(&tags["none"]).is_empty());
        assert!(page_filters("<html></html>").is_none());
    }

    #[test]
    fn limit_stays_in_range() {
        let limit = |n| {
            HfModelQuery {
                limit: n,
                ..Default::default()
            }
            .url()
            .to_string()
        };
        assert!(limit(5000).contains("?limit=100&"));
        assert!(limit(0).contains("?limit=1&"));
    }

    #[test]
    fn only_repo_ids_reach_the_files_route() {
        assert_eq!(
            repo_files_url("org/name.gguf").unwrap().as_str(),
            "https://huggingface.co/api/models/org/name.gguf/tree/main?recursive=true"
        );
        for bad in [
            "org",
            "org/../x",
            "org/name?x=1",
            "org/name/tree",
            "https://x/y",
        ] {
            assert!(repo_files_url(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    #[ignore = "needs the internet"]
    async fn live_hugging_face_answers_as_expected() {
        let q = |cursor| HfModelQuery {
            filter: vec!["gguf".into()],
            apps: vec!["ollama".into()],
            max_params: Some("32B".into()),
            limit: 3,
            cursor,
            ..Default::default()
        };
        let one = hf_list_models(q(None)).await.unwrap();
        assert!(one.models.len() == 3 && one.models[0]["numParameters"].is_u64());
        let two = hf_list_models(q(one.next)).await.unwrap();
        assert_ne!(one.models[0]["id"], two.models[0]["id"]);
        assert!(hf_count_models(q(None)).await.unwrap().unwrap() > 1000);
        let o = hf_filter_options().await.unwrap();
        for list in [&o.tasks, &o.libraries, &o.apps, &o.providers, &o.licenses] {
            assert!(list.len() > 5);
        }
        let files = hf_repo_files("unsloth/Qwen3-Coder-Next-GGUF".into())
            .await
            .unwrap();
        assert!(files
            .iter()
            .any(|f| f["path"].as_str().is_some_and(|p| p.contains('/'))));
    }
}
