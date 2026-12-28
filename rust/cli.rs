use super::*;
use std::process::Stdio;
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

#[derive(Debug)]
pub struct Unavailable;
impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CLI unavailable")
    }
}
impl std::error::Error for Unavailable {}

impl Backend {
    pub async fn cli(&self, args: Vec<String>) -> Result<String> {
        let mut command = Command::new(&self.cli);
        for key in env::vars_os().map(|(k, _)| k) {
            if key.to_string_lossy().starts_with("TAILSCALE_")
                || key.to_string_lossy().starts_with("MCP_")
            {
                command.env_remove(key);
            }
        }
        let mut child = command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|err| match err.kind() {
                std::io::ErrorKind::NotFound => anyhow::Error::new(Unavailable),
                _ => anyhow::Error::new(err).context("Could not start Tailscale CLI"),
            })?;
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let collect = async move {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let (mut a, mut b) = ([0; 8192], [0; 8192]);
            let (mut read_out, mut read_err) = (true, true);
            while read_out || read_err {
                tokio::select! {
                    n = stdout.read(&mut a), if read_out => {
                        let n = n?;
                        read_out = n > 0;
                        out.extend_from_slice(&a[..n]);
                    }
                    n = stderr.read(&mut b), if read_err => {
                        let n = n?;
                        read_err = n > 0;
                        err.extend_from_slice(&b[..n]);
                    }
                }
                ensure!(
                    out.len() + err.len() <= 16 * 1024 * 1024,
                    "CLI exceeded the 16 MiB output limit"
                );
            }
            if !child.wait().await?.success() {
                let key = args.iter().find_map(|s| s.strip_prefix("--authkey="));
                let detail = log::redact(&String::from_utf8_lossy(&err), key);
                bail!(
                    "{}",
                    if detail.is_empty() {
                        "Tailscale CLI failed"
                    } else {
                        &detail
                    }
                );
            }
            Ok(String::from_utf8_lossy(&out).trim().to_owned())
        };
        timeout(self.deadline, collect)
            .await
            .context("CLI timeout")?
    }
}
