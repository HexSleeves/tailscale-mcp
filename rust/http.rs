use super::*;
use axum::{
    Router,
    extract::{ConnectInfo, Request},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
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
pub async fn serve(server: Server, host: String, port: u16) -> Result<()> {
    let token = env::var("MCP_HTTP_BEARER_TOKEN")?;
    ensure!(token.len() >= 32, "HTTP bearer requires 32 characters");
    let expected = Arc::new(format!("Bearer {token}"));
    let hosts = Arc::new(setting("MCP_ALLOWED_HOSTS", "").to_lowercase());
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
                {
                    let mut map = buckets.lock().unwrap();
                    map.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(60));
                    let count = &mut map.entry(addr.ip()).or_insert((Instant::now(), 0)).1;
                    *count += 1;
                    if *count > 120 {
                        return Err(StatusCode::TOO_MANY_REQUESTS);
                    }
                }
                if req.uri().path() != "/health" {
                    let h = req.headers();
                    let host = h
                        .get("host")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.parse::<axum::http::uri::Authority>().ok())
                        .ok_or(StatusCode::FORBIDDEN)?;
                    let name = host.host().to_lowercase();
                    if !matches!(name.as_str(), "localhost" | "127.0.0.1" | "[::1]")
                        && !name.ends_with(".ts.net")
                        && !hosts.split(',').any(|s| s.trim() == name)
                    {
                        return Err(StatusCode::FORBIDDEN);
                    }
                    for origin in h.get_all("origin") {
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
                    if !h
                        .get("authorization")
                        .is_some_and(|s| bool::from(s.as_bytes().ct_eq(expected.as_bytes())))
                    {
                        return Err(StatusCode::UNAUTHORIZED);
                    }
                    if req.method() != "POST" {
                        return Err(StatusCode::METHOD_NOT_ALLOWED);
                    }
                }
                Ok::<Response, StatusCode>(next.run(req).await)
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
