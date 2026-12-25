//! Persistent outbound TLS WebSocket tunnel client connecting to `VaultRelayDO`.

use crate::dispatch::dispatch_tunnel_request;
use crate::protocol::{
    TunnelHttpRequestFrame, TunnelSseEventFrame, TunnelVaultCommandFrame,
    TunnelVaultCommandResponseFrame,
};
use anyhow::Result;
use axum::Router;
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use hearth_server::state::SseEvent;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, watch};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

pub type RemoteCommandHandler = Arc<
    dyn Fn(
            TunnelVaultCommandFrame,
        ) -> Pin<Box<dyn Future<Output = TunnelVaultCommandResponseFrame> + Send>>
        + Send
        + Sync,
>;

fn emit_update_sse(
    events_tx: &broadcast::Sender<SseEvent>,
    status: &str,
    target_version: Option<&str>,
    error: Option<&str>,
) {
    let _ = events_tx.send(SseEvent {
        event: "vault_update_status".to_string(),
        data: serde_json::json!({
            "status": status,
            "current_version": crate::update::current_version(),
            "target_version": target_version,
            "error": error,
        }),
        timestamp: Utc::now().to_rfc3339(),
    });
}

pub type UpdateStartedCallback = Arc<dyn Fn(String) + Send + Sync>;
pub type UpdateFinishedCallback = Arc<dyn Fn(std::result::Result<(), String>) + Send + Sync>;

