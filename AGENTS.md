# AGENTS.md — RStream

Guidance for coding agents working in this repository.

## Project Overview

**RStream** (`AGPL-3.0-or-later`) is a serverless cross-platform media player, downloader, and encrypted cloud library built with:
- **Frontend (`ui/`):** Zero-bundler Vanilla ES-module JS + CSS rendered inside a transparent Tauri v2 WebView.
- **App Core (`apps/rstream/`):** Rust Tauri v2 shell, IPC command layer (`commands.rs`), `libmpv` playback engine (`engine.rs`), platform video surface bridge (`video.rs`), and backend orchestration (`backend/`).
- **Unified Go Engine (`goengine/`):** Single `c-shared` library (`librclone.so` / `librclone.dll`) combining `rclone/librclone` (`v1.73.3`) and `anacrolix/torrent` (`v1.63.0` + `RingStorage` + per-OS VPN socket binding).
- **Packaging (`flake.nix`, `tools/`):** Fully reproducible offline Nix builds for NixOS/Linux (`.#default`), Linux AppImage (`.#appimage`), Windows portable SFX (`.#windows-portable`), and Universal Android APK (`.#android-apk`).

## Repository Map

| Path | Purpose |
|---|---|
| `apps/rstream/src/` | Tauri v2 app (`lib.rs`, `commands.rs`, `engine.rs`, `player.rs`, `video.rs`, `android.rs`, `selftest.rs`, `backend/`) |
| `apps/rstream/android/kotlin/` | Android `MainActivity`, `RStreamVideo.kt` (`SurfaceView` + MediaCodec/mpv), VPN & transfer services |
| `crates/core/` | `rustmedia-core` — Stremio add-on protocol, SQLite store, subtitle cache, sync |
| `crates/media-proxy/` | `rustmedia-media-proxy` — loopback HTTP media proxy with origin/SSRF guards |
| `crates/video-surface/` | `veylo-video-surface` — embeds `libmpv` under the WebView (`GtkGLArea` on Linux, `HWND_BOTTOM` on Windows, Core Animation on macOS) |
| `crates/rclone/` | `rstream-rclone` — `dlopen`/FFI wrapper around `librclone` (`RcloneRPC` + `TorrentRPC`) |
| `crates/torrent/` | `stremio-torrent` — Rust facade over Go `anacrolix/torrent` RPC + VPN policy |
| `crates/mpv-config/` | `rstream-mpv-config` — `mpv.conf`, `input.conf`, and GLSL shader parser/validator |
| `crates/picture-check/` | `veylo-picture-check` — SMPTE colour-bar clip generator & screenshot verifier (`--check-picture`) |
| `crates/portable-sfx/` | Windows single-file self-extracting portable launcher |
| `goengine/` | Unified Go `c-shared` module (`rclone` + `anacrolix/torrent`, `RingStorage`, VPN interface binding) |
| `ui/` | Vanilla JS (`ui/js/*.js`), styles (`ui/styles/*.css`), font (`ui/fonts/`), rating SVGs (`ui/ratings/`) |
| `tools/` | `build-goengine.sh`, `fetch-mpv-android.sh`, `package-appimage.sh`, `pack-windows-portable.py`, `package-android-apk.sh` |

## Build & Verification Commands

All toolchains and offline caches are provided by `flake.nix`:

```bash
# Rust workspace tests (offline against Cargo.lock)
nix develop -c cargo test --offline --workspace

# Go unified engine tests
nix develop -c bash -c '(cd goengine && go test -mod=readonly ./...)'

# Build & self-test Linux desktop binary
nix build .#default
./result/bin/rstream --self-test

# Other release targets
nix build .#appimage
nix build .#windows-portable
nix build .#android-apk
```

## Non-Negotiable Invariants

