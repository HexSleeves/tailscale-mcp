mod api;
mod cli;
mod http;
mod inventory;
mod log;
mod tools;
use anyhow::{Context, Result, bail, ensure};
use api::Backend;
use rmcp::{
    ErrorData, ServerHandler, ServiceExt,
    model::*,
    service::{RequestContext, RoleServer},
};
use serde_json::{Value as V, json};
use std::{collections::HashMap, env, sync::Arc};

#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

type Req = RequestContext<RoleServer>;
type Rpc<T> = Result<T, ErrorData>;
const VERSION: &str = env!("CARGO_PKG_VERSION");
struct Contract {
    fields: Vec<String>,
    input: jsonschema::Validator,
    output: jsonschema::Validator,
}
#[derive(Clone)]
struct Server {
    backend: Arc<Backend>,
    log: Arc<log::Log>,
    tools: Arc<ListToolsResult>,
    contracts: Arc<HashMap<String, Contract>>,
}

impl Server {
    fn new() -> Result<Self> {
        let catalog = include_str!("tools.json");
        let specs: V = serde_json::from_str(catalog)?;
        let mut contracts = HashMap::new();
        for tool in specs["tools"].as_array().unwrap() {
            let compile =
                |schema: &V| jsonschema::validator_for(schema).map_err(|e| anyhow::anyhow!("{e}"));
            contracts.insert(
                tool["name"].as_str().unwrap().to_owned(),
                Contract {
                    fields: tool["inputSchema"]["properties"]
                        .as_object()
                        .unwrap()
                        .keys()
                        .cloned()
                        .collect(),
                    input: compile(&tool["inputSchema"])?,
                    output: compile(&tool["outputSchema"])?,
                },
            );
        }
        Ok(Self {
            backend: Arc::new(Backend::new()?),
            log: Arc::new(log::Log::new()?),
            tools: Arc::new(serde_json::from_str(catalog)?),
            contracts: Arc::new(contracts),
        })
    }
}
fn invalid(msg: impl ToString) -> ErrorData {
    ErrorData::invalid_params(msg.to_string(), None)
}
impl ServerHandler for Server {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .enable_prompts()
                .build(),
        )
        .with_server_info(Implementation::new("tailscale-mcp-server", VERSION))
    }
    async fn list_tools(&self, _: Option<PaginatedRequestParams>, _: Req) -> Rpc<ListToolsResult> {
        Ok((*self.tools).clone())
    }
    async fn call_tool(&self, r: CallToolRequestParams, ctx: Req) -> Rpc<CallToolResponse> {
        let c = self
            .contracts
            .get(r.name.as_ref())
            .ok_or_else(|| invalid("Unknown tool"))?;
        let mut args = r.arguments.unwrap_or_default();
        args.retain(|k, _| c.fields.contains(k));
        let mut a = V::Object(args);
        for key in [
            "deviceId",
            "webhookId",
            "keyId",
            "query",
            "tag",
            "os",
            "target",
        ] {
            if let Some(V::String(s)) = a.get_mut(key) {
                *s = s.trim().to_owned();
            }
        }
        for key in ["nameservers", "searchPaths", "routes", "tags"] {
            if let Some(V::Array(items)) = a.get_mut(key) {
                for item in items {
                    if let V::String(s) = item {
                        *s = s.trim().to_owned();
                    }
                }
            }
        }
        let run = async {
            if let Err(e) = c.input.validate(&a) {
                if let jsonschema::error::ValidationErrorKind::Required { property } = e.kind() {
                    bail!(
                        "Missing required argument at {}/{}",
                        e.instance_path(),
                        property.as_str().unwrap_or("unknown")
                    );
                }
                if e.instance_path().as_str().is_empty() {
                    bail!("Invalid arguments at schema {}", e.schema_path());
                }
                bail!("Invalid argument at {}", e.instance_path())
            }
            let value = self.backend.call(&r.name, &a).await?;
            ensure!(c.output.is_valid(&value), "Unexpected upstream result");
            Ok::<_, anyhow::Error>(value)
        };
        let result = tokio::select! {_ = ctx.ct.cancelled()=>Err(anyhow::anyhow!("Cancelled")),result=run=>result};
        self.log.tool(&r.name, result.is_ok());
        Ok(match result {
            Ok(v) => CallToolResult::structured(v),
            Err(e) => CallToolResult::error(vec![ContentBlock::text(e.to_string())]),
        }
        .into())
    }
    async fn list_resources(
        &self,
        _: Option<PaginatedRequestParams>,
        _: Req,
    ) -> Rpc<ListResourcesResult> {
        Ok(serde_json::from_str(include_str!("resources.json")).unwrap())
    }
    async fn list_resource_templates(
        &self,
        _: Option<PaginatedRequestParams>,
        _: Req,
    ) -> Rpc<ListResourceTemplatesResult> {
        Ok(serde_json::from_str(include_str!("resources-templates.json")).unwrap())
    }
    async fn read_resource(
        &self,
        r: ReadResourceRequestParams,
        _: Req,
    ) -> Rpc<ReadResourceResponse> {
        let uri = r.uri.as_str();
        let v = self
            .backend
            .resource(uri)
            .await
            .map_err(|e| ErrorData::internal_error(e.to_string(), None))?;
        let (mime, text) = if uri == "tailscale://acl/current" {
            (
                "application/hujson",
                v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string()),
            )
        } else {
            ("application/json", v.to_string())
        };
        Ok(serde_json::from_value::<ReadResourceResult>(
            json!({"contents":[{"uri":uri,"mimeType":mime,"text":text}]}),
        )
        .map_err(invalid)?
        .into())
    }
    async fn list_prompts(
        &self,
        _: Option<PaginatedRequestParams>,
        _: Req,
    ) -> Rpc<ListPromptsResult> {
        Ok(serde_json::from_str(include_str!("prompts.json")).unwrap())
    }
    async fn get_prompt(&self, r: GetPromptRequestParams, _: Req) -> Rpc<GetPromptResponse> {
        let args = V::Object(r.arguments.unwrap_or_default());
        let arg = |k: &str| args[k].as_str().unwrap_or("unspecified");
        let text = match r.name.as_str() {
            "diagnose_tailnet_connectivity" => format!(
                "Diagnose Tailscale connectivity using read-only tools only. Source: {}. Target: {}.",
                arg("sourceDevice"),
                arg("targetDevice")
            ),
            "review_acl_change" => format!(
                "Review this Tailscale ACL/policy change for correctness, least privilege, tests, SSH exposure, tag ownership, and device posture impact. Goal: {}.\n\n{}",
                arg("goal"),
                args["proposedPolicy"]
                    .as_str()
                    .ok_or_else(|| invalid("Missing proposedPolicy"))?
            ),
            _ => return Err(invalid("Unknown prompt")),
        };
        Ok(serde_json::from_value::<GetPromptResult>(
            json!({"messages":[{"role":"user","content":{"type":"text","text":text}}]}),
        )
        .map_err(invalid)?
        .into())
    }
}
static FILE_SETTINGS: std::sync::OnceLock<HashMap<String, String>> = std::sync::OnceLock::new();

