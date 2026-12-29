use super::*;
use reqwest::{Client, Method, Url};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

#[derive(Default)]
struct DeviceLocks(std::sync::Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>);

impl DeviceLocks {
    fn for_device(&self, id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.0.lock().unwrap();
        if let Some(lock) = locks.get(id).and_then(std::sync::Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        locks.insert(id.to_owned(), Arc::downgrade(&lock));
        lock
    }
}

#[tokio::test]
async fn overlapping_device_writes_share_a_lock_only_for_the_same_id() {
    let locks = DeviceLocks::default();
    let first = locks.for_device("a").lock_owned().await;
    let other = locks.for_device("b");
    assert!(other.try_lock().is_ok());
    let second = locks.for_device("a");
    assert!(second.try_lock().is_err());
    drop(first);
    assert!(second.try_lock().is_ok());
}

#[derive(Debug)]
struct HttpFailure(reqwest::StatusCode, String);
impl std::fmt::Display for HttpFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Tailscale returned {}", self.0)?;
        if !self.1.is_empty() {
            write!(f, ": {}", self.1)?;
        }
        Ok(())
    }
}
impl std::error::Error for HttpFailure {}
pub(crate) fn failure_reason(error: &anyhow::Error) -> &'static str {
    match error.downcast_ref::<HttpFailure>().map(|e| e.0.as_u16()) {
        Some(401 | 403) => "permissionDenied",
        Some(404) => "unsupported",
        Some(429 | 500..=599) => "temporaryFailure",
        Some(_) => "requestFailed",
        None if error.is::<reqwest::Error>() => "temporaryFailure",
        None => "invalidResponse",
    }
}

pub struct Backend {
    writes: DeviceLocks,
    base: Url,
    client: Client,
    credentials: Credentials,
    pub tail: String,
    pub risk: u8,
    pub(crate) cli: String,
    pub(crate) deadline: Duration,
}
enum Credentials {
    Key(String),
    OAuth {
        id: String,
        secret: String,
        cache: Mutex<Option<(Instant, String)>>,
    },
}
pub fn segment(s: &str) -> Result<String> {
    ensure!(
        !s.trim().is_empty() && !matches!(s, "." | ".."),
        "Invalid identifier"
    );
    let mut u = Url::parse("https://localhost/")?;
    u.path_segments_mut().unwrap().push(s);
    Ok(u.path()[1..].to_owned())
}
fn duration(key: &str) -> Result<Duration> {
    let ms = setting(key, "30000").parse()?;
    ensure!((1..=2147483647).contains(&ms), "Invalid timeout");
    Ok(Duration::from_millis(ms))
}
impl Backend {
    pub async fn lock_device(&self, id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        self.writes.for_device(id).lock_owned().await
    }

    pub fn new() -> Result<Self> {
        let mut base = Url::parse(&setting(
            "TAILSCALE_API_BASE_URL",
            "https://api.tailscale.com",
        ))?;
        ensure!(
            base.scheme() == "https"
                || base.scheme() == "http"
                    && matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")),
            "Require HTTPS or loopback"
        );
        ensure!(
            base.query().is_none()
                && base.fragment().is_none()
                && base.username().is_empty()
                && base.password().is_none(),
            "Invalid API base URL"
        );
        base.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .extend(["api", "v2", ""]);
        let id = setting("TAILSCALE_OAUTH_CLIENT_ID", "");
        let secret = setting("TAILSCALE_OAUTH_CLIENT_SECRET", "");
        let credentials = match (id.is_empty(), secret.is_empty()) {
            (true, true) => {
                let key = setting("TAILSCALE_API_KEY", "");
                ensure!(
                    !key.is_empty(),
                    "Set TAILSCALE_API_KEY or OAuth credentials"
                );
                Credentials::Key(key)
            }
            (false, false) => Credentials::OAuth {
                id,
                secret,
                cache: Mutex::new(None),
            },
            _ => bail!("Both OAuth credentials are required"),
        };
        Ok(Self {
            writes: DeviceLocks::default(),
            base,
            credentials,
            client: Client::builder()
                .timeout(duration("TAILSCALE_HTTP_TIMEOUT_MS")?)
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            tail: format!("tailnet/{}", segment(&setting("TAILSCALE_TAILNET", "-"))?),
            risk: match setting("TAILSCALE_ALLOWED_TOOL_RISK", "read").as_str() {
                "read" => 0,
                "write" => 1,
                "admin" => 2,
                _ => bail!("Unknown tool risk"),
            },
            cli: setting("TAILSCALE_CLI_PATH", "tailscale"),
            deadline: duration("TAILSCALE_CLI_TIMEOUT_MS")?,
        })
    }
    async fn token(&self) -> Result<String> {
        match &self.credentials {
            Credentials::Key(key) => Ok(key.clone()),
            Credentials::OAuth { id, secret, cache } => {
                let mut slot = cache.lock().await;
                if let Some((until, key)) = &*slot
                    && *until > Instant::now()
                {
                    return Ok(key.clone());
                }
                let data: V = self
                    .client
                    .post(self.base.join("oauth/token")?)
                    .form(&[("client_id", id), ("client_secret", secret)])
                    .send()
                    .await
                    .context("OAuth request failed")?
                    .error_for_status()
                    .context("OAuth declined")?
                    .json()
                    .await
                    .context("Invalid OAuth response")?;
                let key = data["access_token"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .context("Missing access token")?
                    .to_owned();
                let secs = data["expires_in"].as_u64().unwrap_or(0).clamp(60, 86400) - 60;
                *slot = Some((Instant::now() + Duration::from_secs(secs), key.clone()));
                Ok(key)
            }
        }
    }
    pub async fn get(&self, path: &str) -> Result<V> {
        let result = self.request(Method::GET, path, V::Null).await?;
        ensure!(
            !result.is_null(),
            "Tailscale returned an empty read response"
        );
        Ok(result)
    }
    pub async fn post(&self, path: &str, value: V) -> Result<V> {
        self.request(Method::POST, path, value).await
    }
    pub async fn delete(&self, path: &str) -> Result<V> {
        self.request(Method::DELETE, path, V::Null).await
    }
    async fn request(&self, method: Method, path: &str, value: V) -> Result<V> {
        let token = self.token().await?;
        let mut request = self
            .client
            .request(method, self.base.join(path)?)
            .bearer_auth(&token);
        if path.ends_with("/acl") {
            request = request.header("Accept", "application/hujson")
        }
        request = match value {
            V::String(s) => request.header("Content-Type", "application/hujson").body(s),
            V::Null => request,
            v => request.json(&v),
        };
        let response = request.send().await.context("Tailscale request failed")?;
        let status = response.status();
        if !status.is_success() {
            let detail = response
                .json::<V>()
                .await
                .ok()
                .and_then(|v| {
                    v["message"]
                        .as_str()
                        .or_else(|| v["error"].as_str())
                        .map(|s| log::redact(s, Some(&token)))
                })
                .unwrap_or_default();
            return Err(HttpFailure(status, detail).into());
        }
        let text = response.text().await.context("Tailscale response failed")?;
        if text.is_empty() {
            return Ok(V::Null);
        }
        if path.ends_with("/acl") {
            return Ok(V::String(text));
        }
        serde_json::from_str(&text).context("Invalid Tailscale response")
    }
}
