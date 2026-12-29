use super::*;
use jiff::{SignedDuration, Timestamp};

pub fn routes<'a>(v: &'a V, key: &str) -> Result<&'a [V]> {
    ensure!(v.is_object(), "Invalid device routes response");
    match &v[key] {
        V::Null => Ok(&[]),
        V::Array(items) if items.iter().all(V::is_string) => Ok(items),
        _ => bail!("Invalid {key}"),
    }
}
pub fn strings(v: &V, key: &str, alias: &str) -> Vec<V> {
    [key, alias]
        .iter()
        .find_map(|k| v[*k].as_array())
        .into_iter()
        .flatten()
        .filter(|item| item.is_string())
        .cloned()
        .collect()
}
fn device_id(v: &V) -> Result<&str> {
    ["id", "ID", "name", "HostName"]
        .into_iter()
        .find_map(|key| v[key].as_str())
        .context("Device missing identifier")
}

fn device(v: &V) -> Result<V> {
    normalize(v, true)
}

fn normalize(v: &V, routes: bool) -> Result<V> {
    let first = |keys: &[&str], check: fn(&V) -> bool| {
        keys.iter().filter_map(|k| v.get(*k)).find(|x| check(x))
    };
    let id = device_id(v)?;
    let name = first(&["name", "HostName", "hostname"], V::is_string)
        .and_then(V::as_str)
        .unwrap_or_default();
    let mut d = json!({"id":id,"name":name});
    for (key, alias) in [
        ("hostname", "HostName"),
        ("os", "OS"),
        ("lastSeen", "LastSeen"),
        ("expires", "expires"),
    ] {
        if let Some(x) = first(&[key, alias], V::is_string) {
            d[key] = x.clone();
        }
    }
    for (key, aliases) in [
        ("online", &["connectedToControl", "online", "Online"][..]),
        ("authorized", &["authorized"]),
        ("keyExpiryDisabled", &["keyExpiryDisabled"]),
    ] {
        if let Some(x) = first(aliases, V::is_boolean) {
            d[key] = x.clone();
        }
    }
    for (key, alias) in [
        ("addresses", "TailscaleIPs"),
        ("tags", "Tags"),
        ("enabledRoutes", "enabledRoutes"),
        ("advertisedRoutes", "advertisedRoutes"),
    ] {
        if routes || !key.ends_with("Routes") {
            d[key] = V::Array(strings(v, key, alias));
        }
    }
    Ok(d)
}
fn normalize_devices(mut rows: Vec<V>, routes: bool) -> Result<Vec<V>> {
    for row in &mut rows {
        *row = normalize(row, routes)?;
    }
    Ok(rows)
}

fn matches_device(d: &V, a: &V, query: &str) -> bool {
    let contains = |x: &V| x.as_str().is_some_and(|s| s.to_lowercase().contains(query));
    (a["includeOffline"] != false || d["online"] != false)
        && (a["online"].is_null() || a["online"] == d["online"])
        && a["os"].as_str().is_none_or(|os| {
            d["os"]
                .as_str()
                .is_some_and(|v| v.eq_ignore_ascii_case(os.trim()))
        })
        && (a["tag"].is_null()
            || d["tags"]
                .as_array()
                .is_some_and(|tags| tags.contains(&a["tag"])))
        && (query.is_empty()
            || ["id", "name", "hostname"].iter().any(|k| contains(&d[k]))
            || ["addresses", "tags"].iter().any(|k| {
                d[k].as_array()
                    .is_some_and(|values| values.iter().any(contains))
            }))
}