fn load_settings() -> Result<HashMap<String, String>> {
    let explicit = env::var_os("DOTENV_CONFIG_PATH").filter(|s| !s.is_empty());
    let path = explicit
        .as_deref()
        .unwrap_or_else(|| std::ffi::OsStr::new(".env"));
    match std::fs::read_to_string(path) {
        Ok(contents) => parse_settings(&contents, explicit.is_some()),
        Err(e) if explicit.is_none() => {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!("Warning: cannot read optional .env file");
            }
            Ok(HashMap::new())
        }
        Err(_) => bail!("Cannot load environment file"),
    }
}

fn parse_settings(contents: &str, strict: bool) -> Result<HashMap<String, String>> {
    // Only a quote at the start of a value can open a multiline string.
    let entry = regex::Regex::new(
        r#"(?mx)
        \A (?:export[\x20\t]+)? ([\w.-]+) [\x20\t]* (?:=|:[\x20\t]+) [\x20\t]*
        (
            "(?:[^"\\]|\\.)*"
          | '(?:[^'\\]|\\.)*'
          | `[^`]*`
          | (?:[^"'`\#\s][^\#\r\n]*)?
        )
        [\x20\t]* (?:\#.*)? \r? $"#,
    )?;
    let mut settings = HashMap::new();
    let mut rest = contents.trim_start_matches('\u{feff}').trim_start();
    while !rest.is_empty() {
        if !rest.starts_with('#') {
            if let Some(m) = entry.captures(rest) {
                let raw = m[2].trim_end();
                let value = match raw.as_bytes().first() {
                    Some(b'"') => raw[1..raw.len() - 1]
                        .replace("\\n", "\n")
                        .replace("\\r", "\r"),
                    Some(b'\'' | b'`') => raw[1..raw.len() - 1].to_owned(),
                    _ if strict && raw.contains(char::is_whitespace) => {
                        bail!("Cannot load environment file")
                    }
                    _ => raw.to_owned(),
                };
                settings.insert(m[1].to_owned(), value);
                rest = rest[m[0].len()..].trim_start();
                continue;
            }
            ensure!(!strict, "Cannot load environment file");
            eprintln!("Warning: skipped malformed .env entry");
        }
        rest = rest
            .split_once('\n')
            .map_or("", |(_, tail)| tail.trim_start());
    }
    Ok(settings)
}

