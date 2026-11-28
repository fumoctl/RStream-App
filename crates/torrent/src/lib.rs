//! Safe Rust client for the unified Go `anacrolix/torrent` engine (`TorrentRPC`),
//! providing ring-buffer HTTP Range streaming, resumable file downloads,
//! full-protocol VPN socket binding (TCP + uTP + UDP/HTTP trackers + Mainline DHT),
//! killswitch enforcement, and 60s RAM-only magnet leak probing.

use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;

const GIB: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeakProbeStatus {
    pub active: bool,
    pub bound_interface: Option<String>,
    pub trackers_total: usize,
    pub trackers_contacted: usize,
    pub trackers_ok: usize,
    pub remaining_secs: u64,
    pub summary: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkInterface {
    pub name: String,
    pub addrs: Vec<String>,
    pub is_up: bool,
    pub is_vpn_like: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VpnPolicy {
    pub killswitch: bool,
    pub bind_interface: Option<String>,
}

#[derive(Clone, Debug)]
pub struct TorrentConfig {
    pub cache_budget_bytes: u64,
    pub free_space_reserve_bytes: u64,
    pub metadata_timeout: Duration,
}

impl Default for TorrentConfig {
    fn default() -> Self {
        Self {
            cache_budget_bytes: 384 * 1024 * 1024,
            free_space_reserve_bytes: GIB,
            metadata_timeout: Duration::from_secs(90),
        }
    }
}

#[derive(Default)]
struct AndroidVpnSnapshot {
    active: bool,
    iface: Option<String>,
    net_handle: u64,
    addrs: Vec<String>,
    dns_servers: Vec<IpAddr>,
}

static ANDROID_VPN_STATE: StdMutex<AndroidVpnSnapshot> = StdMutex::new(AndroidVpnSnapshot {
    active: false,
    iface: None,
    net_handle: 0,
    addrs: Vec::new(),
    dns_servers: Vec::new(),
});

static ENGINE_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn set_android_vpn_state(active: bool, iface_name: Option<String>) {
    set_android_vpn_state_with_addrs(active, iface_name, 0, Vec::new(), Vec::new());
}

pub fn set_android_vpn_state_with_handle(
    active: bool,
    iface_name: Option<String>,
    net_handle: u64,
) {
    set_android_vpn_state_with_addrs(active, iface_name, net_handle, Vec::new(), Vec::new());
}

pub fn set_android_vpn_state_full(
    active: bool,
    iface_name: Option<String>,
    net_handle: u64,
    dns_servers: Vec<IpAddr>,
) {
    set_android_vpn_state_with_addrs(active, iface_name, net_handle, Vec::new(), dns_servers);
}

pub fn set_android_vpn_state_with_addrs(
    active: bool,
    iface_name: Option<String>,
    net_handle: u64,
    link_addrs: Vec<String>,
    dns_servers: Vec<IpAddr>,
) {
    let iface = iface_name.and_then(|s| {
        let t = s.trim();
        (!t.is_empty()).then(|| t.to_owned())
    });
    let effective_handle = if active { net_handle } else { 0 };
    let dns_strings: Vec<String> = if active {
        dns_servers.iter().map(ToString::to_string).collect()
    } else {
        Vec::new()
    };
    let clean_addrs = if active { link_addrs } else { Vec::new() };

    if let Ok(mut guard) = ANDROID_VPN_STATE.lock() {
        *guard = AndroidVpnSnapshot {
            active,
            iface: iface.clone(),
            net_handle: effective_handle,
            addrs: clean_addrs.clone(),
            dns_servers: if active { dns_servers } else { Vec::new() },
        };
    }

    let _ = rstream_rclone::torrent_rpc(
        "set_android_vpn_state",
        json!({
            "active": active,
            "iface": iface.unwrap_or_default(),
            "net_handle": effective_handle,
            "addrs": clean_addrs,
            "dns_servers": dns_strings,
        }),
    );
}

pub fn android_vpn_state() -> (bool, Option<String>) {
    ANDROID_VPN_STATE
        .lock()
        .map(|g| (g.active, g.iface.clone()))
        .unwrap_or((false, None))
}

pub fn android_vpn_network_handle() -> u64 {
    ANDROID_VPN_STATE.lock().map(|g| g.net_handle).unwrap_or(0)
}

pub fn android_vpn_addrs() -> Vec<String> {
    ANDROID_VPN_STATE
        .lock()
        .map(|g| g.addrs.clone())
        .unwrap_or_default()
}

pub fn android_vpn_dns_servers() -> Vec<IpAddr> {
    ANDROID_VPN_STATE
        .lock()
        .map(|g| g.dns_servers.clone())
        .unwrap_or_default()
}

pub fn list_interfaces() -> Vec<NetworkInterface> {
    rstream_rclone::torrent_rpc("list_interfaces", json!({}))
        .and_then(|v| serde_json::from_value(v).context("invalid list_interfaces payload"))
        .unwrap_or_default()
}

fn normalize_policy(policy: VpnPolicy) -> VpnPolicy {
    VpnPolicy {
        killswitch: policy.killswitch,
        bind_interface: policy
            .bind_interface
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
    }
}

pub struct TorrentEngine {
    engine_id: String,
    cache_dir: PathBuf,
    config: TorrentConfig,
    policy: StdMutex<VpnPolicy>,
    prep_cancel: StdMutex<CancellationToken>,
}

impl Drop for TorrentEngine {
    fn drop(&mut self) {
        if let Ok(tok) = self.prep_cancel.lock() {
            tok.cancel();
        }
        let _ = rstream_rclone::torrent_rpc("stop", json!({ "engine_id": self.engine_id }));
        let _ = rstream_rclone::torrent_rpc(
            "leak_probe_stop",
            json!({ "engine_id": self.engine_id }),
        );
    }
}

impl TorrentEngine {
    pub fn new(cache_dir: PathBuf) -> Self {
        Self::with_config(cache_dir, TorrentConfig::default())
    }

    pub fn with_config(cache_dir: PathBuf, config: TorrentConfig) -> Self {
        let seq = ENGINE_SEQ.fetch_add(1, Ordering::Relaxed);
        Self {
            engine_id: format!("engine-{seq}"),
            cache_dir,
            config,
            policy: StdMutex::new(VpnPolicy::default()),
            prep_cancel: StdMutex::new(CancellationToken::new()),
        }
    }

    pub fn set_vpn_policy(&self, policy: VpnPolicy) {
        let policy = normalize_policy(policy);
        if let Ok(mut g) = self.policy.lock() {
            *g = policy.clone();
        }
        let _ = rstream_rclone::torrent_rpc(
            "set_vpn_policy",
            json!({
                "engine_id": self.engine_id,
                "policy": {
                    "killswitch": policy.killswitch,
                    "bind_interface": policy.bind_interface.unwrap_or_default(),
                }
            }),
        );
    }

    pub fn vpn_policy(&self) -> VpnPolicy {
        self.policy
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub async fn prepare(&self, mut stream: Value) -> Result<Value> {
        let token = {
            let guard = self
                .prep_cancel
                .lock()
                .map_err(|_| anyhow!("prep lock poisoned"))?;
            guard.child_token()
        };
        if let Some(obj) = stream.as_object_mut() {
            let default_ring = if cfg!(target_os = "android") {
                128 * 1024 * 1024_u64
            } else {
                self.config.cache_budget_bytes.min(512 * 1024 * 1024)
            };
            obj.entry("ringBudgetBytes")
                .or_insert_with(|| json!(default_ring));
            obj.entry("metadataTimeoutSecs")
                .or_insert_with(|| json!(self.config.metadata_timeout.as_secs().max(5)));
        }

        let engine_id = self.engine_id.clone();
        let engine_for_abort = self.engine_id.clone();
        let mut handle = tokio::task::spawn_blocking(move || {
            rstream_rclone::torrent_rpc(
                "prepare",
                json!({
                    "engine_id": engine_id,
                    "stream": stream,
                }),
            )
        });

        tokio::select! {
            biased;
            _ = token.cancelled() => {
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = rstream_rclone::torrent_rpc("stop", json!({ "engine_id": engine_for_abort }));
                }).await;
                bail!("torrent preparation cancelled");
            }
            res = &mut handle => {
                res.context("torrent prepare worker panicked")?
            }
        }
    }

    pub async fn stop(&self) -> Result<()> {
        if let Ok(mut guard) = self.prep_cancel.lock() {
            guard.cancel();
            *guard = CancellationToken::new();
        }
        let engine_id = self.engine_id.clone();
        tokio::task::spawn_blocking(move || {
            rstream_rclone::torrent_rpc("stop", json!({ "engine_id": engine_id }))
        })
        .await
        .context("torrent stop worker panicked")??;
        Ok(())
    }

    pub async fn stop_lease(&self, lease_id: &str) -> Result<()> {
        let lease_id = lease_id.trim().to_owned();
        if lease_id.is_empty() {
            return Ok(());
        }
        let engine_id = self.engine_id.clone();
        tokio::task::spawn_blocking(move || {
            rstream_rclone::torrent_rpc(
                "stop_lease",
                json!({
                    "engine_id": engine_id,
                    "lease_id": lease_id,
                }),
            )
        })
        .await
        .context("torrent stop_lease worker panicked")??;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn download_resumable(
        &self,
        job_id: &str,
        mut stream: Value,
        dest_path: &Path,
        episode_hint: Option<&str>,
        on_progress: Arc<dyn Fn(u64, Option<u64>) + Send + Sync>,
        stop_token: CancellationToken,
        keep_partial_on_stop: Arc<AtomicBool>,
    ) -> Result<u64> {
        ensure!(!job_id.trim().is_empty(), "job_id must not be empty");
        if stop_token.is_cancelled() {
            if !keep_partial_on_stop.load(Ordering::Relaxed) {
                let _ = self.cleanup_resumable(job_id);
            }
            bail!("torrent download cancelled");
        }

        if let Some(obj) = stream.as_object_mut() {
            obj.entry("metadataTimeoutSecs")
                .or_insert_with(|| json!(self.config.metadata_timeout.as_secs().max(5)));
        }

        let start_payload = json!({
            "engine_id": self.engine_id,
            "job_id": job_id,
            "cache_dir": self.cache_dir.to_string_lossy(),
            "dest_path": dest_path.to_string_lossy(),
            "stream": stream,
            "episode_hint": episode_hint.unwrap_or_default(),
        });

        tokio::task::spawn_blocking(move || {
            rstream_rclone::torrent_rpc("download_start", start_payload)
        })
        .await
        .context("torrent download_start worker panicked")??;

        struct DownloadGuard {
            job_id: String,
            keep_partial: Arc<AtomicBool>,
            disarmed: bool,
        }
        impl Drop for DownloadGuard {
            fn drop(&mut self) {
                if !self.disarmed {
                    let job = self.job_id.clone();
                    let keep = self.keep_partial.load(Ordering::Relaxed);
                    std::thread::spawn(move || {
                        let _ = rstream_rclone::torrent_rpc(
                            "download_stop",
                            json!({ "job_id": job, "keep_partial": keep }),
                        );
                    });
                }
            }
        }

        let mut guard = DownloadGuard {
            job_id: job_id.to_owned(),
            keep_partial: keep_partial_on_stop.clone(),
            disarmed: false,
        };

        let mut tick = tokio::time::interval(Duration::from_millis(250));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            tokio::select! {
                biased;
                _ = stop_token.cancelled() => {
                    guard.disarmed = true;
                    let keep = keep_partial_on_stop.load(Ordering::Relaxed);
                    let jid = job_id.to_owned();
                    let _ = tokio::task::spawn_blocking(move || {
                        rstream_rclone::torrent_rpc("download_stop", json!({ "job_id": jid, "keep_partial": keep }))
                    }).await;
                    if keep {
                        bail!("torrent download paused");
                    } else {
                        bail!("torrent download cancelled");
                    }
                }
                _ = tick.tick() => {
                    let jid = job_id.to_owned();
                    let st = tokio::task::spawn_blocking(move || {
                        rstream_rclone::torrent_rpc("download_status", json!({ "job_id": jid }))
                    })
                    .await
                    .context("torrent download_status worker panicked")??;

                    let downloaded = st["downloaded"].as_u64().unwrap_or(0);
                    let total = st["total"].as_u64().filter(|&n| n > 0);
                    on_progress(downloaded, total);

                    if st["finished"].as_bool().unwrap_or(false) {
                        guard.disarmed = true;
                        let final_bytes = st["final_bytes"].as_u64().unwrap_or(downloaded);
                        return Ok(final_bytes);
                    }
                    if !st["active"].as_bool().unwrap_or(false) {
                        guard.disarmed = true;
                        if st["paused"].as_bool().unwrap_or(false) {
                            bail!("torrent download paused");
                        }
                        if st["cancelled"].as_bool().unwrap_or(false) {
                            bail!("torrent download cancelled");
                        }
                        let msg = st["error"]
                            .as_str()
                            .unwrap_or("torrent download terminated unexpectedly");
                        bail!("{msg}");
                    }
                }
            }
        }
    }

    pub fn cleanup_resumable(&self, job_id: &str) -> Result<()> {
        if job_id.trim().is_empty() {
            return Ok(());
        }
        let _ = rstream_rclone::torrent_rpc(
            "cleanup_resumable",
            json!({
                "cache_dir": self.cache_dir.to_string_lossy(),
                "job_id": job_id,
            }),
        )?;
        Ok(())
    }

    pub fn start_leak_probe(&self, magnet_uri: &str) -> Result<()> {
        rstream_rclone::torrent_rpc(
            "leak_probe_start",
            json!({
                "engine_id": self.engine_id,
                "magnet_uri": magnet_uri,
            }),
        )?;
        Ok(())
    }

    pub fn stop_leak_probe(&self) {
        let _ = rstream_rclone::torrent_rpc(
            "leak_probe_stop",
            json!({ "engine_id": self.engine_id }),
        );
    }

    pub fn leak_probe_status(&self) -> LeakProbeStatus {
        rstream_rclone::torrent_rpc(
            "leak_probe_status",
            json!({ "engine_id": self.engine_id }),
        )
        .and_then(|v| serde_json::from_value(v).context("invalid leak_probe_status"))
        .unwrap_or_default()
    }
}
