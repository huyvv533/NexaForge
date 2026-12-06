// SPDX-License-Identifier: Apache-2.0
//! Thin, auditable Tauri v2 shell for NexaForge Studio (`ADR-004`).
//! Zero orchestration business logic lives in Rust; all state, verification,
//! and SSE projections are served by `@nexaforge/core`'s loopback `StudioServer`
//! bound strictly to `127.0.0.1`.

use serde::Serialize;
use std::env;
use std::fs;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, State};

const DEFAULT_STUDIO_PORT: u16 = 7420;
const LOOPBACK_HOST: &str = "127.0.0.1";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackStudioConnection {
    pub host: String,
    pub port: u16,
    pub base_url: String,
    pub authenticated_url: String,
    pub reachable: bool,
}

struct ManagedSidecarState {
    child: Mutex<Option<Child>>,
    port: u16,
    nexaforge_dir: PathBuf,
}

fn resolve_studio_port() -> u16 {
    env::var("NEXAFORGE_STUDIO_PORT")
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_STUDIO_PORT)
}

fn resolve_nexaforge_dir() -> PathBuf {
    if let Ok(explicit) = env::var("NEXAFORGE_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".nexaforge")
}

fn is_loopback_port_listening(port: u16) -> bool {
    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

fn read_session_token(nexaforge_dir: &PathBuf) -> Option<String> {
    let token_path = nexaforge_dir.join("runtime").join("session.token");
    let raw = fs::read_to_string(token_path).ok()?;
    let token = raw.trim().to_string();
    if token.len() >= 16 {
        Some(token)
    } else {
        None
    }
}

fn spawn_loopback_server_if_needed(port: u16, nexaforge_dir: &PathBuf) -> Option<Child> {
    if is_loopback_port_listening(port) {
        return None;
    }

    let entry = env::var("NEXAFORGE_DESKTOP_SERVER_ENTRY").ok()?;
    let entry_path = PathBuf::from(entry.trim());
    if !entry_path.is_file() {
        return None;
    }

    let node_bin = env::var("NEXAFORGE_NODE_BINARY").unwrap_or_else(|_| String::from("node"));
    let mut cmd = Command::new(node_bin);
    cmd.arg(entry_path)
        .arg("--host")
        .arg(LOOPBACK_HOST)
        .arg("--port")
        .arg(port.to_string())
        .arg("--server-only")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    if let Ok(mut child) = cmd.spawn() {
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if is_loopback_port_listening(port) {
                return Some(child);
            }
            if let Ok(Some(_)) = child.try_wait() {
                return None;
            }
            std::thread::sleep(Duration::from_millis(60));
        }
        let _ = child.kill();
    } else {
        let _ = nexaforge_dir;
    }

    None
}

fn build_connection_snapshot(port: u16, nexaforge_dir: &PathBuf) -> LoopbackStudioConnection {
    let reachable = is_loopback_port_listening(port);
    let base_url = format!("http://{}:{}", LOOPBACK_HOST, port);
    let authenticated_url = match read_session_token(nexaforge_dir) {
        Some(token) => format!("{}/?token={}", base_url, token),
        None => base_url.clone(),
    };
    LoopbackStudioConnection {
        host: String::from(LOOPBACK_HOST),
        port,
        base_url,
        authenticated_url,
        reachable,
    }
}

#[tauri::command]
fn studio_connection_info(state: State<'_, ManagedSidecarState>) -> LoopbackStudioConnection {
    build_connection_snapshot(state.port, &state.nexaforge_dir)
}

pub fn run() {
    let port = resolve_studio_port();
    let nexaforge_dir = resolve_nexaforge_dir();
    let maybe_child = spawn_loopback_server_if_needed(port, &nexaforge_dir);

    let app = tauri::Builder::default()
        .manage(ManagedSidecarState {
            child: Mutex::new(maybe_child),
            port,
            nexaforge_dir: nexaforge_dir.clone(),
        })
        .invoke_handler(tauri::generate_handler![studio_connection_info])
        .setup(move |app_handle| {
            let snapshot = build_connection_snapshot(port, &nexaforge_dir);
            if snapshot.reachable {
                if let Some(window) = app_handle.get_webview_window("main") {
                    if let Ok(parsed) = snapshot.authenticated_url.parse() {
                        let _ = window.navigate(parsed);
                    }
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building NexaForge Studio Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<ManagedSidecarState>() {
                if let Ok(mut guard) = state.child.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        }
    });
}
