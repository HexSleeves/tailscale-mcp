use axum::{Json, Router, extract::Request};
use serde_json::{Value as V, json};
use std::{
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
};

async fn fixture(
    req: Request,
    observed: Arc<Mutex<Vec<String>>>,
) -> (axum::http::StatusCode, Json<V>) {
    let path = req.uri().path().strip_prefix("/proxy").unwrap().to_owned();
    let query = req.uri().query().unwrap_or_default().to_owned();
    let method = req.method().clone();
    if path != "/api/v2/oauth/token" {
        assert_eq!(req.headers()["authorization"], "Bearer fixture-token")
    }
    let body = axum::body::to_bytes(req.into_body(), 4096).await.unwrap();
    observed.lock().unwrap().push(format!(
        "{method} {path} {}",
        String::from_utf8_lossy(&body)
    ));
    let device = json!({"id":"a","name":"web","nodeId":"n1","isExternal":false,"tags":[null,42,"tag:web"],"connectedToControl":false,"expires":"2000-01-01T00:00:00Z"});
    if path.ends_with("/logging/configuration") && query.contains("event=") {
        assert!(query.contains("event=TAILNET.ENABLE.FILE_SHARING"));
        assert!(query.contains("event=TAILNET.DISABLE.FILE_SHARING"));
        if path.contains("/limited/") {
            return (
                axum::http::StatusCode::FORBIDDEN,
                Json(json!({"message":"sensitive"})),
            );
        }
        let at = (jiff::Timestamp::now() - jiff::SignedDuration::from_mins(1)).to_string();
        return (
            axum::http::StatusCode::OK,
            Json(
                json!({"logs":[{"eventTime":at,"action":"DISABLE","target":{"type":"TAILNET","property":"FILE_SHARING"},"actor":"private"}]}),
            ),
        );
    }
    if path.ends_with("/acl/validate") && body.as_ref() == b"invalid" {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(
                json!({"message":"line 3: undefined tag. Bearer fixture-token Authorization: Bearer unknown.token.value"}),
            ),
        );
    }
    (
        axum::http::StatusCode::OK,
        Json(match path.as_str() {
            "/api/v2/organizations/-/tailnets" if query == "cursor=a%2Bb%26c" => {
                json!({"tailnets":[{"id":"T123CNTRL","displayName":"Verified","orgId":"o2CNTRL"}]})
            }
            "/api/v2/organizations/-/tailnets" => {
                json!({"tailnets":[{"id":"T456CNTRL","displayName":"Unrelated"}],"cursor":"a+b&c"})
            }
            "/api/v2/tailnet/-/dns/nameservers" => V::Null,
            "/api/v2/tailnet/-/dns/configuration" => {
                json!({"preferences":{"magicDNS":false},"searchPaths":[]})
            }
            "/api/v2/tailnet/limited/devices" => json!({"devices":[device]}),
            "/api/v2/tailnet/shared/devices" => {
                json!({"devices":[{"id":"a","nodeId":"n1","isExternal":true}]})
            }
            "/api/v2/tailnet/T123CNTRL/devices" => json!({"devices":[]}),
            "/api/v2/tailnet/limited/settings" | "/api/v2/tailnet/limited/dns/configuration" => {
                V::Null
            }
            "/api/v2/tailnet/limited/dns/preferences" => json!({"magicDNS":true}),
            "/api/v2/tailnet/-/settings" => {
                json!({"name":null,"organization":3,"fileSharing":false})
            }
            "/api/v2/device/b/routes" => json!({"enabledRoutes":null}),
            "/api/v2/oauth/token" => json!({"access_token":"fixture-token","expires_in":3600}),
            "/api/v2/tailnet/-/devices" => {
                json!({"devices":[device,{"id":null,"ID":"b","name":null,"HostName":"db","connectedToControl":null,"online":true,"tags":[null,"tag:db"],"expires":123}]})
            }
            "/api/v2/tailnet/-/acl/validate" if body.as_ref() == b"failed" => {
                json!({"message":"test(s) failed","data":[{"errors":["expected deny"]}]})
            }
            "/api/v2/tailnet/-/acl/validate" if body.as_ref() == b"negative" => {
                json!({"valid":false})
            }
            "/api/v2/device/a" => device,
            "/api/v2/device/a/routes" => {
                json!({"enabledRoutes":["10.0.0.0/8"],"advertisedRoutes":["10.1.0.0/16"]})
            }
            "/api/v2/tailnet/-/logging/configuration" => {
                json!({"logs":[{"action":"UPDATE","eventTime":"2025-01-01T00:00:00Z","private":"omit"}]})
            }
            _ => json!({}),
        }),
    )
}

