use super::*;
use api::segment;
fn target(s: &str) -> Result<String> {
    ensure!(
        !s.is_empty()
            && !s.starts_with('-')
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c)),
        "Invalid target"
    );
    Ok(s.to_owned())
}
fn policy_valid(details: &V) -> bool {
    let no_errors = |item: &V| {
        item.is_object()
            && item
                .get("errors")
                .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty))
    };
    if !no_errors(details) || details.get("valid").is_some_and(|v| v != true) {
        return false;
    }
    let tests: &[V] = match details.get("data") {
        None => &[],
        Some(V::Array(items)) => items,
        _ => return false,
    };
    let mut has_warnings = false;
    for test in tests {
        if !no_errors(test) {
            return false;
        }
        if let Some(warnings) = test.get("warnings") {
            let Some(items) = warnings.as_array() else {
                return false;
            };
            has_warnings |= !items.is_empty();
        }
    }
    match details.get("message") {
        None => true,
        Some(V::String(message)) => message.is_empty() || (message == "warnings" && has_warnings),
        _ => false,
    }
}

#[test]
fn policy_messages_distinguish_warnings_from_failures() {
    let warnings = json!([{"warnings":["unused tag"]}]);
    assert!(policy_valid(&json!({"message":"warnings","data":warnings})));
    for verdict in [
        json!({"message":"warnings","data":[{}]}),
        json!({"message":"warnings","data":[{"warnings":true}]}),
        json!({"message":"test(s) failed","data":[{}]}),
        json!({"message":"test(s) failed","data":warnings}),
        json!({"valid":false,"message":"warnings","data":warnings}),
        json!({"message":"warnings","data":[{"warnings":["unused"],"errors":["denied"]}]}),
    ] {
        assert!(!policy_valid(&verdict), "{verdict}");
    }
}

fn required(name: &str, op: &str, action: &str) -> u8 {
    match (name, op) {
        ("connect_network" | "disconnect_network", _) => 2,
        ("device_action", _) if matches!(action, "delete" | "deauthorize") => 2,
        ("device_action" | "manage_routes", _) => 1,
        ("manage_keys" | "manage_exit_nodes", "list")
        | ("manage_file_sharing", "get_status")
        | ("manage_webhooks", "list")
        | ("manage_device_tags", "get_tags")
        | ("manage_acl" | "manage_policy_file", "get") => 0,
        ("manage_keys" | "manage_exit_nodes", _) => 2,
        ("manage_dns", s) if s.starts_with("get_") => 0,
        (
            "manage_dns"
            | "manage_file_sharing"
            | "manage_acl"
            | "manage_policy_file"
            | "manage_webhooks"
            | "manage_device_tags",
            _,
        ) => 1,
        (
            "list_devices"
            | "get_network_status"
            | "ping_peer"
            | "get_version"
            | "get_tailnet_info"
            | "get_version_info"
            | "get_taildrop_status"
            | "tailnet_health"
            | "diagnose_device"
            | "list_local_peers"
            | "validate_policy"
            | "preview_device_tags"
            | "configuration_history"
            | "device_key_expiry",
            _,
        ) => 0,
        _ => u8::MAX,
    }
}

fn message(text: impl AsRef<str>) -> V {
    json!({"message":text.as_ref()})
}

fn data(value: V) -> V {
    let value = if value.is_null() {
        message("Operation completed")
    } else {
        value
    };
    json!({"data":value})
}

impl Backend {
    pub async fn call(&self, name: &str, a: &V) -> Result<V> {
        let op = a["operation"].as_str().unwrap_or_default();
        let action = a["action"].as_str().unwrap_or_default();
        ensure!(
            self.risk >= required(name, op, action),
            "Tool risk level denied"
        );

        let id = a["deviceId"].as_str().unwrap_or_default();
        Ok(match name {
            "get_version_info" => json!({"message":"tailscale-mcp-server","version":VERSION}),
            "get_version" => self.cli_version().await?,
            "connect_network" => self.connect(a).await?,
            "disconnect_network" => message(self.cli(vec!["down".into()]).await?),
            "ping_peer" => self.ping(a).await?,
            "device_action" => self.device_action(id, action).await?,
            "manage_routes" => self.update_routes(id, a, action == "enable").await?,
            "manage_exit_nodes" => data(self.exit_nodes(op, id, a).await?),
            "manage_device_tags" => data(self.device_tags(id, op, a).await?),
            "preview_device_tags" => self.device_tags(id, "preview", a).await?,
            "manage_acl" | "manage_policy_file" => data(self.policy(name, op, a).await?),
            "validate_policy" => {
                let details = self.policy(name, "validate", a).await?;
                json!({"valid":policy_valid(&details),"details":details})
            }
            "manage_dns" => data(self.dns(op, a).await?),
            "get_taildrop_status" => self.taildrop_status(a).await?,
            "manage_file_sharing" => {
                ensure!(
                    op == "get_status",
                    "Tailscale does not support Taildrop policy changes through this API. Use the admin console."
                );
                data(self.file_sharing_status().await)
            }
            "manage_keys" => data(self.keys(op, a).await?),
            "manage_webhooks" => data(self.webhooks(op, a).await?),
            _ => self.inventory(name, a).await?,
        })
    }

