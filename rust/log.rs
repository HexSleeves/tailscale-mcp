use super::*;
use std::{
    fs::{self, File},
    io::Write,
    path::Path,
};
pub struct Log {
    file: Option<File>,
    level: String,
}
impl Log {
    pub fn new() -> Result<Self> {
        let level = setting("LOG_LEVEL", "info");
        ensure!(
            matches!(level.as_str(), "debug" | "info" | "warn" | "error"),
            "Invalid log level"
        );
        let path = setting("MCP_SERVER_LOG_FILE", "");
        let file = if path.is_empty() {
            None
        } else {
            let p = Path::new(&path);
            if let Some(parent) = p.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(parent)?
            }
            Some(File::options().create(true).append(true).open(p)?)
        };
        Ok(Self { level, file })
    }
    pub fn tool(&self, name: &str, success: bool) {
        if success && self.level != "debug" {
            return;
        }
        let event = json!({"ts":jiff::Timestamp::now().to_string(),"level":if success{"debug"}else{"error"},"tool":name,"success":success});
        eprintln!("{event}");
        if let Some(mut file) = self.file.as_ref() {
            let _ = writeln!(file, "{event}");
        }
    }
}

pub fn redact(text: &str, secret: Option<&str>) -> String {
    use std::sync::LazyLock;
    static CREDENTIALS: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
        r#"(?i)tskey-[\w-]+|bearer\s+\S+|--auth-?key(?:=|\s+)\S+|"?\b(?:api_?key|auth_?key|access_?token|client_?secret|authorization)"?\s*[:=]\s*(?:"[^"]*"|bearer\s+\S+|\S+)"#
    ).unwrap()
    });
    let mut safe = CREDENTIALS
        .replace_all(text.trim(), "[REDACTED]")
        .into_owned();
    let mut secrets = [
        "TAILSCALE_API_KEY",
        "TAILSCALE_OAUTH_CLIENT_SECRET",
        "MCP_HTTP_BEARER_TOKEN",
    ]
    .into_iter()
    .map(|k| setting(k, ""))
    .chain(secret.map(str::to_owned))
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>();
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    for s in secrets {
        safe = safe.replace(&s, "[REDACTED]");
    }
    safe.chars().take(2048).collect()
}
