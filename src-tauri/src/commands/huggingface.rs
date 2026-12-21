//! Hugging Face catalog calls for the model browser. They run here so they use
//! the proxy and the webview needs no access to the internet.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::net::{self, SharedClient};

const HOST: &str = "huggingface.co";
/// A page of 100 models with full metadata is a few MiB.
const MAX_BODY: usize = 16 * 1024 * 1024;

static CLIENT: SharedClient = SharedClient::new(|b| {
    b.timeout(std::time::Duration::from_secs(30))
        .redirect(net::redirects_within(|h| h == HOST))
});

/// One page of the model list.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct HfModelQuery {
    search: String,
    /// Empty means the site's own order (trending).
    sort: String,
    task: Option<String>,
    /// Library and tag slugs; a model must carry all of them.
    filter: Vec<String>,
    /// Only models served by an inference provider right now.
    inference: bool,
    /// Include the file list and other details.
    full: bool,
    offset: u32,
    limit: u32,
}

#[derive(Serialize)]
pub struct HfModelPage {
    models: Vec<Value>,
    /// Size of the whole result, when the site reports it.
    total_count: Option<u64>,
}

impl HfModelQuery {
    fn url(&self) -> url::Url {
        let mut url = url::Url::parse("https://huggingface.co/api/models").expect("valid URL");
        {
            let mut q = url.query_pairs_mut();
            if !self.sort.is_empty() {
                q.append_pair("sort", &self.sort);
                q.append_pair("direction", "-1");
            }
            q.append_pair("limit", &self.limit.clamp(1, 100).to_string());
            if self.offset > 0 {
                q.append_pair("offset", &self.offset.to_string());
            }
            if !self.search.trim().is_empty() {
                q.append_pair("search", self.search.trim());
            }
            if let Some(task) = &self.task {
                q.append_pair("pipeline_tag", task);
            }
            if !self.filter.is_empty() {
                q.append_pair("filter", &self.filter.join(","));
            }
            if self.inference {
                q.append_pair("inference", "warm");
            }
            if self.full {
                q.append_pair("full", "true");
            }
        }
        url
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

#[tauri::command]
pub async fn hf_list_models(query: HfModelQuery) -> Result<HfModelPage, String> {
    let resp = get(query.url()).await?;
    let total_count = resp
        .headers()
        .get("x-total-count")
        .and_then(|v| v.to_str().ok()?.parse().ok());
    Ok(HfModelPage {
        models: json(resp).await?,
        total_count,
    })
}

/// Files at the top level of a model repo.
#[tauri::command]
pub async fn hf_repo_files(repo: String) -> Result<Vec<Value>, String> {
    json(get(repo_files_url(&repo)?).await?).await
}

fn repo_files_url(repo: &str) -> Result<url::Url, String> {
    super::validate_hf_repo(repo)?;
    url::Url::parse(&format!(
        "https://huggingface.co/api/models/{repo}/tree/main"
    ))
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_becomes_the_expected_request() {
        let q: HfModelQuery = serde_json::from_value(serde_json::json!({
            "search": " llama & co ", "sort": "downloads", "task": "text-generation",
            "filter": ["gguf", "mlx"], "inference": true, "offset": 100, "limit": 100,
        }))
        .unwrap();
        assert_eq!(
            q.url().as_str(),
            "https://huggingface.co/api/models?sort=downloads&direction=-1&limit=100&offset=100\
             &search=llama+%26+co&pipeline_tag=text-generation&filter=gguf%2Cmlx&inference=warm"
        );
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
        assert!(limit(5000).ends_with("limit=100"));
        assert!(limit(0).ends_with("limit=1"));
    }

    #[test]
    fn only_repo_ids_reach_the_files_route() {
        assert_eq!(
            repo_files_url("org/name.gguf").unwrap().as_str(),
            "https://huggingface.co/api/models/org/name.gguf/tree/main"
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
}
