//! A tiny HTTP server for tests, also usable as an HTTP proxy.

use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub struct FakeServer {
    pub port: u16,
    /// Every request received, head and body.
    pub seen: Arc<Mutex<Vec<String>>>,
}

impl FakeServer {
    /// Answer each request with whatever `reply` returns for its text.
    pub async fn start(reply: impl Fn(&str) -> Vec<u8> + Send + 'static) -> Self {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while let Ok(n) = s.read(&mut chunk).await {
                    buf.extend_from_slice(&chunk[..n]);
                    if n == 0 || complete(&buf) {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&buf).into_owned();
                log.lock().unwrap().push(text.clone());
                let _ = s.write_all(&reply(&text)).await;
            }
        });
        Self { port, seen }
    }

    /// Start one and make it this test's confirmed proxy.
    pub async fn as_proxy(reply: impl Fn(&str) -> Vec<u8> + Send + 'static) -> Self {
        let server = Self::start(reply).await;
        let url = format!("http://127.0.0.1:{}", server.port);
        super::set_proxy(Some(url.clone()));
        super::set_confirmed_proxy(Some(url));
        server
    }

    pub fn requests(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }
}

fn complete(buf: &[u8]) -> bool {
    let text = String::from_utf8_lossy(buf).to_ascii_lowercase();
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    let want = head
        .lines()
        .find_map(|l| l.strip_prefix("content-length:"))
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    body.len() >= want
}

/// A response that closes the connection. `head` is the status and any headers.
pub fn response(head: &str, body: &[u8]) -> Vec<u8> {
    let mut out = format!(
        "HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    out.extend_from_slice(body);
    out
}

/// A SOCKS5 proxy that records the names (or IPv4 addresses) it is asked for
/// and refuses them all.
pub async fn fake_socks() -> (String, Arc<Mutex<Vec<String>>>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("socks5h://{}", l.local_addr().unwrap());
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = asked.clone();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let mut hello = [0u8; 2];
            if s.read_exact(&mut hello).await.is_err() {
                continue;
            }
            let mut methods = vec![0u8; hello[1] as usize];
            let _ = s.read_exact(&mut methods).await;
            let _ = s.write_all(&[5, 0]).await;
            let mut head = [0u8; 5];
            if s.read_exact(&mut head).await.is_err() {
                continue;
            }
            let mut name = vec![0u8; head[4] as usize + 2];
            if head[3] == 3 && s.read_exact(&mut name).await.is_ok() {
                name.truncate(head[4] as usize);
                log.lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&name).into_owned());
            } else if head[3] == 1 {
                // IPv4: the first octet came with the head.
                let mut rest = [0u8; 5];
                let _ = s.read_exact(&mut rest).await;
                let ip = std::net::Ipv4Addr::new(head[4], rest[0], rest[1], rest[2]);
                log.lock().unwrap().push(ip.to_string());
            } else {
                log.lock().unwrap().push("an address".into());
            }
            let _ = s.write_all(&[5, 1, 0, 1, 0, 0, 0, 0, 0, 0]).await;
        }
    });
    (url, asked)
}
