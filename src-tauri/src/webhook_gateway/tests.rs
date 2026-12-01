//! Loopback fixtures. Production refuses loopback addresses; these tests swap
//! in a resolver and address rule so the real request path can reach a local
//! TLS server that presents a certificate for `gateway.test`.

use super::*;
use crate::relay_admin::net::{Lookup, Resolve};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ID: &str = "0f5b8f2e-3c1a-4c7e-9a43-2b6f0d1e9a11";

struct Seen {
    head: String,
    body: Vec<u8>,
}

impl Seen {
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name)
                .then(|| value.trim().to_owned())
        })
    }
    fn request_line(&self) -> Vec<&str> {
        self.head.split_whitespace().take(2).collect()
    }
}

struct Fixture {
    port: u16,
    root: reqwest::Certificate,
    seen: Arc<Mutex<Vec<Seen>>>,
}

fn reply(status: &str, content_type: &str, body: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn json_reply(status: &str, body: &str) -> Vec<u8> {
    reply(status, "application/json", body)
}

async fn fixture(replies: Vec<Vec<u8>>) -> Fixture {
    let cert = rcgen::generate_simple_self_signed(vec!["gateway.test".into()]).unwrap();
    let root = reqwest::Certificate::from_der(cert.cert.der()).unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![cert.cert.der().clone()],
        rustls::pki_types::PrivateKeyDer::Pkcs8(cert.signing_key.serialize_der().into()),
    )
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        for reply in replies {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut tls) = acceptor.accept(tcp).await else {
                continue;
            };
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 4096];
            let split = loop {
                let n = tls.read(&mut chunk).await.unwrap();
                buffer.extend_from_slice(&chunk[..n]);
                if let Some(at) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                    break at;
                }
            };
            let mut request = Seen {
                head: String::from_utf8_lossy(&buffer[..split]).to_string(),
                body: buffer[split + 4..].to_vec(),
            };
            let length: usize = request
                .header("content-length")
                .map_or(0, |v| v.parse().unwrap());
            while request.body.len() < length {
                let n = tls.read(&mut chunk).await.unwrap();
                request.body.extend_from_slice(&chunk[..n]);
            }
            log.lock().unwrap().push(request);
            tls.write_all(&reply).await.unwrap();
            let _ = tls.shutdown().await;
        }
    });
    Fixture { port, root, seen }
}

struct Answer(Vec<IpAddr>);

impl Resolve for Answer {
    fn lookup<'a>(&'a self, _host: &'a str, port: u16) -> Lookup<'a> {
        let answers = self.0.iter().map(|ip| SocketAddr::new(*ip, port)).collect();
        Box::pin(async move { Ok(answers) })
    }
}

fn net(fixture: &Fixture, answer: &str) -> Net {
    let mut net = Net::custom(Arc::new(Answer(vec![answer.parse().unwrap()])), |ip| {
        ip.is_loopback()
    });
    net.root = Some(fixture.root.clone());
    net
}

fn origin(fixture: &Fixture) -> Url {
    Url::parse(&format!("https://gateway.test:{}", fixture.port)).unwrap()
}

fn token_event(seen: &Seen) -> nostr::event::Event {
    let token = seen.header("authorization").unwrap();
    serde_json::from_slice(
        &STANDARD
            .decode(token.strip_prefix("Nostr ").unwrap())
            .unwrap(),
    )
    .unwrap()
}

fn tag(event: &nostr::event::Event, name: &str) -> Option<String> {
    event.tags.iter().find_map(|t| {
        let t = t.as_slice();
        (t[0] == name).then(|| t[1].clone())
    })
}

#[tokio::test]
async fn put_signs_the_exact_url_method_and_serialized_body() {
    let fixture = fixture(vec![json_reply(
        "200 OK",
        r#"{"delivery_url":"https://gateway.test/webhooks/x","revision":2}"#,
    )])
    .await;
    let host = IdentityHost::fixture();
    let body = json!({ "provider": "pagerduty", "revision": 2, "secret": "s3cret & more" });
    let request = Request::put_integration(ID, &body).unwrap();
    let value = execute(
        &net(&fixture, "127.0.0.1"),
        &host,
        &origin(&fixture),
        &request,
    )
    .await
    .unwrap();
    assert_eq!(value["delivery_url"], "https://gateway.test/webhooks/x");
    let viewer = host.viewer().await.unwrap();
    let seen = fixture.seen.lock().unwrap();
    let seen = &seen[0];
    assert_eq!(
        seen.request_line(),
        ["PUT", format!("/v1/integrations/{ID}").as_str()]
    );
    assert_eq!(seen.header("content-type").unwrap(), "application/json");
    assert_eq!(serde_json::from_slice::<Value>(&seen.body).unwrap(), body);
    let event = token_event(seen);
    event.verify().unwrap();
    assert_eq!(event.kind.as_u16(), 27235);
    assert_eq!(event.pubkey.to_hex(), viewer);
    assert_eq!(
        tag(&event, "u").unwrap(),
        format!("{}v1/integrations/{ID}", origin(&fixture))
    );
    assert_eq!(tag(&event, "method").unwrap(), "PUT");
    assert_eq!(
        tag(&event, "payload").unwrap(),
        format!("{:x}", Sha256::digest(&seen.body))
    );
    assert!(tag(&event, "nonce").is_some());
}

