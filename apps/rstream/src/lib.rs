//! RStream Tauri v2 Core Library (Desktop + Android):
//! Hosts `rustmedia-core`, unified Go `librclone + anacrolix/torrent` (`c-shared`),
//! `libmpv` video surface embedding, desktop system tray, CLI self-tests, and IPC commands.

pub mod addons;
#[cfg(target_os = "android")]
pub mod android;
pub mod backend;
pub mod commands;
pub mod display;
pub mod engine;
pub mod player;
pub mod player_rules;
#[cfg(not(target_os = "android"))]
pub mod selftest;
#[cfg(not(target_os = "android"))]
pub mod single_instance;
pub mod tracks;
pub mod video;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;

#[cfg(not(target_os = "android"))]
static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);
#[cfg(not(target_os = "android"))]
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);
#[cfg(not(target_os = "android"))]
static PENDING_RESTORE: AtomicBool = AtomicBool::new(false);

pub fn is_tv() -> bool {
    #[cfg(target_os = "android")]
    {
        android::is_tv()
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}

#[cfg(not(target_os = "android"))]
pub fn set_desktop_close_to_tray(enabled: bool) {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
}

#[cfg(target_os = "android")]
pub fn set_desktop_close_to_tray(_enabled: bool) {}

#[cfg(target_os = "linux")]
pub(crate) fn select_connected_drm_render_node() -> Option<String> {
    let mut entries: Vec<_> = std::fs::read_dir("/sys/class/drm").ok()?.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some((card, _)) = name.split_once('-') else { continue };
        if !card
            .strip_prefix("card")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        {
            continue;
        }
        let Ok(status) = std::fs::read_to_string(entry.path().join("status")) else {
            continue;
        };
        if status.trim() != "connected" {
            continue;
        }
        let Ok(drm_nodes) = std::fs::read_dir(format!("/sys/class/drm/{card}/device/drm")) else {
            continue;
        };
        let mut renders: Vec<String> = drm_nodes
            .flatten()
            .filter_map(|n| {
                let s = n.file_name().to_string_lossy().into_owned();
                s.starts_with("renderD").then_some(s)
            })
            .collect();
        renders.sort();
        if let Some(render) = renders.into_iter().next() {
            return Some(format!("/dev/dri/{render}"));
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn configure_linux_webkit_env() {
    if std::env::var_os("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS").is_none()
        && (std::path::Path::new("/nix/store").exists() || std::env::var_os("APPIMAGE").is_some())
    {
        std::env::set_var("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", "1");
    }
    let render_count = std::fs::read_dir("/dev/dri")
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("renderD"))
        .count();
    if render_count == 0 && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    } else if render_count >= 1 && std::env::var_os("WEBKIT_WEB_RENDER_DEVICE_FILE").is_none() {
        if let Some(dev) = select_connected_drm_render_node() {
            std::env::set_var("WEBKIT_WEB_RENDER_DEVICE_FILE", &dev);
            if std::env::var_os("WEBKIT_DMABUF_RENDERER_DRM_DEVICE").is_none() {
                std::env::set_var("WEBKIT_DMABUF_RENDERER_DRM_DEVICE", &dev);
            }
        }
    }
    if std::env::var_os("GTK_DATA_PREFIX").is_none() {
        let user = std::env::var("USER").unwrap_or_default();
        let candidates = [
            (!user.is_empty()).then(|| format!("/etc/profiles/per-user/{user}")),
            Some("/run/current-system/sw".into()),
        ];
        if let Some(prefix) = candidates
            .into_iter()
            .flatten()
            .find(|p| std::path::Path::new(&format!("{p}/share/themes")).is_dir())
        {
            std::env::set_var("GTK_DATA_PREFIX", prefix);
        }
    }
}

#[cfg(target_os = "linux")]
fn capture_linux_proc_threads(proc_task_dir: &std::path::Path) -> String {
    let mut out = String::new();
    let Ok(entries) = std::fs::read_dir(proc_task_dir) else {
        return out;
    };
    let mut tids: Vec<_> = entries.flatten().collect();
    tids.sort_by_key(|e| e.file_name());
    for entry in tids {
        let tid = entry.file_name().to_string_lossy().into_owned();
        let p = entry.path();
        let comm = std::fs::read_to_string(p.join("comm")).unwrap_or_default();
        let wchan = std::fs::read_to_string(p.join("wchan")).unwrap_or_default();
        let stat = std::fs::read_to_string(p.join("stat")).unwrap_or_default();
        let state = stat
            .rsplit_once(')')
            .and_then(|(_, rest)| rest.split_whitespace().next())
            .unwrap_or("?");
        out.push_str(&format!(
            "tid={tid} comm={} state={state} wchan={}\n",
            comm.trim(),
            wchan.trim()
        ));
        if let Ok(stack) = std::fs::read_to_string(p.join("stack")) {
            for line in stack.lines().take(12) {
                out.push_str("  ");
                out.push_str(line.trim());
                out.push('\n');
            }
        }
    }
    out
}

#[cfg(target_os = "linux")]
fn capture_debugger_backtrace(pid: u32) -> Option<String> {
    use std::process::{Command, Stdio};
    let pid_s = pid.to_string();
    let candidates: &[(&str, &[&str])] = &[
        ("eu-stack", &["-p", &pid_s]),
        (
            "gdb",
            &[
                "-batch",
                "-n",
                "-ex",
                "set pagination off",
                "-ex",
                "thread apply all bt",
                "-p",
                &pid_s,
            ],
        ),
    ];
    for (bin, args) in candidates {
        let Ok(mut child) = Command::new(bin)
            .args(*args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        else {
            continue;
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => {
                    let Ok(out) = child.wait_with_output() else { break };
                    let text = String::from_utf8_lossy(&out.stdout).into_owned();
                    if !text.trim().is_empty() {
                        return Some(text);
                    }
                    break;
                }
                Ok(None) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(80));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn start_linux_hang_watchdog() {
    use std::sync::{
        atomic::{AtomicU64, Ordering},
        OnceLock,
    };
    use std::time::{Duration, Instant};

    static START: OnceLock<Instant> = OnceLock::new();
    static HEARTBEAT_MS: AtomicU64 = AtomicU64::new(0);
    let now_ms = || START.get_or_init(Instant::now).elapsed().as_millis() as u64;
    HEARTBEAT_MS.store(now_ms(), Ordering::Relaxed);

    gtk::glib::timeout_add_seconds_local(1, move || {
        HEARTBEAT_MS.store(now_ms(), Ordering::Relaxed);
        gtk::glib::ControlFlow::Continue
    });

    let _ = std::thread::Builder::new()
        .name("rstream-hang-watch".into())
        .spawn(move || {
            let mut dumped_for_stall = false;
            loop {
                std::thread::sleep(Duration::from_secs(2));
                let age_ms = now_ms().saturating_sub(HEARTBEAT_MS.load(Ordering::Relaxed));
                if age_ms >= 5_000 {
                    if !dumped_for_stall {
                        dumped_for_stall = true;
                        let pid = std::process::id();
                        let mut raw = format!(
                            "UI main loop stalled for {age_ms}ms at ts={} pid={pid}\n",
                            backend::now_secs()
                        );
                        raw.push_str(&capture_linux_proc_threads(std::path::Path::new(
                            "/proc/self/task",
                        )));
                        if let Some(bt) = capture_debugger_backtrace(pid) {
                            raw.push_str("--- user backtrace ---\n");
                            raw.push_str(&bt);
                        }
                        let clean: String = raw
                            .lines()
                            .map(backend::redact_diagnostic)
                            .collect::<Vec<_>>()
                            .join("\n");
                        let path = backend::backend_data_dir().join("last-hang.txt");
                        let _ = backend::write_private_file(&path, clean.as_bytes());
                        backend::dev_log(&format!(
                            "ui_hang: GTK main loop stalled for {age_ms}ms (wrote last-hang.txt)"
                        ));
                    }
                } else {
                    dumped_for_stall = false;
                }
            }
        });
}

#[cfg(not(target_os = "android"))]
fn print_sources(kind: &str, id: &str, pack: Option<usize>) {
    if let Err(e) = backend::init() {
        eprintln!("{e:#}");
        return;
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    runtime.block_on(async {
        let (list, failed) = match backend::sources(kind, id).await {
            Ok(r) => r,
            Err(e) => {
                eprintln!("{e:#}");
                return;
            }
        };
        println!("{} sources, offline add-ons: {failed:?}", list.len());
        let order = backend::play_order(&list, pack);
        let torrents = backend::torrent_order(&list, pack);
        let shown = if order.is_empty() { &torrents } else { &order };
        for (i, s) in shown.iter().take(8).enumerate() {
            println!(
                "{:>2}. [{} {}] {} | {} | {}",
                i + 1,
                s.quality.unwrap_or("?"),
                s.hdr.unwrap_or("SDR"),
                if s.filename.is_empty() {
                    s.description.lines().next().unwrap_or("")
                } else {
                    &s.filename
                },
                s.size.as_deref().unwrap_or("size?"),
                s.addon
            );
        }
    });
}

#[cfg(not(target_os = "android"))]
fn print_addons() {
    if let Err(e) = backend::init() {
        eprintln!("{e:#}");
        return;
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    runtime.block_on(async {
        let updates = addons::startup().await;
        let ov = addons::overview().await;
        println!("Add-on updates: {updates}");
        for r in &ov.others {
            println!("installed: {} v{} {:?}", r.name, r.version, r.update);
        }
    });
}

#[cfg(not(target_os = "android"))]
pub fn restore_main_window() {
    let Some(app) = video::app_handle().cloned() else {
        PENDING_RESTORE.store(true, Ordering::SeqCst);
        return;
    };
    let ui_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = ui_app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
            #[cfg(target_os = "linux")]
            {
                if let Ok(gtk_win) = w.gtk_window() {
                    use gtk::prelude::*;
                    gtk_win.show_all();
                    gtk_win.deiconify();
                    gtk_win.present();
                }
                let _ = w.with_webview(|wv| {
                    use gtk::prelude::*;
                    wv.inner().queue_draw();
                });
            }
        }
    });
}

#[cfg(not(target_os = "android"))]
fn setup_desktop_tray(app: &tauri::AppHandle) {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let Ok(open_i) = MenuItemBuilder::with_id("open", "Open RStream").build(app) else { return };
    let Ok(sync_i) = MenuItemBuilder::with_id("sync", "Sync Library & Progress Now").build(app) else { return };
    let Ok(pause_i) = MenuItemBuilder::with_id("pause_all", "Pause All Downloads").build(app) else { return };
    let Ok(quit_i) = MenuItemBuilder::with_id("quit", "Quit RStream").build(app) else { return };

    let Ok(menu) = MenuBuilder::new(app)
        .item(&open_i)
        .item(&sync_i)
        .item(&pause_i)
        .separator()
        .item(&quit_i)
        .build()
    else {
        return;
    };

    let icon = tauri::image::Image::from_bytes(include_bytes!("../../../branding/rstream-icon.png")).ok();
    let mut builder = TrayIconBuilder::new()
        .tooltip("RStream")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => {
                restore_main_window();
            }
            "sync" => {
                backend::trigger_profile_sync_now();
            }
            "pause_all" => {
                backend::pause_all_downloads();
            }
            "quit" => {
                player::stop_current();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|_tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore_main_window();
            }
        });
    if let Some(ic) = icon {
        builder = builder.icon(ic);
    }
    if builder.build(app).is_ok() {
        TRAY_AVAILABLE.store(true, Ordering::Relaxed);
        set_desktop_close_to_tray(backend::initial_close_to_tray());
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    configure_linux_webkit_env();

    #[cfg(not(target_os = "android"))]
    {
        let mut args: Vec<String> = std::env::args().collect();
        if args.get(1).map(String::as_str) == Some("--appimage-extract-and-run") {
            args.remove(1);
        }
        #[cfg(windows)]
        if args.len() > 1 {
            extern "system" {
                fn AttachConsole(process: u32) -> i32;
            }
            const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
            unsafe {
                AttachConsole(ATTACH_PARENT_PROCESS);
            }
        }
        if args.get(1).map(String::as_str) == Some("--sources") && args.len() >= 4 {
            print_sources(&args[2], &args[3], args.get(4).and_then(|n| n.parse().ok()));
            return;
        }
        if args.get(1).map(String::as_str) == Some("--addons") {
            print_addons();
            return;
        }
        if args.get(1).map(String::as_str) == Some("--self-test") {
            std::process::exit(selftest::run(&args[2..]));
        }
        if args.get(1).map(String::as_str) == Some("--check-picture") && args.len() >= 3 {
            let report = args
                .iter()
                .position(|a| a == "--report")
                .and_then(|i| args.get(i + 1));
            std::process::exit(selftest::check_picture(&args[2], report.map(String::as_str)));
        }
        if !single_instance::try_claim_or_activate(&backend::backend_data_dir(), restore_main_window)
        {
            return;
        }
    }

    let builder = tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            video::register_app(handle.clone());

            #[cfg(not(target_os = "android"))]
            {
                let mut wb = tauri::WebviewWindowBuilder::new(
                    app,
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .title("RStream")
                .inner_size(1240.0, 780.0)
                .min_inner_size(360.0, 560.0)
                .theme(Some(tauri::Theme::Dark))
                .background_color(if cfg!(target_os = "linux") {
                    tauri::window::Color(0, 0, 0, 0)
                } else {
                    tauri::window::Color(0, 0, 0, 255)
                });

                #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
                {
                    wb = wb.transparent(true);
                }

                if let Ok(ic) = tauri::image::Image::from_bytes(include_bytes!(
                    "../../../branding/rstream-icon.png"
                )) {
                    wb = wb.icon(ic)?;
                }

                let window = wb.build()?;
                video::register_main_window(window);
                video::init_opaque();
                #[cfg(target_os = "linux")]
                start_linux_hang_watchdog();
                setup_desktop_tray(&handle);
                if PENDING_RESTORE.swap(false, Ordering::SeqCst) {
                    restore_main_window();
                }
            }

            #[cfg(target_os = "android")]
            {
                let _window = tauri::WebviewWindowBuilder::new(
                    app,
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .build()?;
            }

            let _ = backend::init();

            commands::spawn_startup_tasks(handle);
            Ok(())
        });

    #[cfg(not(target_os = "android"))]
    let builder = builder.on_window_event(|window, event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if window.label() == "main"
                && CLOSE_TO_TRAY.load(Ordering::Relaxed)
                && TRAY_AVAILABLE.load(Ordering::Relaxed)
            {
                api.prevent_close();
                player::stop_current();
                let _ = window.hide();
            }
        }
    });

    commands::register_commands(builder)
        .run(tauri::generate_context!())
        .expect("error while running RStream Tauri application");
}

#[cfg(all(test, target_os = "linux"))]
mod linux_watchdog_tests {
    use super::capture_linux_proc_threads;

    #[test]
    fn proc_thread_snapshot_parses_comm_with_spaces_and_parens() {
        let root = std::env::temp_dir().join(format!("rstream-hang-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let tdir = root.join("1001");
        std::fs::create_dir_all(&tdir).unwrap();
        std::fs::write(tdir.join("comm"), "WebKit (UI)\n").unwrap();
        std::fs::write(tdir.join("wchan"), "futex_wait_queue\n").unwrap();
        std::fs::write(tdir.join("stat"), "1001 (WebKit (UI)) D 1 1001 1001 0 -1\n").unwrap();
        std::fs::write(tdir.join("stack"), "[<0>] futex_wait+0x12/0x40\n").unwrap();

        let snap = capture_linux_proc_threads(&root);
        assert!(snap.contains("tid=1001 comm=WebKit (UI) state=D wchan=futex_wait_queue"));
        assert!(snap.contains("futex_wait+0x12/0x40"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
