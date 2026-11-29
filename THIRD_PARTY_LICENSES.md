# Third-Party Licenses & Upstream Attributions

This document provides upstream attribution, bundled component license notices, and corresponding-source references for **RStream**, which is licensed under the **GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)** (see [`LICENSE`](LICENSE)).

---

## 1. Upstream Veylo Attribution (MIT License)

RStream is forked from the MIT-licensed **Veylo** project. The original MIT copyright and permission notice for upstream Veylo code is preserved below:

```text
MIT License

Copyright (c) 2026 Veylo contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. Bundled & Linked Native and Go Components

### Unified Go Engine (`goengine/`): `rclone` / `librclone` (MIT) & `anacrolix/torrent` (MPL-2.0)
RStream builds a single `c-shared` Go library (`librclone.so` / `librclone.dll`) combining `rclone` and `anacrolix/torrent`:

- **`rclone` / `librclone` (MIT License):**
  - **Module / Version:** `github.com/rclone/rclone v1.73.3`
  - **Corresponding Source:** <https://github.com/rclone/rclone/releases/tag/v1.73.3>
- **`anacrolix/torrent` (Mozilla Public License 2.0) & `anacrolix/dht/v2` / `go-utp`:**
  - **Module / Version:** `github.com/anacrolix/torrent v1.63.0`
  - **Corresponding Source:** <https://github.com/anacrolix/torrent/releases/tag/v1.63.0>
- **Build Wrapper in This Repository:** [`goengine/main.go`](goengine/main.go), [`goengine/torrent_engine.go`](goengine/torrent_engine.go), and [`goengine/go.mod`](goengine/go.mod) (`module rstream/goengine`, `go 1.26.0`).

### `mpv` / `libmpv` (GPLv2+ / LGPLv2.1+) and FFmpeg (GPLv2+ / GPLv3+)
When distributed together with RStream in binary releases, `libmpv` and FFmpeg are combined with RStream's `AGPL-3.0-or-later` codebase in accordance with GPLv3 / AGPLv3 §13.

- **Android Prebuilts (`mpv-android`):**
  - **License:** MIT (Java/Kotlin wrapper) + bundled native `libmpv.so` and FFmpeg shared libraries (GPLv2+ / GPLv3+ / LGPLv2.1+) and Mozilla CA certificate bundle (`cacert.pem`, MPL-2.0).
  - **Release:** `2026-09-17` — <https://github.com/mpv-android/mpv-android/releases/tag/2026-09-17>
  - **Fetch Script:** [`tools/fetch-mpv-android.sh`](tools/fetch-mpv-android.sh) (downloads `app-default-x86_64-release.apk`, `app-default-arm64-v8a-release.apk`, and `app-default-armeabi-v7a-release.apk` from `https://github.com/mpv-android/mpv-android/releases/download/2026-09-17`).
- **Windows Prebuilt (`libmpv-2.dll`):**
  - **License:** GPLv2+ / GPLv3+ (`libmpv-2.dll`, `mpv` + FFmpeg).
  - **Release:** `shinchiro/mpv-winbuild-cmake` release `20261111` — <https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/20261111>
  - **Asset:** `mpv-dev-x86_64-20261111-git-bcde6b93cc.7z` (`https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261111/mpv-dev-x86_64-20261111-git-bcde6b93cc.7z`)
  - **SHA-256:** `273c079b11ea5575822f972756f4c9a71149a5c10130353abeb8586738938452`
  - **Fetch Script:** [`apps/rstream/windows/fetch-mpv.ps1`](apps/rstream/windows/fetch-mpv.ps1)
- **Linux AppImage:**
  - Bundles `libmpv`, FFmpeg, GTK3, WebKitGTK (`webkit2gtk-4.1`), and supporting system libraries from the build host (Nix / Ubuntu 24.04 upstream distribution packages) via [`tools/package-appimage.sh`](tools/package-appimage.sh).

---

## 3. Key Rust & Go Workspace Dependencies

RStream links and embeds open-source libraries across its Rust Cargo workspace, unified Go engine (`goengine/`), and Vanilla JS frontend (`ui/`):

- **Rust Workspace (permissive MIT / Apache-2.0 / BSD / MPL-2.0 / Zlib licenses unless noted):**
  - `tauri` (`2.11.6`), `wry` (`0.55.1`), `tao` (`0.35.3`) — cross-platform WebView application shell & system tray
  - `rusqlite` (`0.32.1`, bundled SQLite) — embedded database
  - `reqwest` (`0.12.28`), `rustls`, & `rustls-platform-verifier` (`0.7.1`, Android) — HTTP/TLS client stack
  - `tokio` (`1.54.1`) & `tokio-util` (`0.7`) — asynchronous runtime
  - `libmpv2` (`7.0.1`) / `libmpv2-sys` (`4.0.1`) — Rust bindings to `libmpv`
  - `gtk` (`0.18`, Linux), `windows` (`0.61`, Windows), `jni` (`0.21` / `0.22`, Android) — platform surface & OS bridges
  - `image` (`0.25`), `flate2` (`1`), `sha2` (`0.10`), `serde` (`1`), `serde_json` (`1`), `url` (`2`), `anyhow` (`1`), `regex` (`1`)
  - See [`Cargo.lock`](Cargo.lock) and the workspace `Cargo.toml` manifests for the complete list of direct and transitive Rust crates and their exact versions.
- **Unified Go Engine (`goengine/`):**
  - `github.com/rclone/rclone v1.73.3` (MIT) and its provider SDK dependency graph (AWS SDK, Google Cloud/API, Azure SDK, OpenTelemetry, `golang.org/x/*`, etc.).
  - `github.com/anacrolix/torrent v1.63.0` (MPL-2.0), `github.com/anacrolix/dht/v2`, and `github.com/anacrolix/go-utp` / `go-libutp`.
  - See [`goengine/go.mod`](goengine/go.mod) for the complete list of direct and indirect Go modules and exact pinned versions.
- **UI Assets (`ui/`):**
  - **Archivo** variable font ([`ui/fonts/archivo.ttf`](ui/fonts/archivo.ttf)) — SIL Open Font License 1.1 (OFL-1.1).
  - **Rating logos** ([`ui/ratings/`](ui/ratings/NOTICE.md)) — public-domain Wikimedia Commons SVGs; trademarks remain property of their respective owners.
