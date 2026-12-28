use super::*;
use axum::{
    Router,
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    serve::ListenerExt,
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

struct HttpAccess {
    expected: String,
    hosts: Vec<String>,
    origins: Vec<String>,
    buckets: Mutex<HashMap<IpAddr, (Instant, u32)>>,
}

impl HttpAccess {
    fn from_settings() -> Result<Self> {
        let token = setting("MCP_HTTP_BEARER_TOKEN", "");
        ensure!(token.len() >= 32, "HTTP bearer requires 32 characters");
        let hosts = setting("MCP_ALLOWED_HOSTS", "")
            .split(',')
            .map(str::trim)
            .filter_map(|s| {
                s.parse::<std::net::Ipv6Addr>()
                    .ok()
                    .map(|ip| ip.to_string())
                    .or_else(|| hostname(s))
            })
            .collect();
        let origins = setting("MCP_ALLOWED_ORIGINS", "")
            .split(',')
            .map(str::trim)
            .filter(|origin| {
                reqwest::Url::parse(origin).is_ok_and(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.origin().ascii_serialization() == *origin
                })
            })
            .map(str::to_owned)
            .collect();
        Ok(Self {
            expected: format!("Bearer {token}"),
            hosts,
            origins,
            buckets: Mutex::default(),
        })
    }

    fn check_quota(&self, ip: IpAddr) -> Result<(), StatusCode> {
        let mut map = self
            .buckets
            .lock()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        map.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(60));
        let count = &mut map.entry(ip).or_insert_with(|| (Instant::now(), 0)).1;
        if *count >= 120 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        *count += 1;
        Ok(())
    }

    fn check_host(&self, headers: &HeaderMap) -> Result<(), StatusCode> {
        let name = headers
            .get("host")
            .and_then(|v| v.to_str().ok())
            .and_then(hostname)
            .ok_or(StatusCode::FORBIDDEN)?;
        if matches!(name.as_str(), "localhost" | "127.0.0.1" | "::1")
            || name.ends_with(".ts.net")
            || self.hosts.contains(&name)
        {
            return Ok(());
        }
        Err(StatusCode::FORBIDDEN)
    }

    fn checked_origin(&self, headers: &HeaderMap) -> Result<Option<HeaderValue>, StatusCode> {
        let mut values = headers.get_all("origin").iter();
        let Some(origin) = values.next() else {
            return Ok(None);
        };
        if values.next().is_some()
            || !self
                .origins
                .iter()
                .any(|s| s.as_bytes() == origin.as_bytes())
        {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(Some(origin.clone()))
    }

    fn authenticated(&self, headers: &HeaderMap) -> bool {
        headers
            .get("authorization")
            .is_some_and(|s| bool::from(s.as_bytes().ct_eq(self.expected.as_bytes())))
    }
}

fn preflight() -> Response {
    (StatusCode::NO_CONTENT, [
        ("access-control-allow-methods", "POST"),
        ("access-control-allow-headers", "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID"),
        ("access-control-max-age", "600"),
    ]).into_response()
}

async fn guard(
    State(access): State<Arc<HttpAccess>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    if req.uri().path() == "/health" {
        return Ok(next.run(req).await);
    }
    access.check_quota(addr.ip())?;
    access.check_host(req.headers())?;
    let origin = access.checked_origin(req.headers())?;
    let mut response = if req.method() == "OPTIONS" && origin.is_some() {
        preflight()
    } else if !access.authenticated(req.headers()) {
        StatusCode::UNAUTHORIZED.into_response()
    } else if req.method() != "POST" {
        StatusCode::METHOD_NOT_ALLOWED.into_response()
    } else {
        next.run(req).await
    };
    response
        .headers_mut()
        .append("vary", HeaderValue::from_static("Origin"));
    if let Some(origin) = origin {
        response
            .headers_mut()
            .insert("access-control-allow-origin", origin);
    }
    Ok(response)
}

pub async fn serve(server: Server, host: String, port: u16) -> Result<()> {
    let access = Arc::new(HttpAccess::from_settings()?);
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
        .layer(middleware::from_fn_with_state(access, guard));

    ensure!(port != 0, "Invalid port");
    let listener = tokio::net::TcpListener::bind((host, port)).await?;
    axum::serve(
        listener.tap_io(|stream| {
            let _ = stream.set_nodelay(true);
        }),
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{HeaderMap, HeaderValue, HttpAccess, StatusCode, hostname, probe_address};

    #[test]
    fn preflight_requires_a_trusted_host_and_one_allowed_origin() {
        let access = HttpAccess {
            expected: "Bearer fixture".into(),
            hosts: vec!["server.test".into()],
            origins: vec!["https://client.test".into()],
            buckets: Default::default(),
        };
        let mut headers = HeaderMap::new();
        let origin = HeaderValue::from_static("https://client.test");
        headers.insert("origin", origin.clone());
        headers.insert("host", HeaderValue::from_static("other.test"));
        assert_eq!(access.check_host(&headers), Err(StatusCode::FORBIDDEN));
        headers.insert("host", HeaderValue::from_static("server.test:3000"));
        assert!(access.check_host(&headers).is_ok());
        assert_eq!(access.checked_origin(&headers), Ok(Some(origin.clone())));
        headers.append("origin", origin);
        assert_eq!(access.checked_origin(&headers), Err(StatusCode::FORBIDDEN));
    }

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