    async fn device_action(&self, id: &str, action: &str) -> Result<V> {
        let path = format!("device/{}", segment(id)?);
        match action {
            "delete" => self.delete(&path).await?,
            "expire-key" => self.post(&format!("{path}/expire"), V::Null).await?,
            "authorize" | "deauthorize" => {
                self.post(
                    &format!("{path}/authorized"),
                    json!({"authorized":action=="authorize"}),
                )
                .await?
            }
            _ => bail!("Unknown action"),
        };

        Ok(message(format!("Successfully performed {action} on {id}")))
    }

    async fn exit_nodes(&self, op: &str, id: &str, a: &V) -> Result<V> {
        Ok(match op {
            "list" => {
                let mut devices = self.devices(true).await?;
                devices.retain(|d| {
                    d["advertisedRoutes"]
                        .as_array()
                        .is_some_and(|rs| rs.iter().any(|r| r == "0.0.0.0/0" || r == "::/0"))
                });
                json!(devices)
            }
            "set" | "clear" => {
                let node = if op == "clear" {
                    String::new()
                } else {
                    target(id)?
                };
                message(
                    self.cli(vec!["set".into(), format!("--exit-node={node}")])
                        .await?,
                )
            }
            "advertise" | "stop_advertising" => {
                self.update_routes(id, a, op == "advertise").await?
            }
            _ => bail!("Unknown exit node operation"),
        })
    }

    async fn update_routes(&self, id: &str, a: &V, enable: bool) -> Result<V> {
        let path = format!("device/{}/routes", segment(id)?);
        let _write = self.lock_device(id).await;
        let current = self.get(&path).await?;
        let mut routes = inventory::routes(&current, "enabledRoutes")?.to_vec();
        for r in a["routes"].as_array().context("Missing routes")? {
            ensure!(
                !r.as_str().unwrap_or_default().trim().is_empty(),
                "Invalid route"
            );
            if enable {
                if !routes.contains(r) {
                    routes.push(r.clone())
                }
            } else {
                routes.retain(|x| x != r)
            }
        }
        self.post(&path, json!({"routes":routes})).await?;

        Ok(message(format!("Updated routes for {id}")))
    }

    async fn device_tags(&self, id: &str, op: &str, a: &V) -> Result<V> {
        let path = format!("device/{}", segment(id)?);
        let _write = if matches!(op, "get_tags" | "preview") {
            None
        } else {
            Some(self.lock_device(id).await)
        };
        let current = inventory::strings(&self.get(&path).await?, "tags", "Tags");
        if op == "get_tags" {
            return Ok(json!({"tags":current}));
        }
        let proposed = a["tags"].as_array().context("Missing tags")?;
        let mut added = Vec::new();
        for t in proposed {
            if !current.contains(t) && !added.contains(t) {
                added.push(t.clone())
            }
        }
        if op == "preview" {
            return Ok(
                json!({"current":current,"added":added,"removed":current.iter().filter(|t|!proposed.contains(t)).collect::<Vec<_>>()}),
            );
        }
        let tags = match op {
            "set_tags" => proposed.clone(),
            "add_tags" => [current, added].concat(),
            "remove_tags" => current
                .into_iter()
                .filter(|t| !proposed.contains(t))
                .collect(),
            _ => bail!("Unknown tag operation"),
        };
        let payload = json!({"tags":tags});
        self.post(&format!("{path}/tags"), payload.clone()).await?;

        Ok(payload)
    }

