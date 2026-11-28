mod common;

use std::path::PathBuf;

use mohdel_client::Client;
use mohdel_protocol::Prompt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixListener;

const REFUSAL_BODY: &str = r#"{"message":"request body exceeds maximum size","severity":"error","retryable":false,"type":"PROTOCOL_PAYLOAD_TOO_LARGE"}"#;

fn socket_path(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("mohdel-client-{name}-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

fn serve_once(path: &PathBuf, read_before: usize, status: &'static str, body: &'static str) {
    let listener = UnixListener::bind(path).unwrap();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut seen = 0;
        let mut chunk = vec![0u8; 64 * 1024];
        while seen < read_before {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            seen += n;
        }
        let response = format!(
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
    });
}

fn oversized_envelope() -> mohdel_protocol::CallEnvelope {
    mohdel_protocol::CallEnvelope {
        prompt: Prompt::Text("x".repeat(32 * 1024 * 1024)),
        ..common::envelope()
    }
}

#[tokio::test]
async fn a_refusal_sent_before_the_body_is_read_is_the_error() {
    let path = socket_path("refusal");
    serve_once(&path, 1024 * 1024, "413 Payload Too Large", REFUSAL_BODY);

    let error = Client::new(path.clone()).call(&oversized_envelope()).await.err().unwrap();
    let _ = std::fs::remove_file(&path);

    assert_eq!(error.kind.as_deref(), Some("PROTOCOL_PAYLOAD_TOO_LARGE"));
    assert!(!error.retryable);
}

#[tokio::test]
async fn a_200_to_a_request_cut_short_stays_a_network_error() {
    let path = socket_path("cut-200");
    serve_once(&path, 1024 * 1024, "200 OK", "{}");

    let error = Client::new(path.clone()).call(&oversized_envelope()).await.err().unwrap();
    let _ = std::fs::remove_file(&path);

    assert_eq!(error.kind.as_deref(), Some("NET_ERROR"));
    assert!(error.retryable);
}