/// Builds the default handler for cloud-initiated `vault_command` frames (such as `trigger_update`).
/// Always verifies and installs updates using the agent's own pinned Ed25519 key and GitHub release check.
pub fn build_remote_command_handler(
    events_tx: broadcast::Sender<SseEvent>,
    on_update_started: Option<UpdateStartedCallback>,
    on_update_finished: Option<UpdateFinishedCallback>,
) -> RemoteCommandHandler {
    let updating = Arc::new(AtomicBool::new(false));
    Arc::new(move |frame: TunnelVaultCommandFrame| {
        let events_tx = events_tx.clone();
        let updating = updating.clone();
        let on_started = on_update_started.clone();
        let on_finished = on_update_finished.clone();
        Box::pin(async move {
            let current_version = crate::update::current_version().to_string();
            if frame.command != "trigger_update" {
                return TunnelVaultCommandResponseFrame {
                    kind: "vault_command_response".to_string(),
                    request_id: frame.request_id,
                    ok: false,
                    status: "unknown_command".to_string(),
                    current_version,
                    target_version: None,
                    message: None,
                    error: Some(format!("Unknown vault command: {}", frame.command)),
                };
            }

            if updating.load(Ordering::SeqCst) {
                return TunnelVaultCommandResponseFrame {
                    kind: "vault_command_response".to_string(),
                    request_id: frame.request_id,
                    ok: true,
                    status: "already_updating".to_string(),
                    current_version,
                    target_version: None,
                    message: Some("An update is already in progress.".to_string()),
                    error: None,
                };
            }

            if let Err(err) = crate::update::can_self_update() {
                return TunnelVaultCommandResponseFrame {
                    kind: "vault_command_response".to_string(),
                    request_id: frame.request_id,
                    ok: false,
                    status: "unsupported".to_string(),
                    current_version,
                    target_version: None,
                    message: None,
                    error: Some(err.to_string()),
                };
            }

            let release = match crate::update::check().await {
                Ok(r) => r,
                Err(err) => {
                    return TunnelVaultCommandResponseFrame {
                        kind: "vault_command_response".to_string(),
                        request_id: frame.request_id,
                        ok: false,
                        status: "error".to_string(),
                        current_version,
                        target_version: None,
                        message: None,
                        error: Some(format!("Failed to check for updates: {err}")),
                    };
                }
            };

            let target_version = release.tag().trim_start_matches('v').to_string();
            if !release.newer().unwrap_or(false) {
                return TunnelVaultCommandResponseFrame {
                    kind: "vault_command_response".to_string(),
                    request_id: frame.request_id,
                    ok: true,
                    status: "up_to_date".to_string(),
                    current_version,
                    target_version: Some(target_version),
                    message: Some("Hearth Vault is already up to date.".to_string()),
                    error: None,
                };
            }

            if updating
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return TunnelVaultCommandResponseFrame {
                    kind: "vault_command_response".to_string(),
                    request_id: frame.request_id,
                    ok: true,
                    status: "already_updating".to_string(),
                    current_version,
                    target_version: Some(target_version),
                    message: Some("An update is already in progress.".to_string()),
                    error: None,
                };
            }

            emit_update_sse(&events_tx, "installing", Some(&target_version), None);
            if let Some(cb) = &on_started {
                cb(release.tag().to_string());
            }

            let target_for_task = target_version.clone();
            tokio::spawn(async move {
                tracing::info!(target = %release.tag(), "starting remote-triggered vault update");
                match release.install(true).await {
                    Ok(()) => {
                        tracing::info!(target = %release.tag(), "remote update installed; restarting vault");
                        emit_update_sse(&events_tx, "restarting", Some(&target_for_task), None);
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        if let Some(cb) = on_finished {
                            cb(Ok(()));
                        }
                    }
                    Err(err) => {
                        let msg = err.to_string();
                        tracing::warn!(error = %msg, "remote-triggered vault update failed");
                        updating.store(false, Ordering::SeqCst);
                        emit_update_sse(&events_tx, "failed", Some(&target_for_task), Some(&msg));
                        if let Some(cb) = on_finished {
                            cb(Err(msg));
                        }
                    }
                }
            });

            TunnelVaultCommandResponseFrame {
                kind: "vault_command_response".to_string(),
                request_id: frame.request_id,
                ok: true,
                status: "updating".to_string(),
                current_version,
                target_version: Some(target_version),
                message: Some(
                    "Downloading, verifying signature, and installing Hearth Vault update…"
                        .to_string(),
                ),
                error: None,
            }
        })
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TunnelState {
    Stopped,
    Connecting,
    Connected,
    Reconnecting {
        retry_in_secs: u64,
        error: Option<String>,
    },
}

fn publish_state(tx: &Option<watch::Sender<TunnelState>>, state: TunnelState) {
    if let Some(sender) = tx {
        let _ = sender.send(state);
    }
}

pub async fn run_tunnel_forever(
    tunnel_url: String,
    vault_token: String,
    tunnel_auth_secret: String,
    router: Router,
    events_tx: broadcast::Sender<SseEvent>,
) {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let ctrl_c_shutdown = shutdown_tx.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            tracing::info!("received Ctrl+C, stopping Hearth Vault");
            let _ = ctrl_c_shutdown.send(true);
        }
    });
    let update_shutdown = shutdown_tx.clone();
    let cmd_handler = build_remote_command_handler(
        events_tx.clone(),
        None,
        Some(Arc::new(move |res| {
            if res.is_ok() {
                let _ = update_shutdown.send(true);
            }
        })),
    );
    run_tunnel_with_shutdown(
        tunnel_url,
        vault_token,
        tunnel_auth_secret,
        router,
        events_tx,
        None,
        shutdown_rx,
        Some(cmd_handler),
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
pub async fn run_tunnel_with_shutdown(
    tunnel_url: String,
    vault_token: String,
    tunnel_auth_secret: String,
    router: Router,
    events_tx: broadcast::Sender<SseEvent>,
    status_tx: Option<watch::Sender<TunnelState>>,
    mut shutdown_rx: watch::Receiver<bool>,
    remote_cmd_handler: Option<RemoteCommandHandler>,
) {
    let mut backoff_secs = 1u64;
    loop {
        if *shutdown_rx.borrow() {
            publish_state(&status_tx, TunnelState::Stopped);
            return;
        }

        publish_state(&status_tx, TunnelState::Connecting);
        tracing::info!(url = %tunnel_url, "connecting to Hearth Money vault relay");
        let last_error = match run_single_connection(
            &tunnel_url,
            &vault_token,
            &tunnel_auth_secret,
            router.clone(),
            events_tx.subscribe(),
            &status_tx,
            &mut shutdown_rx,
            remote_cmd_handler.clone(),
        )
        .await
        {
            Ok(()) => {
                if *shutdown_rx.borrow() {
                    publish_state(&status_tx, TunnelState::Stopped);
                    return;
                }
                tracing::info!("vault relay connection closed cleanly");
                backoff_secs = 1;
                None
            }
            Err(err) => {
                let msg = err.to_string();
                tracing::warn!(error = %msg, "vault relay disconnected");
                Some(msg)
            }
        };

        // Add bounded jitter (0-25% of backoff) to prevent thundering-herd reconnects on relay deploys.
        let jitter_ms = rand::Rng::gen_range(&mut rand::thread_rng(), 0..=(backoff_secs * 250).max(1));
        let sleep_dur = Duration::from_secs(backoff_secs) + Duration::from_millis(jitter_ms);
        publish_state(
            &status_tx,
            TunnelState::Reconnecting {
                retry_in_secs: backoff_secs,
                error: last_error,
            },
        );
        tracing::info!(retry_in_secs = backoff_secs, "reconnecting to vault relay");
        tokio::select! {
            _ = tokio::time::sleep(sleep_dur) => {}
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    publish_state(&status_tx, TunnelState::Stopped);
                    return;
                }
            }
        }
        backoff_secs = (backoff_secs * 2).min(60);
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_single_connection(
    tunnel_url: &str,
    vault_token: &str,
    tunnel_auth_secret: &str,
    router: Router,
    mut events_rx: broadcast::Receiver<SseEvent>,
    status_tx: &Option<watch::Sender<TunnelState>>,
    shutdown_rx: &mut watch::Receiver<bool>,
    remote_cmd_handler: Option<RemoteCommandHandler>,
) -> Result<()> {
    let mut req = tunnel_url.into_client_request()?;
    req.headers_mut().insert(
        http::header::AUTHORIZATION,
        http::HeaderValue::from_str(&format!("Bearer {vault_token}"))?,
    );
    req.headers_mut().insert(
        http::header::HeaderName::from_static("x-hearth-vault-version"),
        http::HeaderValue::from_str(crate::update::current_version())?,
    );
    req.headers_mut().insert(
        http::header::HeaderName::from_static("x-hearth-vault-os"),
        http::HeaderValue::from_static(std::env::consts::OS),
    );
    req.headers_mut().insert(
        http::header::HeaderName::from_static("x-hearth-vault-arch"),
        http::HeaderValue::from_static(std::env::consts::ARCH),
    );
    if remote_cmd_handler.is_some() {
        req.headers_mut().insert(
            http::header::HeaderName::from_static("x-hearth-vault-capabilities"),
            http::HeaderValue::from_static("remote_update"),
        );
    }

    // A 16 MiB import request takes just over 21 MiB after base64 framing.
    // Keep a bounded frame size with room for the verified request headers.
    let config = WebSocketConfig::default().max_frame_size(Some(24 << 20));
    let (ws_stream, _resp) = tokio::select! {
        res = connect_async_with_config(req, Some(config), false) => res?,
        _ = shutdown_rx.changed() => {
            if *shutdown_rx.borrow() {
                return Ok(());
            }
            return Ok(());
        }
    };
    tracing::info!("connected to Hearth Money vault relay");
    publish_state(status_tx, TunnelState::Connected);

    let (mut ws_write, mut ws_read) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();

    // Forward local SSE events to the relay for connected browser tabs.
    let sse_out = out_tx.clone();
    let sse_task = tokio::spawn(async move {
        while let Ok(evt) = events_rx.recv().await {
            let frame = TunnelSseEventFrame {
                kind: "sse_event".to_string(),
                event: evt.event,
                data: evt.data,
                timestamp: evt.timestamp,
            };
            if let Ok(text) = serde_json::to_string(&frame) {
                if sse_out.send(Message::Text(text.into())).is_err() {
                    break;
                }
            }
        }
    });

    // Edge-handled "ping" keepalive (Cloudflare Durable Object auto-responds "pong" without waking).
    let ping_out = out_tx.clone();
    let ping_task = tokio::spawn(async move {
        let ping_period = Duration::from_secs(25);
        let mut interval =
            tokio::time::interval_at(tokio::time::Instant::now() + ping_period, ping_period);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if ping_out.send(Message::Text("ping".into())).is_err() {
                break;
            }
        }
    });

    let write_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_write.send(msg).await.is_err() {
                break;
            }
        }
    });

    loop {
        let next_msg = tokio::select! {
            msg = ws_read.next() => msg,
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
        };

        let Some(msg) = next_msg else {
            break;
        };

        match msg? {
            Message::Text(text) => {
                if text.as_str() == "pong" {
                    continue;
                }
                // Inspect only the frame kind without copying a large CSV body.
                #[derive(serde::Deserialize)]
                struct Kind<'a> {
                    #[serde(rename = "type")]
                    name: &'a str,
                }
                match serde_json::from_str::<Kind<'_>>(&text).ok().map(|k| k.name) {
                    Some("http_request") => {
                        if let Ok(frame) = serde_json::from_str::<TunnelHttpRequestFrame>(&text) {
                            let r = router.clone();
                            let secret = tunnel_auth_secret.to_string();
                            let tx = out_tx.clone();
                            tokio::spawn(async move {
                                let resp = dispatch_tunnel_request(r, &secret, frame).await;
                                if let Ok(encoded) = serde_json::to_string(&resp) {
                                    let _ = tx.send(Message::Text(encoded.into()));
                                }
                            });
                        }
                    }
                    Some("vault_command") => {
                        if let Ok(frame) = serde_json::from_str::<TunnelVaultCommandFrame>(&text) {
                            let tx = out_tx.clone();
                            if let Some(handler) = remote_cmd_handler.clone() {
                                tokio::spawn(async move {
                                    let resp = handler(frame).await;
                                    if let Ok(encoded) = serde_json::to_string(&resp) {
                                        let _ = tx.send(Message::Text(encoded.into()));
                                    }
                                });
                            } else {
                                let resp = TunnelVaultCommandResponseFrame {
                                    kind: "vault_command_response".to_string(),
                                    request_id: frame.request_id,
                                    ok: false,
                                    status: "unsupported".to_string(),
                                    current_version: crate::update::current_version().to_string(),
                                    target_version: None,
                                    message: None,
                                    error: Some(
                                        "Remote vault commands are not enabled on this agent"
                                            .to_string(),
                                    ),
                                };
                                if let Ok(encoded) = serde_json::to_string(&resp) {
                                    let _ = tx.send(Message::Text(encoded.into()));
                                }
                            }
                        }
                    }
                    _ => {
                        tracing::debug!("ignored unknown frame from relay");
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    sse_task.abort();
    ping_task.abort();
    write_task.abort();
    Ok(())
}