1. **Zero bundled Stremio add-ons:** RStream ships with an empty add-on list out of the box. Never hardcode or bundle third-party catalog/stream add-ons.
2. **Keep secrets out of JS and logs:** Stremio manifest URLs, stream URLs, proxy headers, and `rclone` credentials stay in Rust/Go memory. Always run diagnostic output through `backend::redact_diagnostic` and write sensitive files with owner-only permissions (`write_private_file`, `0600`).
3. **Offline Nix builds:** `flake.nix` uses `importCargoLock` (`Cargo.lock`), `goengineVendorHash`, and `apps/rstream/gen/android/gradle-deps.json`. Avoid adding Cargo, Go, or Gradle dependencies unless you also update the lockfiles/hashes.
4. **Never block the UI main thread:**
   - Any `#[tauri::command]` touching SQLite, `libmpv`, `librclone`, network, or disk I/O must be `async fn` and offload blocking work to `tokio::task::spawn_blocking`.
   - `libmpv` teardown (`mpv_terminate_destroy`) must happen off the UI thread (`OwnedMpv` in `apps/rstream/src/engine.rs`).

## Platform-Specific Gotchas

- **Linux — Go `c-shared` vs. WebKitGTK JavaScriptCore GC (`SIGUSR1`):**
  - JSC suspends mutator threads via `SIGUSR1` (or `JSC_SIGNAL_FOR_GC`) **without `SA_ONSTACK`** and aborts if `%rsp` is on an alternate signal stack.
  - Loading Go's `c-shared` runtime (`initsig`) adds `SA_ONSTACK` to existing handlers, causing JSC's first UI-process GC (~2 min into playback) to livelock the GTK main thread.
  - `crates/rclone/src/lib.rs` must always load/initialize `librclone.so` on a dedicated helper OS thread and restore JSC's GC signal `sigaction` without `SA_ONSTACK`.
- **Linux — WebKitGTK 2.54 + transparent `GtkWindow` + `GtkGLArea`:**
  - Do **not** set `WEBKIT_DISABLE_DMABUF_RENDERER=1` when `/dev/dri/renderD*` exists, and keep the `.app.linux` viewport damage keepalive in `ui/styles/base.css` (otherwise WebKit clips `paint` to hover rects while `tao` clears the rest of the RGBA window to black).
  - Never pass GDK's main-thread `wl_display*` (`MPV_RENDER_PARAM_WL_DISPLAY`) to `libmpv`; use `MPV_RENDER_PARAM_DRM_DISPLAY_V2` (`vaGetDisplayDRM` on a private render-node FD matched to the connected GPU).
  - Drain `mpv_render_context_update` inside `on_update`'s GLib idle callback (restoring GDK's previous `GLContext`) so `mpv`'s VO dispatch queue never stalls when the window is occluded.
  - If the GTK main loop stalls >=5s on Linux, `start_linux_hang_watchdog` in `apps/rstream/src/lib.rs` records redacted thread/`wchan`/`syscall`/`dladdr` snapshots to `<data_dir>/last-hang.txt`.
- **Android — `vo=mediacodec_embed` vs. `vo=gpu`:**
  - Switching output mode on Android must disconnect both decoder and VO (`vid=no`, `vo=null`) before reattaching Android's single-producer `Surface`.
  - GLSL shaders require `vo=gpu` (`hwdec=no`); manual mode selection persists via `android_direct` and `direct_manual`.
- **Windows — Portable `librclone.dll`:**
  - `librclone.dll` (MinGW `c-shared`) depends on MinGW runtime DLLs (`libwinpthread-1.dll`, `libgcc_s_seh-1.dll`, etc.) staged in the same directory; `crates/rclone/src/lib.rs` loads it with `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR`.

## Release Process

1. Bump `version` in `flake.nix`, `apps/rstream/Cargo.toml`, `apps/rstream/tauri.conf.json`, and `Cargo.lock`.
2. Commit the version bump, create an annotated tag (`git tag -a vX.Y.Z -m "Release vX.Y.Z"`), and push `main` and `vX.Y.Z` to `origin`.