#[test]
fn dotenv_quotes_do_not_hide_following_settings() {
    let file =
        "\u{feff}MOTD=Don't panic\r\nTAILSCALE_TAILNET=chosen\nB=it's\nMULTI=\"a\nb\" # comment\n";
    let settings = parse_settings(file, false).unwrap();
    assert_eq!(
        parse_settings("KEY=old\nKEY=new", true).unwrap()["KEY"],
        "new"
    );
    assert_eq!(settings["MOTD"], "Don't panic");
    assert_eq!(settings["TAILSCALE_TAILNET"], "chosen");
    assert_eq!(settings["MULTI"], "a\nb");
    assert!(parse_settings("BROKEN='unterminated", true).is_err());
    assert_eq!(
        parse_settings("\u{feff}KEY=value", true).unwrap()["KEY"],
        "value"
    );
}

fn setting(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .or_else(|| FILE_SETTINGS.get()?.get(key).cloned())
        .unwrap_or_else(|| default.to_owned())
}
// Per-worker heaps can each retain a full inventory after a request.
fn default_workers(available: usize, configured: bool) -> Option<usize> {
    (!configured).then_some(available.min(2))
}

#[test]
fn limit_default_workers_but_leave_explicit_configuration_to_tokio() {
    assert_eq!(default_workers(1, false), Some(1));
    assert_eq!(default_workers(16, false), Some(2));
    assert_eq!(default_workers(16, true), None);
}

fn main() -> Result<()> {
    let mut runtime = tokio::runtime::Builder::new_multi_thread();
    let available = std::thread::available_parallelism().map_or(2, usize::from);
    if let Some(n) = default_workers(available, env::var_os("TOKIO_WORKER_THREADS").is_some()) {
        runtime.worker_threads(n);
    }
    runtime.enable_all().build()?.block_on(run())
}

async fn run() -> Result<()> {
    FILE_SETTINGS
        .set(load_settings()?)
        .map_err(|_| anyhow::anyhow!("Configuration already loaded"))?;
    let mut mode = setting("MCP_TRANSPORT", "stdio");
    let mut host = setting("MCP_HTTP_BIND_HOST", "127.0.0.1");
    let mut port = setting("MCP_HTTP_PORT", "3000");
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--healthcheck" => mode = "healthcheck".into(),
            "--stdio" => mode = "stdio".into(),
            "--http" => mode = "http".into(),
            "--host" => host = args.next().context("--host requires a value")?,
            "--port" => port = args.next().context("--port requires a value")?,
            "--help" | "-h" => {
                eprintln!(
                    "tailscale-mcp-server [--stdio | --healthcheck | --http --host 127.0.0.1 --port 3000]"
                );
                return Ok(());
            }
            _ => bail!("Unknown command line option"),
        }
    }
    if mode == "healthcheck" {
        return http::probe(&host, port.parse()?).await;
    }
    let server = Server::new()?;
    match mode.as_str() {
        "stdio" => {
            match server.serve(rmcp::transport::stdio()).await {
                Ok(running) => {
                    running.waiting().await?;
                }
                // Discovery probes can close stdin without starting a session.
                Err(rmcp::service::ServerInitializeError::ConnectionClosed(_)) => {}
                Err(error) => return Err(error.into()),
            }
        }
        "http" => http::serve(server, host, port.parse()?).await?,
        _ => bail!("Invalid MCP_TRANSPORT"),
    }
    Ok(())
}