struct Client {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
    requests: Arc<Mutex<Vec<String>>>,
}
impl Client {
    async fn start(risk: &str) -> Self {
        Self::with_env(risk, &[]).await
    }
    async fn with_env(risk: &str, vars: &[(&str, &str)]) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/proxy", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let observed = requests.clone();
        let app = Router::new().fallback(move |req: Request| fixture(req, observed.clone()));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut server = Command::new(env!("CARGO_BIN_EXE_tailscale-mcp-server"));
        server.env_clear();
        #[cfg(windows)]
        server.env("SystemRoot", std::env::var_os("SystemRoot").unwrap());
        let mut child = server
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/tests"))
            .env("TAILSCALE_API_BASE_URL", url)
            .env("TAILSCALE_OAUTH_CLIENT_ID", "fixture")
            .env("TAILSCALE_OAUTH_CLIENT_SECRET", "fixture")
            .env("TAILSCALE_ALLOWED_TOOL_RISK", risk)
            .env(
                "TAILSCALE_CLI_PATH",
                concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixture-cli.sh"),
            )
            .env("MCP_SERVER_LOG_FILE", "")
            .envs(vars.iter().copied())
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        Self {
            child,
            lines,
            requests,
        }
    }
    async fn rpc(&mut self, m: &str, mut params: V) -> V {
        params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}});
        let req = json!({"jsonrpc":"2.0","id":1,"method":m,"params":params});
        self.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(format!("{req}\n").as_bytes())
            .await
            .unwrap();
        let line = tokio::time::timeout(Duration::from_secs(5), self.lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let r: V = serde_json::from_str(&line).unwrap();
        assert!(r["error"].is_null(), "{m} {r}");
        r["result"].clone()
    }
    async fn tool(&mut self, name: &str, args: V) -> V {
        let r = self
            .rpc("tools/call", json!({"name":name,"arguments":args}))
            .await;
        assert_ne!(r["isError"], true, "{name} {r}");
        r["structuredContent"].clone()
    }
    async fn denied(&mut self, name: &str, args: V) {
        assert_eq!(
            self.rpc("tools/call", json!({"name":name,"arguments":args}))
                .await["isError"],
            true,
            "{name}"
        )
    }
}

#[tokio::test]
async fn tool_discovery_and_device_inventory() {
    let mut c = Client::start("read").await;
    assert_eq!(
        c.rpc("tools/list", json!({})).await["tools"]
            .as_array()
            .unwrap()
            .len(),
        26
    );
    assert_eq!(
        c.tool("get_version_info", json!({})).await["version"],
        env!("CARGO_PKG_VERSION")
    );
    let db = c.tool("list_devices", json!({"online":true})).await;
    assert_eq!(db["devices"][0]["name"], "db");
    assert_eq!(db["devices"][0]["tags"], json!(["tag:db"]));
    let first = c.tool("list_devices", json!({"limit":1})).await;
    assert_eq!(first["nextOffset"], 1);
    assert_eq!(first["total"], 2);
    assert_eq!(
        c.tool("list_devices", json!({"query":"WEB","online":false}))
            .await["devices"][0]["id"],
        "a"
    );
    assert_eq!(c.tool("tailnet_health", json!({})).await["offline"], 1);
    assert_only_token_post(&c);
}

