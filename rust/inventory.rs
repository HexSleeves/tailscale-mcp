use super::*;
use jiff::{SignedDuration, Timestamp};
use serde::{
    Deserialize, Deserializer,
    de::{MapAccess, Visitor, value::MapAccessDeserializer},
};
use serde_json::value::RawValue;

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
#[derive(Deserialize)]
struct Inventory<T> {
    devices: Vec<T>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Identity {
    id: V,
    #[serde(rename = "ID")]
    legacy_id: V,
    name: V,
    #[serde(rename = "HostName")]
    host_name: V,
}

fn identifier(id: V, alias: V, name: &V, host: &V) -> Result<String> {
    match (id, alias) {
        (V::String(id), _) | (_, V::String(id)) => Ok(id),
        _ => name
            .as_str()
            .or_else(|| host.as_str())
            .map(str::to_owned)
            .context("Device missing identifier"),
    }
}

// Keep aliases separate: an unusable primary field must not mask a valid alias.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Device {
    id: V,
    #[serde(rename = "ID")]
    legacy_id: V,
    name: V,
    #[serde(rename = "HostName")]
    host_name: V,
    hostname: V,
    os: V,
    #[serde(rename = "OS")]
    legacy_os: V,
    last_seen: V,
    #[serde(rename = "LastSeen")]
    legacy_last_seen: V,
    expires: V,
    connected_to_control: V,
    online: V,
    #[serde(rename = "Online")]
    legacy_online: V,
    authorized: V,
    key_expiry_disabled: V,
    addresses: V,
    #[serde(rename = "TailscaleIPs")]
    ips: V,
    tags: V,
    #[serde(rename = "Tags")]
    legacy_tags: V,
    enabled_routes: V,
    advertised_routes: V,
}

fn string_array(primary: V, alias: V) -> V {
    let mut values = match (primary, alias) {
        (V::Array(items), _) | (_, V::Array(items)) => items,
        _ => Vec::new(),
    };
    values.retain(V::is_string);
    V::Array(values)
}

impl Device {
    fn normalize(self, routes: bool) -> Result<V> {
        let mut out = serde_json::Map::new();
        let id = identifier(self.id, self.legacy_id, &self.name, &self.host_name)?;
        out.insert("id".into(), V::String(id));
        let name = if self.name.is_string() {
            self.name
        } else if self.host_name.is_string() {
            self.host_name.clone()
        } else if self.hostname.is_string() {
            self.hostname.clone()
        } else {
            V::String(String::new())
        };
        out.insert("name".into(), name);
        for (key, value, alias) in [
            ("hostname", self.hostname, self.host_name),
            ("os", self.os, self.legacy_os),
            ("lastSeen", self.last_seen, self.legacy_last_seen),
            ("expires", self.expires, V::Null),
        ] {
            if let Some(v) = [value, alias].into_iter().find(V::is_string) {
                out.insert(key.into(), v);
            }
        }
        let online = [self.connected_to_control, self.online, self.legacy_online]
            .into_iter()
            .find(V::is_boolean)
            .unwrap_or_default();
        for (key, value) in [
            ("online", online),
            ("authorized", self.authorized),
            ("keyExpiryDisabled", self.key_expiry_disabled),
        ] {
            if value.is_boolean() {
                out.insert(key.into(), value);
            }
        }
        out.insert("addresses".into(), string_array(self.addresses, self.ips));
        out.insert("tags".into(), string_array(self.tags, self.legacy_tags));
        if routes {
            out.insert(
                "enabledRoutes".into(),
                string_array(self.enabled_routes, V::Null),
            );
            out.insert(
                "advertisedRoutes".into(),
                string_array(self.advertised_routes, V::Null),
            );
        }
        Ok(V::Object(out))
    }
}

fn device(v: &V) -> Result<V> {
    ensure!(v.is_object(), "Invalid device");
    Device::deserialize(v)?.normalize(true)
}

// Normalize one row at a time, without retaining a second complete inventory.
// Serde also accepts positional arrays for structs, but the REST API requires objects.
struct Normalized<const ROUTES: bool>(V);

impl<'de, const ROUTES: bool> Deserialize<'de> for Normalized<ROUTES> {
    fn deserialize<D: Deserializer<'de>>(de: D) -> std::result::Result<Self, D::Error> {
        struct Row<const ROUTES: bool>;
        impl<'de, const ROUTES: bool> Visitor<'de> for Row<ROUTES> {
            type Value = Normalized<ROUTES>;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a device object")
            }

            fn visit_map<M: MapAccess<'de>>(
                self,
                map: M,
            ) -> std::result::Result<Self::Value, M::Error> {
                Device::deserialize(MapAccessDeserializer::new(map))?
                    .normalize(ROUTES)
                    .map(Normalized)
                    .map_err(serde::de::Error::custom)
            }
        }
        de.deserialize_map(Row::<ROUTES>)
    }
}

fn inventory_rows<'a, T: Deserialize<'a>>(text: &'a str) -> Result<Vec<T>> {
    ensure!(text.trim_start().starts_with('{'), "Invalid inventory");
    Ok(serde_json::from_str::<Inventory<T>>(text)
        .context("Invalid inventory")?
        .devices)
}

fn normalize_devices<const ROUTES: bool>(text: &str) -> Result<Vec<V>> {
    Ok(inventory_rows::<Normalized<ROUTES>>(text)?
        .into_iter()
        .map(|row| row.0)
        .collect())
}