fn page(raw: Vec<V>, a: &V) -> Result<V> {
    let query = a["query"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let routes = a["includeRoutes"] == true;
    let start = a["offset"].as_u64().unwrap_or(0) as usize;
    let paged = start != 0 || a["limit"].is_number();
    let filtered = a["includeOffline"] == false
        || !a["online"].is_null()
        || a["os"].is_string()
        || !a["tag"].is_null()
        || !query.is_empty();
    let limit = a["limit"].as_u64().unwrap_or(raw.len() as u64) as usize;
    let (total, items) = if paged && !filtered {
        let mut rows = raw
            .iter()
            .map(|v| Ok((device_id(v)?, v)))
            .collect::<Result<Vec<_>>>()?;
        rows.sort_by_key(|(id, _)| *id);
        let items = rows
            .into_iter()
            .skip(start)
            .take(limit)
            .map(|(_, v)| normalize(v, routes))
            .collect::<Result<Vec<_>>>()?;
        (raw.len(), items)
    } else {
        let mut devices = normalize_devices(raw, routes)?;
        if filtered {
            devices.retain(|device| matches_device(device, a, &query));
        }
        let total = devices.len();
        if paged {
            devices.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
            devices = devices.into_iter().skip(start).take(limit).collect();
        }
        (total, devices)
    };
    let end = start + items.len();
    let mut out = json!({"source":"rest","complete":items.len()==total,"total":total,"nextOffset":(end<total).then_some(end)});
    out["devices"] = V::Array(items);
    Ok(out)
}

impl Backend {
    async fn raw_devices(&self, full: bool) -> Result<Vec<V>> {
        let fields = if full { "?fields=all" } else { "" };
        let mut response = self.get(&format!("{}/devices{fields}", self.tail)).await?;
        match response.get_mut("devices").map(V::take) {
            Some(V::Array(devices)) => Ok(devices),
            _ => bail!("Invalid inventory"),
        }
    }

    pub async fn devices(&self, full: bool) -> Result<Vec<V>> {
        normalize_devices(self.raw_devices(full).await?, true)
    }
    async fn summary(&self) -> Result<V> {
        let settings_path = format!("{}/settings", self.tail);
        let dns_path = format!("{}/dns/configuration", self.tail);
        let (settings, dns, devices) = tokio::join!(
            self.get(&settings_path),
            self.get(&dns_path),
            self.devices(false)
        );
        let mut out = json!({"source":"rest","devices":devices?});
        let settings = settings.unwrap_or_default();
        let dns = dns
            .ok()
            .filter(V::is_object)
            .unwrap_or_else(|| settings["dns"].clone());
        let magic = match dns["preferences"]["magicDNS"].as_bool() {
            Some(value) => Some(value),
            None => self
                .get(&format!("{}/dns/preferences", self.tail))
                .await
                .ok()
                .and_then(|v| v["magicDNS"].as_bool())
                .or_else(|| settings["magicDNSEnabled"].as_bool()),
        };
        let mut unavailable = Vec::new();
        for (key, value) in [
            ("name", settings["name"].as_str().map(V::from)),
            (
                "organization",
                settings["organization"].as_str().map(V::from),
            ),
            ("dns", dns.is_object().then_some(dns)),
            ("magicDNS", magic.map(V::Bool)),
            (
                "fileSharing",
                settings["fileSharing"].as_bool().map(V::Bool),
            ),
            (
                "networkLockEnabled",
                settings["networkLockEnabled"].as_bool().map(V::Bool),
            ),
        ] {
            if let Some(value) = value {
                out[key] = value;
            } else if settings.is_object() {
                unavailable.push(key);
            }
        }
        if !settings.is_object() {
            unavailable.push("settings");
        }
        out["complete"] = json!(unavailable.is_empty());
        out["unavailable"] = json!(unavailable);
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
            "list_devices" => page(self.raw_devices(a["includeRoutes"] == true).await?, a)?,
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
            "diagnose_device" => self.diagnose_device(a).await?,
            "configuration_history" => self.configuration_history(a).await?,
            "device_key_expiry" => self.device_key_expiry(a).await?,
            _ => bail!("Unsupported operation"),
        })
    }

    async fn diagnose_device(&self, a: &V) -> Result<V> {
        let id = api::segment(a["deviceId"].as_str().context("Missing device")?)?;
        let mut d = device(&self.get(&format!("device/{id}")).await?)?;
        let routes = self.get(&format!("device/{id}/routes")).await?;
        let advertised = self::routes(&routes, "advertisedRoutes")?;
        let enabled = self::routes(&routes, "enabledRoutes")?;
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
        Ok(json!({"device":d,"pendingRoutes":pending,"findings":findings}))
    }

    async fn configuration_history(&self, a: &V) -> Result<V> {
        let start = a["start"].as_str().context("Missing start")?;
        let end = a["end"].as_str().context("Missing end")?;
        let duration = end.parse::<Timestamp>()? - start.parse::<Timestamp>()?;
        ensure!(
            duration > SignedDuration::ZERO && duration <= SignedDuration::from_hours(24),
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
                .retain(|k, _| matches!(k.as_str(), "action" | "eventTime" | "actor" | "target"));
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
        Ok(json!({"events":events,"total":logs.len()}))
    }

    async fn device_key_expiry(&self, a: &V) -> Result<V> {
        let now = Timestamp::now();
        let cutoff = now + SignedDuration::from_hours(24 * a["days"].as_i64().unwrap_or(30));
        let (mut disabled, mut unknown, mut keys) = (0, 0, vec![]);
        for d in self.devices(true).await? {
            if d["keyExpiryDisabled"] == true {
                disabled += 1;
                continue;
            }
            let Some(t) = d["expires"]
                .as_str()
                .and_then(|s| s.parse::<Timestamp>().ok())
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
        Ok(
            json!({"keys":keys.into_iter().map(|(_,k)|k).collect::<Vec<_>>(),"disabled":disabled,"unknown":unknown}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paging_validates_every_id_and_preserves_aliases_and_routes() {
        let mut rows = vec![
            json!({"ID":"z","HostName":"web","enabledRoutes":["10.0.0.0/8"]}),
            json!({"name":"a"}),
        ];
        let args = json!({"limit":1,"offset":1,"includeRoutes":true});
        let result = page(rows.clone(), &args).unwrap();
        let selected = &result["devices"][0];
        assert_eq!(selected["id"], "z");
        assert_eq!(selected["name"], "web");
        assert_eq!(selected["enabledRoutes"], json!(["10.0.0.0/8"]));
        assert_eq!(result["total"], 2);
        assert!(result["nextOffset"].is_null());
        let filtered = page(rows.clone(), &json!({"query":"web","limit":1})).unwrap();
        assert_eq!(filtered["total"], 1);
        assert!(filtered["devices"][0].get("enabledRoutes").is_none());
        rows.push(json!({"id":null}));
        assert!(page(rows, &args).is_err());
    }
}
