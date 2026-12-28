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
        let file = if let Some(path) = env::var_os("MCP_SERVER_LOG_FILE") {
            let p = Path::new(&path);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent)?
            }
            Some(File::options().create(true).append(true).open(p)?)
        } else {
            None
        };
        Ok(Self { level, file })
    }
    pub fn tool(&self, name: &str, success: bool) {
        if success && self.level != "debug" {
            return;
        }
        let event = json!({"ts":chrono::Utc::now().to_rfc3339(),"level":if success{"debug"}else{"error"},"tool":name,"success":success});
        eprintln!("{event}");
        if let Some(mut file) = self.file.as_ref() {
            let _ = writeln!(file, "{event}");
        }
    }
}
