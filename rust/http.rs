use super::*;
use axum::{
    Router,
    extract::{ConnectInfo, Request},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use rmcp::transport::streamable_http_server::{
    StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Mutex,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
fn hostname(value: &str) -> Option<String> {
    let authority = value.parse::<axum::http::uri::Authority>().ok()?;
    let host = authority.host();
    let suffix = value.strip_prefix(host)?;
    if !suffix.is_empty() {
        let port = suffix.strip_prefix(':')?;
        if !port.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        port.parse::<u16>().ok()?;
    }
    if let Some(ip) = host.strip_prefix('[') {
        return Some(
            ip.strip_suffix(']')?
                .parse::<std::net::Ipv6Addr>()
                .ok()?
                .to_string(),
        );
    }
    if host.split('.').any(|label| {
        label.is_empty()
            || !label
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    }) {
        return None;
    }
    Some(host.to_ascii_lowercase())
}
fn probe_address(addr: SocketAddr) -> SocketAddr {
    match addr.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => {
            (std::net::Ipv4Addr::LOCALHOST, addr.port()).into()
        }
        IpAddr::V6(ip) if ip.is_unspecified() => {
            (std::net::Ipv6Addr::LOCALHOST, addr.port()).into()
        }
        _ => addr,
    }
}

pub async fn probe(host: &str, port: u16) -> Result<()> {
    let target = tokio::net::lookup_host((host, port))
        .await?
        .next()
        .context("No health probe address")?;
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()?
        .get(format!("http://{}/health", probe_address(target)))
        .send()
        .await?;
    ensure!(
        response.status().is_success(),
        "Health check failed with {}",
        response.status()
    );
    Ok(())
}

pub async fn serve(server: Server, host: String, port: u16) -> Result<()> {
    let token = setting("MCP_HTTP_BEARER_TOKEN", "");
    ensure!(token.len() >= 32, "HTTP bearer requires 32 characters");
    let expected = Arc::new(format!("Bearer {token}"));
    let hosts = Arc::new(
        setting("MCP_ALLOWED_HOSTS", "")
            .split(',')
            .map(str::trim)
            .filter_map(|s| {
                s.parse::<std::net::Ipv6Addr>()
                    .ok()
                    .map(|ip| ip.to_string())
                    .or_else(|| hostname(s))
            })
            .collect::<Vec<_>>(),
    );
    let origins = Arc::new(setting("MCP_ALLOWED_ORIGINS", ""));
    let buckets = Arc::new(Mutex::new(HashMap::<IpAddr, (Instant, u32)>::new()));
    let guard = middleware::from_fn(
        move |ConnectInfo(addr): ConnectInfo<SocketAddr>, req: Request, next: Next| {
            let (expected, hosts, origins, buckets) = (
                expected.clone(),
                hosts.clone(),
                origins.clone(),
                buckets.clone(),
            );
            async move {
                if req.uri().path() == "/health" {
                    return Ok(next.run(req).await);
                }
                {
                    let mut map = buckets.lock().unwrap();
                    map.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(60));
                    let count = &mut map.entry(addr.ip()).or_insert((Instant::now(), 0)).1;
                    *count += 1;
                    if *count > 120 {
                        return Err(StatusCode::TOO_MANY_REQUESTS);
                    }
                }

                let h = req.headers();
                let name = h
                    .get("host")
                    .and_then(|v| v.to_str().ok())
                    .and_then(hostname)
                    .ok_or(StatusCode::FORBIDDEN)?;

                if !matches!(name.as_str(), "localhost" | "127.0.0.1" | "::1")
                    && !name.ends_with(".ts.net")
                    && !hosts.contains(&name)
                {
                    return Err(StatusCode::FORBIDDEN);
                }
                let mut values = h.get_all("origin").iter();
                let origin = values.next().cloned();
                if values.next().is_some() {
                    return Err(StatusCode::FORBIDDEN);
                }
                if let Some(origin) = &origin {
                    let o = origin.to_str().map_err(|_| StatusCode::FORBIDDEN)?;
                    if !origins.split(',').any(|s| s.trim() == o)
                        || !reqwest::Url::parse(o).is_ok_and(|u| {
                            matches!(u.scheme(), "http" | "https")
                                && u.origin().ascii_serialization() == o
                        })
                    {
                        return Err(StatusCode::FORBIDDEN);
                    }
                }
                let mut response: Response = if req.method() == "OPTIONS" && origin.is_some() {
                    let mut preflight = StatusCode::NO_CONTENT.into_response();
                    let headers = preflight.headers_mut();
                    headers.insert("access-control-allow-methods", "POST".parse().unwrap());
                    headers.insert("access-control-allow-headers", "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID".parse().unwrap());
                    headers.insert("access-control-max-age", "600".parse().unwrap());
                    preflight
                } else if !h
                    .get("authorization")
                    .is_some_and(|s| bool::from(s.as_bytes().ct_eq(expected.as_bytes())))
                {
                    StatusCode::UNAUTHORIZED.into_response()
                } else if req.method() != "POST" {
                    StatusCode::METHOD_NOT_ALLOWED.into_response()
                } else {
                    next.run(req).await
                };
                response
                    .headers_mut()
                    .append("vary", "Origin".parse().unwrap());
                if let Some(origin) = origin {
                    response
                        .headers_mut()
                        .insert("access-control-allow-origin", origin);
                }
                Ok::<Response, StatusCode>(response)
            }
        },
    );
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts(Vec::<String>::new())
        .with_max_request_body_bytes(1048576);
    let service: StreamableHttpService<Server, LocalSessionManager> =
        StreamableHttpService::new(move || Ok(server.clone()), Default::default(), config);
    let app = Router::new()
        .route(
            "/health",
            get(|| async { axum::Json(json!({"status":"ok"})) }),
        )
        .route_service("/mcp", service)
        .layer(guard);

    ensure!(port != 0, "Invalid port");
    let listener = tokio::net::TcpListener::bind((host, port)).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{hostname, probe_address};
    #[test]
    fn probe_follows_the_bind_address() {
        for (bind, expected) in [
            ("0.0.0.0:3123", "127.0.0.1:3123"),
            ("[::]:3123", "[::1]:3123"),
            ("[::1]:3123", "[::1]:3123"),
            ("127.0.0.2:3123", "127.0.0.2:3123"),
        ] {
            assert_eq!(probe_address(bind.parse().unwrap()).to_string(), expected);
        }
    }
    #[test]
    fn authority_must_have_one_host_and_an_optional_port() {
        assert_eq!(hostname("[FD7A::1]:3000").as_deref(), Some("fd7a::1"));
        assert_eq!(hostname("Dev.TS.net").as_deref(), Some("dev.ts.net"));
        for s in [
            "",
            ":3000",
            "user@localhost",
            "[::1]extra",
            "localhost:bad",
            "[host]",
            "localhost:65536",
        ] {
            assert_eq!(hostname(s), None, "{s}");
        }
    }
}
