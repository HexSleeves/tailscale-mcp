use super::*;
use reqwest::{Client, Method, Url};
use std::time::{Duration, Instant};
use tokio::{process::Command, sync::Mutex, time::timeout};

pub struct Backend {
    base: Url,
    client: Client,
    credentials: Credentials,
    pub tail: String,
    pub risk: u8,
    cli: String,
    deadline: Duration,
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
    pub fn new() -> Result<Self> {
        let base = Url::parse(&setting(
            "TAILSCALE_API_BASE_URL",
            "https://api.tailscale.com",
        ))?;
        ensure!(
            base.scheme() == "https"
                || base.scheme() == "http"
                    && matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")),
            "Require HTTPS or loopback"
        );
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
                    .post(self.base.join("/api/v2/oauth/token")?)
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
        self.request(Method::GET, path, V::Null).await
    }
    pub async fn post(&self, path: &str, value: V) -> Result<V> {
        self.request(Method::POST, path, value).await
    }
    pub async fn delete(&self, path: &str) -> Result<V> {
        self.request(Method::DELETE, path, V::Null).await
    }
    async fn request(&self, method: Method, path: &str, value: V) -> Result<V> {
        let mut request = self
            .client
            .request(method, self.base.join(&format!("/api/v2/{path}"))?)
            .bearer_auth(self.token().await?);
        if path.ends_with("/acl") {
            request = request.header("Accept", "application/hujson")
        }
        request = match value {
            V::String(s) => request.header("Content-Type", "application/hujson").body(s),
            V::Null => request,
            v => request.json(&v),
        };
        let response = request.send().await.context("Tailscale request failed")?;
        ensure!(
            response.status().is_success(),
            "Tailscale returned {}",
            response.status()
        );
        let text = response.text().await.context("Tailscale response failed")?;
        if text.is_empty() {
            return Ok(V::Null);
        }
        if path.ends_with("/acl") {
            return Ok(V::String(text));
        }
        serde_json::from_str(&text).context("Invalid Tailscale response")
    }
    pub async fn cli(&self, args: Vec<String>) -> Result<String> {
        let mut command = Command::new(&self.cli);
        for (key, _) in env::vars_os() {
            if key.to_string_lossy().starts_with("TAILSCALE_")
                || key.to_string_lossy().starts_with("MCP_")
            {
                command.env_remove(key);
            }
        }
        let out = timeout(
            self.deadline,
            command.args(args).kill_on_drop(true).output(),
        )
        .await
        .context("CLI timeout")?
        .context("CLI unavailable")?;
        ensure!(out.status.success(), "Tailscale CLI failed");
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    }
}
