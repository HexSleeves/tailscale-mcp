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
    no_errors(details)
        && details.get("valid").is_none_or(|v| v == true)
        && details
            .get("message")
            .is_none_or(|v| v.as_str() == Some(""))
        && details.get("data").is_none_or(|data| {
            data.as_array()
                .is_some_and(|items| items.iter().all(no_errors))
        })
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
impl Backend {
    pub async fn call(&self, name: &str, a: &V) -> Result<V> {
        let field = |k: &str| a[k].as_str().unwrap_or_default();
        let op = field("operation");
        let action = field("action");
        ensure!(
            self.risk >= required(name, op, action),
            "Tool risk level denied"
        );
        let tail = &self.tail;
        let dev = || Ok::<_, anyhow::Error>(format!("device/{}", segment(field("deviceId"))?));
        let message = |s: String| json!({"message":s});
        let data = match name {
            "get_version_info" => {
                return Ok(json!({"message":"tailscale-mcp-server","version":VERSION}));
            }
            "device_action" => {
                let path = dev()?;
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
                return Ok(message(format!(
                    "Successfully performed {action} on {}",
                    field("deviceId")
                )));
            }
            "manage_exit_nodes" if op == "list" => {
                let mut devices = self.devices(true).await?;
                devices.retain(|d| {
                    d["advertisedRoutes"]
                        .as_array()
                        .is_some_and(|rs| rs.iter().any(|r| r == "0.0.0.0/0" || r == "::/0"))
                });
                json!(devices)
            }
            "manage_exit_nodes" if matches!(op, "set" | "clear") => {
                let node = if op == "clear" {
                    String::new()
                } else {
                    target(field("deviceId"))?
                };
                message(
                    self.cli(vec!["set".into(), format!("--exit-node={node}")])
                        .await?,
                )
            }
            "manage_routes" | "manage_exit_nodes" => {
                let path = format!("{}/routes", dev()?);
                let _write = self.lock_device(field("deviceId")).await;
                let current = self.get(&path).await?;
                let mut routes = inventory::routes(&current, "enabledRoutes")?.to_vec();
                let enable = action == "enable" || op == "advertise";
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
                let m = message(format!("Updated routes for {}", field("deviceId")));
                if name == "manage_routes" {
                    return Ok(m);
                }
                m
            }
            "manage_acl" | "manage_policy_file" | "validate_policy" => {
                let path = format!("{tail}/acl");
                if op == "get" {
                    self.get(&path).await?
                } else {
                    let policy = if name == "manage_acl" {
                        a.get("aclConfig").context("Missing ACL")?.to_string()
                    } else {
                        field("policy").to_string()
                    };
                    ensure!(!policy.trim().is_empty(), "Missing policy");
                    if name != "validate_policy" && op == "update" {
                        self.post(&path, json!(policy)).await?;
                        message("Policy updated".into())
                    } else {
                        let mut details = self
                            .post(&format!("{path}/validate"), json!(policy))
                            .await?;
                        if details.is_null() {
                            details = json!({})
                        }
                        if name == "validate_policy" {
                            return Ok(json!({"valid":policy_valid(&details),"details":details}));
                        }
                        details
                    }
                }
            }
            "manage_dns" => {
                let (verb, key) = op.split_once('_').context("Invalid DNS operation")?;
                let path = format!("{tail}/dns/{key}");
                if verb == "get" {
                    self.get(&path).await?
                } else {
                    let (input, output) = match key {
                        "preferences" => ("magicDNS", "magicDNS"),
                        "nameservers" => ("nameservers", "dns"),
                        "searchpaths" => ("searchPaths", "searchPaths"),
                        _ => bail!("Unknown DNS setting"),
                    };
                    let v = a.get(input).context("Missing DNS setting")?;
                    self.post(&path, json!({(output):v})).await?
                }
            }
            "manage_file_sharing" => {
                let path = format!("{tail}/settings");
                if op == "get_status" {
                    self.get(&path).await?
                } else {
                    self.post(&path, json!({"fileSharing":op=="enable"}))
                        .await?
                }
            }
            "manage_keys" | "manage_webhooks" => {
                let key = name == "manage_keys";
                let path = if key {
                    format!("{tail}/keys")
                } else {
                    format!("{tail}/webhooks")
                };
                match op {
                    "list" => self.get(&path).await?,
                    "create" => {
                        self.post(
                            &path,
                            a.get(if key { "keyConfig" } else { "config" })
                                .context("Missing configuration")?
                                .clone(),
                        )
                        .await?
                    }
                    "delete" if key => {
                        self.delete(&format!("{path}/{}", segment(field("keyId"))?))
                            .await?
                    }
                    "delete" => {
                        self.delete(&format!("webhooks/{}", segment(field("webhookId"))?))
                            .await?
                    }
                    "test" => {
                        self.post(
                            &format!("webhooks/{}/test", segment(field("webhookId"))?),
                            V::Null,
                        )
                        .await?
                    }
                    _ => bail!("Unknown operation"),
                }
            }
            "manage_device_tags" | "preview_device_tags" => {
                let path = dev()?;
                let _write = if name == "manage_device_tags" && op != "get_tags" {
                    Some(self.lock_device(field("deviceId")).await)
                } else {
                    None
                };
                let current = inventory::strings(&self.get(&path).await?, "tags", "Tags");
                if op == "get_tags" {
                    json!({"tags":current})
                } else {
                    let proposed = a["tags"].as_array().context("Missing tags")?;
                    let mut added = Vec::new();
                    for t in proposed {
                        if !current.contains(t) && !added.contains(t) {
                            added.push(t.clone())
                        }
                    }
                    if name == "preview_device_tags" {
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
                    payload
                }
            }
            "get_version" => {
                let version = match self.cli(vec!["version".into()]).await {
                    Ok(version) => version,
                    Err(err) if err.is::<cli::Unavailable>() => {
                        json!({"version":"Tailscale API v2","cliAvailable":false}).to_string()
                    }
                    Err(err) => return Err(err),
                };
                return Ok(message(version));
            }
            "disconnect_network" => return Ok(message(self.cli(vec!["down".into()]).await?)),
            "ping_peer" => {
                return Ok(message(
                    self.cli(vec![
                        "ping".into(),
                        format!("--c={}", a["count"].as_u64().unwrap_or(4)),
                        "--timeout=1s".into(),
                        target(field("target"))?,
                    ])
                    .await?,
                ));
            }
            "connect_network" => {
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
                return Ok(message("Connected".into()));
            }
            _ => return self.inventory(name, a).await,
        };
        Ok(json!({"data":if data.is_null(){message("Operation completed".into())}else{data}}))
    }
}
