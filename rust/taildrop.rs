use super::*;
use jiff::{SignedDuration, Timestamp};

fn unavailable(reason: &str) -> V {
    json!({"source":"unavailable","reason":reason,"enabled":null,"lastChanged":null})
}

fn last_change(data: &V, start: Timestamp, end: Timestamp) -> V {
    let logs = match data.get("logs") {
        Some(V::Array(rows)) => rows,
        Some(V::Null) => return unavailable("noEvents"),
        _ => return unavailable("invalidResponse"),
    };
    let mut latest = None;
    let mut enabled = None;
    let mut changed = None;
    for row in logs {
        if row["target"]["type"] != "TAILNET"
            || row["target"]["property"] != "FILE_SHARING"
            || !(row["error"].is_null() || row["error"] == "")
        {
            continue;
        }
        let value = match row["action"].as_str() {
            Some("ENABLE") => true,
            Some("DISABLE") => false,
            _ => continue,
        };
        let Some(time) = row["eventTime"].as_str() else {
            return unavailable("invalidResponse");
        };
        let Ok(at) = time.parse::<Timestamp>() else {
            return unavailable("invalidResponse");
        };
        if at < start || at > end {
            continue;
        }
        if latest.is_none_or(|previous| at > previous) {
            latest = Some(at);
            enabled = Some(value);
            changed = Some(time);
        } else if latest == Some(at) && enabled != Some(value) {
            enabled = None;
        }
    }
    if latest.is_none() {
        return unavailable("noEvents");
    }
    if enabled.is_none() {
        return unavailable("conflictingEvents");
    }
    json!({"source":"audit","enabled":enabled,"lastChanged":changed})
}

// Tailscale ipnstate.TaildropTargetStatus numeric codes. Keep future values unknown.
fn target_status(code: &V) -> &'static str {
    match code.as_u64() {
        Some(1) => "eligible",
        Some(2) => "noNetworkMap",
        Some(3) => "notRunning",
        Some(4) => "missingCapability",
        Some(5) => "offline",
        Some(6) => "noPeerInfo",
        Some(7) => "unsupportedOS",
        Some(8) => "noPeerAPI",
        Some(9) => "ownedByOtherUser",
        _ => "unknown",
    }
}
fn peer_text(v: &V) -> Option<&str> {
    v.as_str().filter(|x| !x.trim().is_empty())
}
fn destinations(local: &V, offset: usize, limit: usize) -> (V, Option<bool>) {
    let Some(peers) = local["Peer"].as_object() else {
        return (V::Null, None);
    };
    let mut devices: Vec<_> = peers
        .values()
        .map(|p| {
            let name = peer_text(&p["HostName"]).or_else(|| peer_text(&p["DNSName"]));
            (
                peer_text(&p["ID"]),
                name,
                target_status(&p["TaildropTarget"]),
            )
        })
        .collect();
    devices.sort_by_key(|(id, name, _)| id.or(*name).unwrap_or_default());
    let total = devices.len();
    let count = |status: &str| devices.iter().filter(|p| p.2 == status).count();
    let eligible = count("eligible");
    let ready = if eligible > 0 {
        Some(true)
    } else if count("unknown") > 0 {
        None
    } else {
        Some(false)
    };
    let page: Vec<_> = devices
        .iter()
        .skip(offset)
        .take(limit)
        .map(|(id, name, status)| json!({"id":id,"name":name,"status":status}))
        .collect();
    (
        json!({"total":total,"eligible":eligible,"offline":count("offline"),"ownedByOtherUser":count("ownedByOtherUser"),"devices":page,"nextOffset":(offset+limit<total).then_some(offset+limit)}),
        ready,
    )
}

impl Backend {
    pub(crate) async fn taildrop_status(&self, a: &V) -> Result<V> {
        let days = a["lookbackDays"].as_i64().unwrap_or(1);
        let ago = a["daysAgo"].as_i64().unwrap_or(0);
        ensure!(days + ago <= 90, "Choose a window within 90 days");
        let end = Timestamp::now() - SignedDuration::from_hours(ago * 24);
        let start = end - SignedDuration::from_hours(days * 24);
        let query = reqwest::Url::parse_with_params(
            "https://localhost/",
            [
                ("start", start.to_string()),
                ("end", end.to_string()),
                ("event", "TAILNET.ENABLE.FILE_SHARING".to_string()),
                ("event", "TAILNET.DISABLE.FILE_SHARING".to_string()),
            ],
        )?;
        let path = format!(
            "{}/logging/configuration?{}",
            self.tail,
            query.query().unwrap()
        );
        let (inventory, audit) = tokio::join!(self.raw_devices(false), self.get(&path));
        let mut policy = match audit {
            Ok(rows) => last_change(&rows, start, end),
            Err(e) => unavailable(api::failure_reason(&e)),
        };
        policy["start"] = json!(start.to_string());
        policy["end"] = json!(end.to_string());
        let mut reasons = json!({});
        if let Some(reason) = policy.get("reason") {
            reasons["administrativePolicy"] = reason.clone();
        }
        let local = match &inventory {
            Ok(rows) => {
                self.local_profile(self.tail.strip_prefix("tailnet/").unwrap_or_default(), rows)
                    .await
            }
            Err(_) => None,
        };
        let missing = if local.is_some() {
            "notReported"
        } else {
            inventory
                .as_ref()
                .err()
                .map(api::failure_reason)
                .unwrap_or("unavailableOrUnverified")
        };
        let local = local.unwrap_or_default();
        let capability = local["Self"]["CapMap"]
            .as_object()
            .map(|caps| caps.contains_key(summary::CAPABILITY));
        let (targets, ready) = destinations(
            &local,
            a["offset"].as_u64().unwrap_or(0) as usize,
            a["limit"].as_u64().unwrap_or(100) as usize,
        );
        let can_send = capability.and_then(|v| if v { ready } else { Some(false) });
        if capability.is_none() {
            reasons["localCapability"] = json!(missing);
        }
        if targets.is_null() {
            reasons["destinations"] = json!(missing);
        }
        Ok(
            json!({"observedAt":Timestamp::now().to_string(),"localCapability":capability,"canSendNow":can_send,
            "destinations":targets,"administrativePolicy":policy,"unavailableReasons":reasons,
            "sources":{"localCapability":if capability.is_some(){"cli"}else{"unavailable"},
                "destinations":if targets.is_null(){"unavailable"}else{"cli"},"administrativePolicy":policy["source"]}}),
        )
    }
}

#[test]
fn audit_preserves_precision_rejects_conflicts_and_skips_failures() {
    let start = "2026-01-01T00:00:00Z".parse().unwrap();
    let end = "2026-01-02T00:00:00Z".parse().unwrap();
    let row = |n, action| json!({"target":{"type":"TAILNET","property":"FILE_SHARING"},"action":action,"eventTime":format!("2026-01-01T00:00:00.00000000{n}Z")});
    let mut failed = row(3, "ENABLE");
    failed["error"] = json!("failure");
    let result = last_change(
        &json!({"logs":[row(2,"DISABLE"),failed,row(1,"ENABLE")]}),
        start,
        end,
    );
    assert_eq!(result["enabled"], false);
    assert_eq!(
        last_change(
            &json!({"logs":[row(2,"DISABLE"),row(2,"ENABLE")]}),
            start,
            end
        )["reason"],
        "conflictingEvents"
    );
    assert_eq!(
        last_change(&json!({"logs":null}), start, end)["reason"],
        "noEvents"
    );
    assert_eq!(
        last_change(&json!({}), start, end)["reason"],
        "invalidResponse"
    );
}