fn unfiltered_page(
    text: &str,
    start: usize,
    limit: usize,
    routes: bool,
) -> Result<(usize, Vec<V>)> {
    let raw = inventory_rows::<&RawValue>(text)?;
    let mut rows = Vec::with_capacity(raw.len());
    for row in raw {
        ensure!(row.get().starts_with('{'), "Invalid device");
        let keys: Identity = serde_json::from_str(row.get()).context("Invalid device")?;
        let id = identifier(keys.id, keys.legacy_id, &keys.name, &keys.host_name)?;
        rows.push((id, row));
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let total = rows.len();
    let items = rows
        .into_iter()
        .skip(start)
        .take(limit)
        .map(|(_, row)| {
            serde_json::from_str::<Device>(row.get())
                .context("Invalid device")?
                .normalize(routes)
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((total, items))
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

fn page(text: &str, a: &V) -> Result<V> {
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
    let limit = a["limit"].as_u64().map_or(usize::MAX, |n| n as usize);
    let (total, items) = if paged && !filtered {
        unfiltered_page(text, start, limit, routes)?
    } else {
        let mut devices = if routes {
            normalize_devices::<true>(text)?
        } else {
            normalize_devices::<false>(text)?
        };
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
    async fn raw_devices(&self, full: bool) -> Result<String> {
        let fields = if full { "?fields=all" } else { "" };
        let path = format!("{}/devices{fields}", self.tail);
        self.request_text(reqwest::Method::GET, &path, V::Null)
            .await
    }

    pub async fn devices(&self, full: bool) -> Result<Vec<V>> {
        normalize_devices::<true>(&self.raw_devices(full).await?)
    }
    async fn summary(&self) -> Result<V> {
        let path = format!("{}/settings", self.tail);
        let (settings, devices) = tokio::join!(self.get(&path), self.devices(false));
        let settings = settings.unwrap_or_default();
        let mut out = json!({"source":"rest","devices":devices?});
        let mut unavailable = Vec::new();
        if settings.is_object() {
            for key in [
                "name",
                "organization",
                "dns",
                "magicDNS",
                "fileSharing",
                "networkLockEnabled",
            ] {
                let field = if key == "magicDNS" {
                    "magicDNSEnabled"
                } else {
                    key
                };
                let value = &settings[field];
                let usable = match key {
                    "name" | "organization" => value.is_string(),
                    "dns" => !value.is_null(),
                    _ => value.is_boolean(),
                };
                if usable {
                    out[key] = value.clone();
                } else {
                    unavailable.push(key);
                }
            }
        } else {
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
            "list_devices" => page(&self.raw_devices(a["includeRoutes"] == true).await?, a)?,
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
        let result = page(&json!({"devices":rows}).to_string(), &args).unwrap();
        let selected = &result["devices"][0];
        assert_eq!(selected["id"], "z");
        assert_eq!(selected["name"], "web");
        assert_eq!(selected["enabledRoutes"], json!(["10.0.0.0/8"]));
        assert_eq!(result["total"], 2);
        assert!(result["nextOffset"].is_null());
        let filtered = page(
            &json!({"devices":rows}).to_string(),
            &json!({"query":"web","limit":1}),
        )
        .unwrap();
        assert_eq!(filtered["total"], 1);
        assert!(filtered["devices"][0].get("enabledRoutes").is_none());
        rows.push(json!({"id":null}));
        assert!(page(&json!({"devices":rows}).to_string(), &args).is_err());
    }

    #[test]
    fn pages_match_full_rows_with_aliases_and_equal_ids() {
        let text = json!({"devices":[
            {"HostName":"z"},
            {"id":false,"ID":"a","name":42,"HostName":"first","hostname":"canonical",
             "OS":"Linux","connectedToControl":false,"online":true,"Tags":[null,"tag:web"],
             "addresses":null,"TailscaleIPs":["100.64.0.1",2],"LastSeen":"yesterday",
             "enabledRoutes":["10.0.0.0/8"],"privateKey":"do not expose"},
            {"id":"a","ID":"other","name":"second","tags":[],"Tags":["tag:unused"]},
            {"name":"b\n\"quoted\""}
        ]})
        .to_string();
        let full = page(&text, &json!({})).unwrap();
        let first = page(&text, &json!({"limit":2})).unwrap();
        assert_eq!(first["total"], 4);
        assert_eq!(first["nextOffset"], 2);
        assert_eq!(
            first["devices"][0],
            json!({
                "id":"a","name":"first","hostname":"canonical","os":"Linux","online":false,
                "lastSeen":"yesterday","tags":["tag:web"],"addresses":["100.64.0.1"]
            })
        );
        assert_eq!(first["devices"][0], full["devices"][1]);
        assert_eq!(first["devices"][1], full["devices"][2]);
        assert_eq!(first["devices"][1]["tags"], json!([]));
        let rest = page(&text, &json!({"offset":2})).unwrap();
        assert_eq!(rest["devices"][0], full["devices"][3]);
        assert_eq!(rest["devices"][1], full["devices"][0]);
        assert!(rest["nextOffset"].is_null());
    }

    #[test]
    fn inventory_requires_objects_even_outside_the_page() {
        for text in [
            r#"[[{"id":"a"}]]"#,
            r#"{"devices":[{"id":"a"},["b"]]}"#,
            r#"{"devices":[{"id":"a"},null]}"#,
            r#"{"devices":{}}"#,
        ] {
            for args in [json!({}), json!({"limit":1}), json!({"query":"missing"})] {
                assert!(page(text, &args).is_err(), "{text} {args}");
            }
        }
    }
}
