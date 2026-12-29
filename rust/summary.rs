use super::*;
use std::collections::HashSet;

pub(crate) const CAPABILITY: &str = "https://tailscale.com/cap/file-sharing";
const ORIGINAL_FIELDS: [&str; 6] = [
    "name",
    "organization",
    "dns",
    "magicDNS",
    "fileSharing",
    "networkLockEnabled",
];

fn text(v: &V) -> Option<&str> {
    v.as_str().filter(|s| !s.trim().is_empty())
}

fn stable_id(s: &str) -> bool {
    s.starts_with('T')
        && s.ends_with("CNTRL")
        && s.len() > 6
        && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn matched_profile(status: &V, selector: &str, devices: &[V]) -> bool {
    let Some(id) = text(&status["CurrentTailnet"]["StableID"]) else {
        return false;
    };
    let Some(node) = text(&status["Self"]["ID"]) else {
        return false;
    };
    if !stable_id(id) || status["BackendState"] != "Running" || status["Self"]["Online"] != true {
        return false;
    }
    if stable_id(selector) {
        return selector == id;
    }
    // Shared nodes can appear in multiple tailnets. Only a member proves identity.
    devices
        .iter()
        .any(|d| d["nodeId"] == node && d["isExternal"] == false)
}

struct Summary(V);

impl Summary {
    fn add(&mut self, key: &str, value: Option<V>, source: &str) {
        if let Some(value) = value {
            self.0[key] = value;
            self.0["sources"][key] = json!(source);
        } else {
            self.0["sources"][key] = json!("unavailable");
        }
    }

    fn sharing(&mut self, settings: &V, local: &V) {
        let policy = settings["fileSharing"].as_bool().map(V::Bool);
        self.add("fileSharing", policy.clone(), "rest");
        self.add("fileSharingPolicyEnabled", policy, "rest");
        let cap = local["Self"]["CapMap"]
            .as_object()
            .map(|caps| V::Bool(caps.contains_key(CAPABILITY)));
        self.add("fileSharingAvailable", cap, "cli");
    }

    fn finish(mut self, settings_available: bool) -> V {
        // Preserve the v2.0 completeness contract. New optional fields have their own sources.
        let missing: Vec<_> = if settings_available {
            ORIGINAL_FIELDS
                .into_iter()
                .filter(|key| self.0[*key].is_null())
                .collect()
        } else {
            vec!["settings"]
        };
        self.0["complete"] = json!(missing.is_empty());
        self.0["unavailable"] = json!(missing);
        self.0
    }
}

impl Backend {
    async fn cli_json(&self, args: &[&str]) -> Option<V> {
        let raw = self
            .cli(args.iter().map(|s| s.to_string()).collect())
            .await
            .ok()?;
        serde_json::from_str(&raw).ok()
    }

    pub(crate) async fn local_profile(&self, selector: &str, devices: &[V]) -> Option<V> {
        if !stable_id(selector) && !devices.iter().any(|d| d["isExternal"] == false) {
            return None;
        }
        let status = self.cli_json(&["status", "--json"]).await?;
        matched_profile(&status, selector, devices).then_some(status)
    }

    async fn lock_enabled(&self, profile: &V) -> Option<bool> {
        let enabled = self.cli_json(&["lock", "status", "--json"]).await?["Enabled"].as_bool()?;
        // The active account can change while the lock command runs.
        let after = self.cli_json(&["status", "--json"]).await?;
        (after["BackendState"] == "Running"
            && after["Self"]["Online"] == true
            && after["Self"]["ID"] == profile["Self"]["ID"]
            && after["CurrentTailnet"]["StableID"] == profile["CurrentTailnet"]["StableID"])
            .then_some(enabled)
    }

    async fn organization_tailnet(&self, id: Option<&str>) -> std::result::Result<V, &'static str> {
        let id = id.ok_or("noVerifiedId")?;
        let base = "organizations/-/tailnets";
        let mut path = base.to_owned();
        let mut seen = HashSet::new();
        for _ in 0..10 {
            let page = self.get(&path).await.map_err(|e| api::failure_reason(&e))?;
            let rows = page["tailnets"].as_array().ok_or("invalidResponse")?;
            if let Some(row) = rows.iter().find(|row| row["id"] == id) {
                return Ok(row.clone());
            }
            let cursor = text(&page["cursor"]).ok_or("noMatch")?;
            if !seen.insert(cursor.to_owned()) {
                return Err("noMatch");
            }
            let query = reqwest::Url::parse_with_params("https://localhost/", [("cursor", cursor)])
                .map_err(|_| "invalidResponse")?;
            path = format!("{base}?{}", query.query().ok_or("invalidResponse")?);
        }
        Err("pageLimit")
    }

    pub(crate) async fn file_sharing_status(&self) -> V {
        let path = format!("{}/settings", self.tail);
        let (settings, devices) = tokio::join!(self.get(&path), self.raw_devices(false));
        let mut out = Summary(json!({"sources":{}}));
        let local = match devices {
            Ok(rows) => {
                self.local_profile(
                    self.tail.strip_prefix("tailnet/").unwrap_or_default(),
                    &rows,
                )
                .await
            }
            Err(_) => None,
        };
        out.sharing(&settings.unwrap_or_default(), &local.unwrap_or_default());
        out.0
    }

    pub(crate) async fn summary(&self) -> Result<V> {
        let settings_path = format!("{}/settings", self.tail);
        let dns_path = format!("{}/dns/configuration", self.tail);
        let (settings, dns, devices) = tokio::join!(
            self.get(&settings_path),
            self.get(&dns_path),
            self.raw_devices(false)
        );
        let devices = devices?;
        let selector = self.tail.strip_prefix("tailnet/").unwrap_or_default();
        let local = self
            .local_profile(selector, &devices)
            .await
            .unwrap_or_default();
        let net = &local["CurrentTailnet"];
        let id = if stable_id(selector) {
            Some(selector)
        } else {
            text(&net["StableID"])
        };
        let mut reasons = json!({});
        if let Err(err) = &settings {
            reasons["settings"] = json!(api::failure_reason(err));
        }
        let settings = settings.unwrap_or_default();
        if !settings.is_object() && reasons["settings"].is_null() {
            reasons["settings"] = json!("invalidResponse");
        }
        let dns = dns
            .ok()
            .filter(V::is_object)
            .unwrap_or_else(|| settings["dns"].clone());
        let (org, lock, magic) = tokio::join!(
            self.organization_tailnet(id),
            async {
                if local.is_object() {
                    self.lock_enabled(&local).await
                } else {
                    None
                }
            },
            async {
                if let Some(value) = dns["preferences"]["magicDNS"].as_bool() {
                    return Some(value);
                }
                self.get(&format!("{}/dns/preferences", self.tail))
                    .await
                    .ok()
                    .and_then(|v| v["magicDNS"].as_bool())
                    .or_else(|| settings["magicDNSEnabled"].as_bool())
            }
        );
        if let Err(reason) = &org {
            reasons["organizationId"] = json!(reason);
        }
        let org = org.unwrap_or_default();
        let mut out = Summary(
            json!({"source":"rest","devices":inventory::normalize_devices(devices,true)?,"sources":{"devices":"rest"}}),
        );
        out.add(
            "id",
            id.map(V::from),
            if org.is_object() {
                "rest"
            } else if stable_id(selector) {
                "configured"
            } else {
                "cli"
            },
        );
        out.add("organizationId", text(&org["orgId"]).map(V::from), "rest");
        let label = setting("TAILSCALE_ORGANIZATION_NAME", "");
        let label = label.trim();
        if label.is_empty() {
            out.add(
                "organization",
                text(&settings["organization"]).map(V::from),
                "rest",
            );
        } else {
            out.add("organization", Some(json!(label)), "configured");
        }
        let legacy = setting("TAILSCALE_LEGACY_ID", "");
        let legacy = legacy.trim();
        if legacy.is_empty() {
            reasons["legacyId"] = json!("notConfigured");
        }
        out.0["sources"]["legacyId"] = json!(if legacy.is_empty() {
            "unavailable"
        } else {
            "configured"
        });
        let suffix = text(&net["MagicDNSSuffix"]);
        out.0["sources"]["dnsSuffix"] = json!(if suffix.is_some() {
            "cli"
        } else {
            "unavailable"
        });
        let name = text(&org["displayName"]).or_else(|| text(&settings["name"]));
        out.add(
            "name",
            name.or_else(|| text(&net["Name"])).map(V::from),
            if name.is_some() { "rest" } else { "cli" },
        );
        out.add("dns", dns.is_object().then_some(dns), "rest");
        out.add(
            "magicDNS",
            magic
                .or_else(|| net["MagicDNSEnabled"].as_bool())
                .map(V::Bool),
            if magic.is_some() { "rest" } else { "cli" },
        );
        out.sharing(&settings, &local);
        out.add(
            "networkLockEnabled",
            lock.or_else(|| settings["networkLockEnabled"].as_bool())
                .map(V::Bool),
            if lock.is_some() { "cli" } else { "rest" },
        );
        if out.0["organizationId"].is_null() && reasons["organizationId"].is_null() {
            reasons["organizationId"] = json!("notReported");
        }
        if out.0["organization"].is_null() {
            reasons["organization"] = json!(reasons["settings"].as_str().unwrap_or("notReported"));
        }
        if out.0["fileSharing"].is_null() {
            reasons["fileSharingPolicyEnabled"] =
                json!(reasons["settings"].as_str().unwrap_or("unsupported"));
        }
        if local.is_null() {
            reasons["localProfile"] = json!("unavailableOrUnverified");
        }
        out.0["unavailableReasons"] = reasons;
        out.0["identity"] = json!({"tailnetId":id,"displayName":out.0["name"],"organizationId":out.0["organizationId"],"organizationName":out.0["organization"],"legacyId":(!legacy.is_empty()).then_some(legacy),"dnsSuffix":suffix});
        Ok(out.finish(settings.is_object()))
    }
}
