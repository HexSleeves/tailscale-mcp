use super::*;
use chrono::{DateTime, Duration, Utc};

fn device(v: &V) -> Result<V> {
    let get = |keys: &[&str]| keys.iter().find_map(|k| v.get(*k)).cloned();
    let id = get(&["id", "ID", "name", "HostName"])
        .filter(V::is_string)
        .context("Device missing identifier")?;
    let mut d = json!({"id":id,"name":get(&["name","HostName","hostname"]).unwrap_or(json!(""))});
    if let Some(online) = get(&["connectedToControl", "online", "Online"]).filter(V::is_boolean) {
        d["online"] = online;
    }
    for (key, alias) in [
        ("hostname", "HostName"),
        ("os", "OS"),
        ("lastSeen", "LastSeen"),
        ("authorized", "authorized"),
        ("expires", "expires"),
        ("keyExpiryDisabled", "keyExpiryDisabled"),
    ] {
        if let Some(x) = get(&[key, alias]).filter(|x| !x.is_null()) {
            d[key] = x
        }
    }
    for (key, alias) in [
        ("addresses", "TailscaleIPs"),
        ("tags", "Tags"),
        ("enabledRoutes", "enabledRoutes"),
        ("advertisedRoutes", "advertisedRoutes"),
    ] {
        d[key] = get(&[key, alias]).filter(V::is_array).unwrap_or(json!([]));
    }
    Ok(d)
}
fn page(mut devices: Vec<V>, a: &V) -> V {
    let query = a["query"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    devices.retain(|d| {
        let contains = |x: &V| {
            x.as_str()
                .is_some_and(|s| s.to_lowercase().contains(&query))
        };
        (a["includeOffline"] != false || d["online"] != false)
            && (a["online"].is_null() || a["online"] == d["online"])
            && a["os"].as_str().is_none_or(|os| {
                d["os"]
                    .as_str()
                    .is_some_and(|v| v.eq_ignore_ascii_case(os.trim()))
            })
            && (a["tag"].is_null() || d["tags"].as_array().unwrap().contains(&a["tag"]))
            && (query.is_empty()
                || ["id", "name", "hostname"].iter().any(|k| contains(&d[k]))
                || ["addresses", "tags"]
                    .iter()
                    .any(|k| d[k].as_array().unwrap().iter().any(contains)))
    });
    let total = devices.len();
    let start = a["offset"].as_u64().unwrap_or(0) as usize;
    let limit = a["limit"].as_u64().map(|n| n as usize).unwrap_or(total);
    if start != 0 || a["limit"].is_number() {
        devices.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()))
    }
    let mut items = devices
        .into_iter()
        .skip(start)
        .take(limit)
        .collect::<Vec<_>>();
    if a["includeRoutes"] != true {
        for d in &mut items {
            let obj = d.as_object_mut().unwrap();
            obj.remove("advertisedRoutes");
            obj.remove("enabledRoutes");
        }
    }
    let end = start + items.len();
    json!({"source":"rest","complete":items.len()==total,"total":total,"nextOffset":(end<total).then_some(end),"devices":items})
}
impl Backend {
    pub async fn devices(&self, full: bool) -> Result<Vec<V>> {
        let fields = if full { "?fields=all" } else { "" };
        self.get(&format!("{}/devices{fields}", self.tail)).await?["devices"]
            .as_array()
            .context("Invalid inventory")?
            .iter()
            .map(device)
            .collect()
    }
    async fn summary(&self) -> Result<V> {
        let path = format!("{}/settings", self.tail);
        let (settings, devices) = tokio::join!(self.get(&path), self.devices(false));
        let settings = settings.unwrap_or_default();
        let complete = settings.is_object();
        let mut out = json!({"source":"rest","complete":complete,"devices":devices?,"unavailable":if complete{vec![]}else{vec!["settings"]}});
        for k in [
            "name",
            "organization",
            "dns",
            "fileSharing",
            "networkLockEnabled",
            "magicDNSEnabled",
        ] {
            if let Some(v) = settings.get(k) {
                out[if k == "magicDNSEnabled" {
                    "magicDNS"
                } else {
                    k
                }] = v.clone()
            }
        }
        Ok(out)
    }
    pub async fn resource(&self, uri: &str) -> Result<V> {
        Ok(match uri {
            "tailscale://devices" => {
                json!({"devices":self.devices(false).await?,"source":"rest","complete":true})
            }
            "tailscale://tailnet/summary" => self.summary().await?,
            "tailscale://acl/current" => self.get(&format!("{}/acl", self.tail)).await?,
            _ => {
                let id = api::segment(
                    uri.strip_prefix("tailscale://devices/")
                        .context("Unknown resource")?,
                )?;
                json!({"device":device(&self.get(&format!("device/{id}")).await?)?})
            }
        })
    }
    pub async fn inventory(&self, name: &str, a: &V) -> Result<V> {
        Ok(match name {
            "list_devices" => page(self.devices(a["includeRoutes"] == true).await?, a),
            "get_tailnet_info" => json!({"tailnet":self.summary().await?}),
            "get_network_status" | "list_local_peers" => {
                let text = self.cli(vec!["status".into(), "--json".into()]).await?;
                let status: V = serde_json::from_str(&text).context("Invalid CLI response")?;
                if name == "get_network_status" {
                    json!({"status":status})
                } else {
                    let peers = status["Peer"]
                        .as_object()
                        .into_iter()
                        .flat_map(|m| m.values())
                        .map(device)
                        .collect::<Result<Vec<_>>>()?;
                    json!({"source":"cli","complete":false,"devices":peers})
                }
            }
            "tailnet_health" => {
                let ds = self.devices(true).await?;
                let count = |k: &str, b: bool| ds.iter().filter(|d| d[k] == b).count();
                let online = count("online", true);
                let offline = count("online", false);
                json!({"total":ds.len(),"online":online,"offline":offline,"unknown":ds.len()-online-offline,"unauthorized":count("authorized",false)})
            }
            "diagnose_device" => {
                let id = api::segment(a["deviceId"].as_str().context("Missing device")?)?;
                let mut d = device(&self.get(&format!("device/{id}")).await?)?;
                let routes = self.get(&format!("device/{id}/routes")).await?;
                let advertised = routes["advertisedRoutes"]
                    .as_array()
                    .context("Missing advertised routes")?;
                let enabled = routes["enabledRoutes"]
                    .as_array()
                    .context("Missing enabled routes")?;
                let pending = advertised
                    .iter()
                    .filter(|r| !enabled.contains(r))
                    .collect::<Vec<_>>();
                d["advertisedRoutes"] = json!(advertised);
                d["enabledRoutes"] = json!(enabled);
                let mut findings = vec![];
                if d["online"] == false {
                    findings.push("Device reports offline")
                }
                if d["authorized"] == false {
                    findings.push("Device needs authorization")
                }
                if !pending.is_empty() {
                    findings.push("Advertised routes are not enabled")
                }
                json!({"device":d,"pendingRoutes":pending,"findings":findings})
            }
            "configuration_history" => {
                let start = a["start"].as_str().context("Missing start")?;
                let end = a["end"].as_str().context("Missing end")?;
                let duration =
                    DateTime::parse_from_rfc3339(end)? - DateTime::parse_from_rfc3339(start)?;
                ensure!(
                    duration > Duration::zero() && duration <= Duration::days(1),
                    "Expected a positive interval up to one day"
                );
                let query = reqwest::Url::parse_with_params(
                    "https://localhost/",
                    [("start", start), ("end", end)],
                )?;
                let response = self
                    .get(&format!(
                        "{}/logging/configuration?{}",
                        self.tail,
                        query.query().unwrap()
                    ))
                    .await?;
                let logs = response["logs"]
                    .as_array()
                    .context("Invalid audit events")?;
                let limit = a["limit"].as_u64().unwrap_or(50) as usize;
                let mut events = logs[logs.len().saturating_sub(limit)..].to_vec();
                for e in &mut events {
                    e.as_object_mut()
                        .context("Invalid audit event")?
                        .retain(|k, _| {
                            matches!(k.as_str(), "action" | "eventTime" | "actor" | "target")
                        });
                    for key in ["actor", "target"] {
                        if let Some(p) = e.get_mut(key).and_then(V::as_object_mut) {
                            p.retain(|k, _| {
                                matches!(
                                    k.as_str(),
                                    "id" | "type" | "displayName" | "name" | "property"
                                )
                            });
                        }
                    }
                }
                json!({"events":events,"total":logs.len()})
            }
            "device_key_expiry" => {
                let now = Utc::now();
                let cutoff = now + Duration::days(a["days"].as_i64().unwrap_or(30));
                let (mut disabled, mut unknown, mut keys) = (0, 0, vec![]);
                for d in self.devices(true).await? {
                    if d["keyExpiryDisabled"] == true {
                        disabled += 1;
                        continue;
                    }
                    let Some(t) = d["expires"]
                        .as_str()
                        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    else {
                        unknown += 1;
                        continue;
                    };
                    if t <= cutoff {
                        keys.push((
                            t,
                            json!({"deviceId":d["id"],"expires":d["expires"],"expired":t<=now}),
                        ))
                    }
                }
                keys.sort_by_key(|(t, _)| *t);
                json!({"keys":keys.into_iter().map(|(_,k)|k).collect::<Vec<_>>(),"disabled":disabled,"unknown":unknown})
            }
            _ => bail!("Unsupported operation"),
        })
    }
}