#[tokio::test]
async fn settings_availability_matches_the_resource() {
    let mut c = Client::start("read").await;
    let info = c.tool("get_tailnet_info", json!({})).await;
    let summary = &info["tailnet"];
    assert_eq!(summary["complete"], false);
    assert_eq!(summary["fileSharing"], false);
    assert_eq!(summary["magicDNS"], false);
    assert_eq!(summary["dns"]["searchPaths"], json!([]));
    assert!(summary.get("name").is_none() && summary.get("organization").is_none());
    assert_eq!(
        summary["unavailable"],
        json!(["name", "organization", "networkLockEnabled"])
    );
    let resource = c
        .rpc(
            "resources/read",
            json!({"uri":"tailscale://tailnet/summary"}),
        )
        .await;
    assert_eq!(
        resource["contents"][0]["uri"],
        "tailscale://tailnet/summary"
    );
    let data: V = serde_json::from_str(resource["contents"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(&data, summary);
    assert_only_token_post(&c);
}

#[tokio::test]
async fn preferences_survive_unavailable_settings_and_dns_configuration() {
    let mut c = Client::with_env("read", &[("TAILSCALE_TAILNET", "limited")]).await;
    let info = c.tool("get_tailnet_info", json!({})).await;
    let summary = &info["tailnet"];
    assert_eq!(summary["magicDNS"], true);
    assert!(summary.get("dns").is_none());
    assert_eq!(summary["unavailable"], json!(["settings"]));
    assert_eq!(summary["complete"], false);
    assert_eq!(summary["devices"][0]["id"], "a");
    assert_only_token_post(&c);
}

#[tokio::test]
async fn read_only_diagnostics() {
    let mut c = Client::start("read").await;
    c.denied("manage_dns", json!({"operation":"get_nameservers"}))
        .await;

    assert_eq!(
        c.tool("device_key_expiry", json!({})).await["keys"][0]["expired"],
        true
    );
    assert_eq!(
        c.tool("diagnose_device", json!({"deviceId":"a"})).await["pendingRoutes"][0],
        "10.1.0.0/16"
    );
    assert_eq!(
        c.tool("preview_device_tags", json!({"deviceId":"a","tags":[]}))
            .await["removed"][0],
        "tag:web"
    );
    let logs = c
        .tool(
            "configuration_history",
            json!({"start":"2025-01-01T00:00:00Z","end":"2025-01-02T00:00:00Z"}),
        )
        .await;
    assert_eq!(
        logs["events"][0],
        json!({"action":"UPDATE","eventTime":"2025-01-01T00:00:00Z"})
    );
    assert_only_token_post(&c);
}

#[tokio::test]
async fn resource_and_prompt_discovery() {
    let mut c = Client::start("read").await;
    assert_eq!(
        c.rpc("resources/list", json!({})).await["resources"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        c.rpc("resources/templates/list", json!({})).await["resourceTemplates"][0]["name"],
        "device"
    );
    for uri in [
        "tailscale://devices",
        "tailscale://devices/a",
        "tailscale://acl/current",
    ] {
        assert_eq!(
            c.rpc("resources/read", json!({"uri":uri})).await["contents"][0]["uri"],
            uri
        );
    }
    assert_eq!(
        c.rpc("prompts/list", json!({})).await["prompts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    for (name, field, value) in [
        (
            "diagnose_tailnet_connectivity",
            "sourceDevice",
            "edge-router",
        ),
        ("review_acl_change", "proposedPolicy", "example-policy"),
    ] {
        let prompt = c
            .rpc(
                "prompts/get",
                json!({"name":name,"arguments":{(field):value}}),
            )
            .await;
        assert!(
            prompt["messages"][0]["content"]["text"]
                .as_str()
                .unwrap()
                .contains(value)
        );
    }
    assert_only_token_post(&c);
}

fn assert_only_token_post(c: &Client) {
    let log = c.requests.lock().unwrap();
    let mut posts = log.iter().filter(|line| line.starts_with("POST"));
    assert!(
        posts
            .next()
            .is_some_and(|line| line.starts_with("POST /api/v2/oauth/token "))
    );
    assert!(posts.next().is_none());
}

#[tokio::test]
async fn audit_window_compares_instants_to_the_nanosecond() {
    let mut c = Client::start("read").await;
    let window = |end: &str| json!({"start":"2025-01-01T01:00:00.000000001+01:00", "end":end});
    for end in [
        "2025-01-01T00:00:00.000000002Z",
        "2025-01-02T00:00:00.000000001Z",
    ] {
        assert_eq!(
            c.tool("configuration_history", window(end)).await["total"],
            1
        );
    }
    for end in [
        "2025-01-01T00:00:00.000000001Z",
        "2025-01-02T00:00:00.000000002Z",
        "2025-01-01T00:00:00.0000000021Z",
    ] {
        c.denied("configuration_history", window(end)).await;
    }
    assert_eq!(
        c.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.starts_with("GET "))
            .count(),
        2
    );
}

#[tokio::test]
async fn rejected_writes_never_reach_tailscale() {
    let mut c = Client::start("read").await;
    c.denied(
        "device_action",
        json!({"action":"authorize","deviceId":"a"}),
    )
    .await;
    c.denied("connect_network", json!({})).await;
    assert!(c.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn policy_validation_never_updates_the_policy() {
    let mut c = Client::start("read").await;
    assert_eq!(
        c.tool(
            "validate_policy",
            json!({"policy":"{}","operation":"update"})
        )
        .await["valid"],
        true
    );
    assert_eq!(
        c.requests.lock().unwrap()[1],
        "POST /api/v2/tailnet/-/acl/validate {}"
    );
    assert_eq!(
        c.tool("validate_policy", json!({"policy":"failed"})).await["valid"],
        false
    );
    assert_eq!(
        c.tool("validate_policy", json!({"policy":"negative"}))
            .await["valid"],
        false
    );
    let error = c
        .rpc(
            "tools/call",
            json!({"name":"validate_policy","arguments":{"policy":"invalid"}}),
        )
        .await;
    let text = error["content"][0]["text"].as_str().unwrap();
    assert!(
        text.contains("undefined tag")
            && !text.contains("fixture-token")
            && !text.contains("unknown.token.value")
    );
}

#[tokio::test]
async fn missing_admin_payloads_never_reach_tailscale() {
    let mut admin = Client::start("admin").await;
    for (name, op) in [
        ("manage_dns", "set_nameservers"),
        ("manage_dns", "set_preferences"),
        ("manage_exit_nodes", "set"),
        ("manage_acl", "update"),
        ("manage_keys", "create"),
        ("manage_policy_file", "update"),
        ("manage_webhooks", "delete"),
    ] {
        admin.denied(name, json!({"operation":op})).await;
    }
    let missing = admin
        .rpc(
            "tools/call",
            json!({"name":"manage_policy_file","arguments":{"operation":"update"}}),
        )
        .await;
    assert!(
        missing["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("/policy"),
        "{missing}"
    );
    for operation in ["advertise", "stop_advertising"] {
        admin
            .denied(
                "manage_exit_nodes",
                json!({"operation":operation,"deviceId":"a"}),
            )
            .await;
    }
    assert!(admin.requests.lock().unwrap().is_empty());
}
#[tokio::test]
async fn route_and_exit_node_writes_keep_distinct_permissions_and_results() {
    let mut writer = Client::start("write").await;
    let exit = json!({"operation":"advertise","deviceId":"a","routes":["0.0.0.0/0"]});
    writer.denied("manage_exit_nodes", exit.clone()).await;
    assert!(writer.requests.lock().unwrap().is_empty());
    let routes = writer
        .tool(
            "manage_routes",
            json!({"action":"disable","deviceId":"a","routes":["10.0.0.0/8"]}),
        )
        .await;
    assert_eq!(routes, json!({"message":"Updated routes for a"}));
    assert_eq!(
        writer.requests.lock().unwrap().last().unwrap(),
        r#"POST /api/v2/device/a/routes {"routes":[]}"#
    );

    let mut admin = Client::start("admin").await;
    let result = admin.tool("manage_exit_nodes", exit).await;
    assert_eq!(result, json!({"data":{"message":"Updated routes for a"}}));
    assert_eq!(
        admin.requests.lock().unwrap().last().unwrap(),
        r#"POST /api/v2/device/a/routes {"routes":["10.0.0.0/8","0.0.0.0/0"]}"#
    );
}

#[tokio::test]
async fn admin_dispatch_and_explicit_values() {
    let mut c = Client::start("admin").await;
    c.tool(
        "manage_routes",
        json!({"action":"enable","deviceId":"b","routes":["10.0.0.0/8"]}),
    )
    .await;
    assert_eq!(
        c.requests.lock().unwrap().last().unwrap(),
        r#"POST /api/v2/device/b/routes {"routes":["10.0.0.0/8"]}"#
    );
    for (name, args, path) in [
        (
            "manage_device_tags",
            json!({"operation":"add_tags","deviceId":"a","tags":["tag:db"]}),
            r#"POST /api/v2/device/a/tags {"tags":["tag:web","tag:db"]}"#,
        ),
        (
            "manage_dns",
            json!({"operation":"set_preferences","magicDNS":false}),
            r#"POST /api/v2/tailnet/-/dns/preferences {"magicDNS":false}"#,
        ),
        (
            "manage_device_tags",
            json!({"operation":"set_tags","deviceId":"a","tags":[]}),
            r#"POST /api/v2/device/a/tags {"tags":[]}"#,
        ),
        (
            "manage_webhooks",
            json!({"operation":"test","webhookId":"abc"}),
            "POST /api/v2/webhooks/abc/test ",
        ),
        (
            "manage_keys",
            json!({"operation":"delete","keyId":"key"}),
            "DELETE /api/v2/tailnet/-/keys/key ",
        ),
        (
            "manage_acl",
            json!({"operation":"validate","aclConfig":{}}),
            "POST /api/v2/tailnet/-/acl/validate {}",
        ),
        (
            "manage_policy_file",
            json!({"operation":"update","policy":"{}"}),
            "POST /api/v2/tailnet/-/acl {}",
        ),
        (
            "device_action",
            json!({"action":"delete","deviceId":"a"}),
            "DELETE /api/v2/device/a ",
        ),
        (
            "manage_routes",
            json!({"action":"enable","deviceId":"a","routes":["10.1.0.0/16"]}),
            r#"POST /api/v2/device/a/routes {"routes":["10.0.0.0/8","10.1.0.0/16"]}"#,
        ),
    ] {
        c.tool(name, args).await;
        assert_eq!(c.requests.lock().unwrap().last().unwrap(), path);
    }
}
#[cfg(unix)]
#[tokio::test]
async fn cli_dispatch() {
    let mut c = Client::start("admin").await;
    assert_eq!(
        c.tool("list_local_peers", json!({})).await["devices"][0]["name"],
        "peer"
    );
    assert_eq!(
        c.tool("get_network_status", json!({})).await["status"]["Peer"]["a"]["ID"],
        "a"
    );
    assert_eq!(
        c.tool("ping_peer", json!({"target":"peer"})).await["message"],
        "ping --c=4 --timeout=1s peer"
    );
    assert_eq!(c.tool("get_version", json!({})).await["message"], "version");
    assert_eq!(
        c.tool("manage_exit_nodes", json!({"operation":"clear"}))
            .await["data"]["message"],
        "set --exit-node="
    );
    assert_eq!(
        c.tool(
            "connect_network",
            json!({"acceptDNS":false,"acceptRoutes":true})
        )
        .await["message"],
        "Connected"
    );
    assert_eq!(
        c.tool("connect_network", json!({})).await["message"],
        "Connected"
    );
    assert_eq!(
        c.tool("disconnect_network", json!({})).await["message"],
        "down"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn cli_failures_preserve_limits_and_redact_arguments() {
    for (mode, deadline, expected) in [
        ("slow", "100", "timeout"),
        ("large", "3000", "16 MiB"),
        ("fail", "3000", "invalid hostname"),
    ] {
        let mut c = Client::with_env(
            "read",
            &[
                ("FIXTURE_MODE", mode),
                ("TAILSCALE_CLI_TIMEOUT_MS", deadline),
            ],
        )
        .await;
        let r = c
            .rpc("tools/call", json!({"name":"get_version","arguments":{}}))
            .await;
        assert_eq!(r["isError"], true);
        assert!(r["content"][0]["text"].as_str().unwrap().contains(expected));
    }
    let mut c = Client::with_env("admin", &[("FIXTURE_MODE", "fail")]).await;
    let r=c.rpc("tools/call",json!({"name":"connect_network","arguments":{"authKey":"sensitive-example","hostname":""}})).await;
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("invalid hostname") && !text.contains("sensitive-example"));
}

#[tokio::test]
async fn taildrop_updates_never_contact_upstream() {
    let mut c = Client::start("admin").await;
    for operation in ["enable", "disable"] {
        c.denied("manage_file_sharing", json!({"operation":operation}))
            .await;
    }
    assert!(c.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn explicit_id_allows_rest_only_organization_lookup() {
    let mut c = Client::with_env(
        "read",
        &[
            ("TAILSCALE_TAILNET", "T123CNTRL"),
            ("TAILSCALE_CLI_PATH", "missing-cli-fixture"),
        ],
    )
    .await;
    let info = c.tool("get_tailnet_info", json!({})).await;
    let t = &info["tailnet"];
    assert_eq!(t["organizationId"], "o2CNTRL");
    assert_eq!(t["name"], "Verified");
    assert_eq!(t["sources"]["networkLockEnabled"], "unavailable");
    assert_eq!(t["sources"]["fileSharingAvailable"], "unavailable");
    assert_only_token_post(&c);
}

#[cfg(unix)]
#[tokio::test]
async fn combine_only_verified_members_and_distinguish_policy_from_capability() {
    let mut c = Client::with_env("read", &[("FIXTURE_MODE", "member")]).await;
    let info = c.tool("get_tailnet_info", json!({})).await;
    let t = &info["tailnet"];
    assert_eq!(t["id"], "T123CNTRL");
    assert_eq!(t["name"], "Verified");
    assert_eq!(t["organizationId"], "o2CNTRL");
    assert!(t.get("organization").is_none());
    assert_eq!(t["magicDNS"], false);
    assert_eq!(t["sources"]["magicDNS"], "rest");
    assert_eq!(t["networkLockEnabled"], false);
    assert_eq!(t["sources"]["networkLockEnabled"], "cli");
    assert_eq!(t["fileSharingAvailable"], true);
    assert_eq!(t["fileSharingPolicyEnabled"], false);
    assert!(!info.to_string().contains("private-fixture"));
    let sharing = c
        .tool("manage_file_sharing", json!({"operation":"get_status"}))
        .await;
    assert_eq!(sharing["data"]["fileSharingAvailable"], true);
    assert_eq!(sharing["data"]["fileSharing"], false);
    assert_only_token_post(&c);
    let mut shared = Client::with_env(
        "read",
        &[("TAILSCALE_TAILNET", "shared"), ("FIXTURE_MODE", "member")],
    )
    .await;
    let info = shared.tool("get_tailnet_info", json!({})).await;
    let t = &info["tailnet"];
    for key in [
        "name",
        "id",
        "organizationId",
        "networkLockEnabled",
        "fileSharingAvailable",
    ] {
        assert!(t.get(key).is_none());
        assert_eq!(t["sources"][key], "unavailable");
    }
    assert!(
        !shared
            .requests
            .lock()
            .unwrap()
            .iter()
            .any(|line| line.contains("organizations/"))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn taildrop_reports_only_verified_peers_and_separate_audit_evidence() {
    let mut c = Client::with_env(
        "read",
        &[
            ("FIXTURE_MODE", "member"),
            ("TAILSCALE_ORGANIZATION_NAME", "Work"),
            ("TAILSCALE_LEGACY_ID", "legacy"),
        ],
    )
    .await;
    let info = c.tool("get_tailnet_info", json!({})).await;
    let t = &info["tailnet"];
    assert_eq!(
        t["identity"],
        json!({"tailnetId":"T123CNTRL","displayName":"Verified","organizationId":"o2CNTRL","organizationName":"Work","legacyId":"legacy","dnsSuffix":"example.ts.net"})
    );
    assert_eq!(t["sources"]["organization"], "configured");
    let status = c
        .tool("get_taildrop_status", json!({"offset":1,"limit":1}))
        .await;
    assert_eq!(
        status["destinations"],
        json!({"total":3,"eligible":1,"offline":1,"ownedByOtherUser":1,"nextOffset":2,"devices":[{"id":"n3","name":"phone","status":"offline"}]})
    );
    assert_eq!(status["canSendNow"], true);
    assert_eq!(status["administrativePolicy"]["enabled"], false);
    assert_eq!(status["administrativePolicy"]["source"], "audit");
    assert!(!status.to_string().contains("private"));
    let mut shared = Client::with_env(
        "read",
        &[("FIXTURE_MODE", "member"), ("TAILSCALE_TAILNET", "shared")],
    )
    .await;
    let t = shared.tool("get_taildrop_status", json!({})).await;
    assert!(t["destinations"].is_null() && t["canSendNow"].is_null());
    assert!(!t.to_string().contains("phone"));
    assert_only_token_post(&c);
}

#[tokio::test]
async fn denied_audit_and_absent_cli_remain_unknown() {
    let mut c = Client::with_env(
        "read",
        &[
            ("TAILSCALE_TAILNET", "limited"),
            ("TAILSCALE_CLI_PATH", "fixture-not-installed"),
        ],
    )
    .await;
    for args in [
        json!({"daysAgo":89,"lookbackDays":2}),
        json!({"limit":0}),
        json!({"offset":-1}),
        json!({"lookbackDays":8}),
    ] {
        c.denied("get_taildrop_status", args).await;
    }
    assert!(c.requests.lock().unwrap().is_empty());
    let t = c.tool("get_taildrop_status", json!({})).await;
    assert_eq!(t["administrativePolicy"]["reason"], "permissionDenied");
    assert!(
        t["administrativePolicy"]["enabled"].is_null()
            && t["localCapability"].is_null()
            && t["destinations"].is_null()
    );
    assert!(!t.to_string().contains("sensitive"));
    assert_only_token_post(&c);
}