#[tokio::test]
async fn a_rejection_carries_the_status_and_the_gateways_error_code() {
    let fixture = fixture(vec![
        json_reply("403 Forbidden", r#"{"error":"not_owner","detail":"x"}"#),
        json_reply("500 Internal Server Error", r#"{"error":"bad code!"}"#),
        reply("200 OK", "text/html", "<html>sign in</html>"),
        json_reply("200 OK", "[]"),
    ])
    .await;
    let host = IdentityHost::fixture();
    let net = net(&fixture, "127.0.0.1");
    let put = Request::put_integration(ID, &json!({})).unwrap();
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, Some(403));
    assert_eq!(failure.code.as_deref(), Some("not_owner"));
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!((failure.status, failure.code), (Some(500), None));
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!((failure.status, failure.code), (Some(200), None));
    let failure = execute(&net, &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, Some(200));
    assert!(failure.message.contains("unexpected"));
}

#[tokio::test]
async fn production_network_policy_refuses_a_loopback_gateway_before_sending() {
    let fixture = fixture(vec![]).await;
    let host = IdentityHost::fixture();
    let origin = Url::parse(&format!("https://127.0.0.1:{}", fixture.port)).unwrap();
    let put = Request::put_integration(ID, &json!({})).unwrap();
    let failure = execute(&Net::system(), &host, &origin, &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, None);
    assert!(fixture.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_answer_in_a_private_range_is_refused_before_sending() {
    let fixture = fixture(vec![]).await;
    let host = IdentityHost::fixture();
    let put = Request::put_integration(ID, &json!({})).unwrap();
    let failure = execute(&net(&fixture, "10.0.0.7"), &host, &origin(&fixture), &put)
        .await
        .unwrap_err();
    assert_eq!(failure.status, None);
    assert!(fixture.seen.lock().unwrap().is_empty());
}

#[test]
fn a_put_builds_only_the_integration_route() {
    let origin = Url::parse("https://gateway.example.com").unwrap();
    let put = Request::put_integration(&ID.to_uppercase(), &json!({ "a": 1 }))
        .unwrap()
        .build(&origin)
        .unwrap();
    assert_eq!(
        put.url.as_str(),
        format!("https://gateway.example.com/v1/integrations/{ID}")
    );
    assert_eq!(put.body, br#"{"a":1}"#);
}

#[test]
fn a_put_needs_a_uuid_and_a_bounded_json_object() {
    for id in [
        "",
        "../providers",
        "0f5b8f2e3c1a4c7e9a432b6f0d1e9a11",
        &format!("{ID}/x"),
        &format!("{ID}?x=1"),
    ] {
        assert!(Request::put_integration(id, &json!({})).is_err(), "{id}");
    }
    for body in [json!([]), json!("x"), json!(null), json!(1)] {
        assert!(Request::put_integration(ID, &body).is_err(), "{body}");
    }
    let large = json!({ "secret": "x".repeat(BODY_MAX) });
    assert!(Request::put_integration(ID, &large).is_err());
}

#[test]
fn a_public_gateway_origin_is_advertised_and_others_are_not() {
    let advertised = |value: Value| {
        gateway(&json!({ "webhook_gateway_api": value }))
            .map(|origin| origin.origin().ascii_serialization())
    };
    assert_eq!(
        advertised(json!("https://hooks.example.com")).as_deref(),
        Some("https://hooks.example.com")
    );
    for bad in [
        json!("http://hooks.example.com"),
        json!("https://hooks.example.com/v1"),
        json!("https://user@hooks.example.com"),
        json!("https://10.0.0.1"),
        json!("https://localhost"),
        json!("https://127.0.0.1"),
        json!(7),
    ] {
        assert_eq!(advertised(bad.clone()), None, "{bad}");
    }
    assert!(gateway(&json!({})).is_none());
}