    async fn policy(&self, name: &str, op: &str, a: &V) -> Result<V> {
        let path = format!("{}/acl", self.tail);
        if op == "get" {
            return self.get(&path).await;
        }
        let policy = if name == "manage_acl" {
            a.get("aclConfig").context("Missing ACL")?.to_string()
        } else {
            a["policy"].as_str().context("Missing policy")?.to_owned()
        };
        ensure!(!policy.trim().is_empty(), "Missing policy");
        if op == "update" {
            self.post(&path, json!(policy)).await?;
            return Ok(message("Policy updated"));
        }
        let details = self
            .post(&format!("{path}/validate"), json!(policy))
            .await?;
        Ok(if details.is_null() {
            json!({})
        } else {
            details
        })
    }

    async fn dns(&self, op: &str, a: &V) -> Result<V> {
        let (verb, key) = op.split_once('_').context("Invalid DNS operation")?;
        let path = format!("{}/dns/{key}", self.tail);
        if verb == "get" {
            self.get(&path).await
        } else {
            let (input, output) = match key {
                "preferences" => ("magicDNS", "magicDNS"),
                "nameservers" => ("nameservers", "dns"),
                "searchpaths" => ("searchPaths", "searchPaths"),
                _ => bail!("Unknown DNS setting"),
            };
            let v = a.get(input).context("Missing DNS setting")?;
            self.post(&path, json!({(output):v})).await
        }
    }

    async fn keys(&self, op: &str, a: &V) -> Result<V> {
        let path = format!("{}/keys", self.tail);
        match op {
            "list" => self.get(&path).await,
            "create" => {
                self.post(
                    &path,
                    a.get("keyConfig").context("Missing configuration")?.clone(),
                )
                .await
            }
            "delete" => {
                let id = segment(a["keyId"].as_str().context("Missing key ID")?)?;
                self.delete(&format!("{path}/{id}")).await
            }
            _ => bail!("Unknown key operation"),
        }
    }

    async fn webhooks(&self, op: &str, a: &V) -> Result<V> {
        let path = format!("{}/webhooks", self.tail);
        match op {
            "list" => self.get(&path).await,
            "create" => {
                self.post(
                    &path,
                    a.get("config").context("Missing configuration")?.clone(),
                )
                .await
            }
            "delete" | "test" => {
                let id = segment(a["webhookId"].as_str().context("Missing webhook ID")?)?;
                if op == "delete" {
                    self.delete(&format!("webhooks/{id}")).await
                } else {
                    self.post(&format!("webhooks/{id}/test"), V::Null).await
                }
            }
            _ => bail!("Unknown webhook operation"),
        }
    }

    async fn cli_version(&self) -> Result<V> {
        let version = match self.cli(vec!["version".into()]).await {
            Ok(version) => version,
            Err(err) if err.is::<cli::Unavailable>() => {
                json!({"version":"Tailscale API v2","cliAvailable":false}).to_string()
            }
            Err(err) => return Err(err),
        };
        Ok(message(version))
    }

    async fn ping(&self, a: &V) -> Result<V> {
        Ok(message(
            self.cli(vec![
                "ping".into(),
                format!("--c={}", a["count"].as_u64().unwrap_or(4)),
                "--timeout=1s".into(),
                target(a["target"].as_str().context("Missing target")?)?,
            ])
            .await?,
        ))
    }

    async fn connect(&self, a: &V) -> Result<V> {
        let mut args = vec!["up".to_string()];
        for (key, flag) in [
            ("acceptRoutes", "accept-routes"),
            ("acceptDNS", "accept-dns"),
        ] {
            args.push(format!("--{flag}={}", a[key].as_bool().unwrap_or(false)));
        }
        for (key, flag) in [
            ("loginServer", "login-server"),
            ("hostname", "hostname"),
            ("authKey", "authkey"),
        ] {
            if let Some(v) = a[key].as_str().filter(|v| !v.is_empty()) {
                ensure!(!v.trim().is_empty(), "Empty CLI option");
                args.push(format!("--{flag}={v}"))
            }
        }
        if let Some(rs) = a["advertiseRoutes"].as_array().filter(|rs| !rs.is_empty()) {
            let routes = rs
                .iter()
                .map(|r| r.as_str().unwrap_or_default())
                .collect::<Vec<_>>();
            for r in &routes {
                r.parse::<ipnet::IpNet>().context("Invalid CIDR")?;
            }
            args.push(format!("--advertise-routes={}", routes.join(",")))
        }
        self.cli(args).await?;
        Ok(message("Connected"))
    }
}
