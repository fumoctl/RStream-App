//! Build script for RStream (Tauri v2):
//! - Runs `tauri_build::build()`
//! - Desktop: stages unified `librclone.{so,dll,dylib}` beside the binary, compiles `vulkan-1.dll`
//!   fallback shim + embeds `rstream.rc` on Windows, links ayatana-appindicator rpath on Linux.
//! - Android: overlays `RStreamVideo.kt`, `RStreamBack.kt`, `RStreamVpn.kt`, launcher/TV banner
//!   resources, `libmpv.so` + FFmpeg `.so`s, `librclone.so`, `cacert.pem`, Android TV
//!   `LEANBACK_LAUNCHER`, PiP, and foreground services into `gen/android/app/src/main/`.

use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=android/kotlin");
    println!("cargo:rerun-if-changed=android/res");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=capabilities");

    // Cargo 1.88+ places OUT_DIR at `build/<pkg>/<hash>/out` (one level deeper than `tauri-build`
    // expects when scanning `target_dir.join("build")` on `windows-gnu`).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
    {
        if let Ok(out) = std::env::var("OUT_DIR") {
            if let Some(dir) = Path::new(&out)
                .parent()
                .and_then(Path::parent)
                .and_then(Path::parent)
            {
                let _ = std::fs::create_dir_all(dir.join("build"));
            }
        }
    }

    tauri_build::build();

    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if os == "windows" {
        windows();
        stage_desktop_librclone("windows");
        return;
    }
    if os == "macos" {
        macos();
        stage_desktop_librclone("macos");
        return;
    }
    if os != "android" {
        if os == "linux" {
            link_linux_appindicator_rpath();
        }
        stage_desktop_librclone(&os);
        return;
    }

    let abi = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("x86_64") => "x86_64",
        Ok("aarch64") => "arm64-v8a",
        Ok("arm") => "armeabi-v7a",
        _ => return,
    };

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let vendor_mpv = std::env::var_os("RSTREAM_MPV_ANDROID_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.join("../../vendor/mpv-android"));
    let mpv_libs = vendor_mpv.join(abi);
    assert!(
        mpv_libs.join("libmpv.so").is_file(),
        "libmpv for Android ({abi}) is missing at {}; run tools/fetch-mpv-android.sh",
        mpv_libs.display()
    );
    println!("cargo:rustc-link-search=native={}", mpv_libs.display());

    // Locate Tauri v2's `gen/android/app/src/main` directory (if initialized).
    let main_dir = manifest_dir.join("gen/android/app/src/main");
    if !main_dir.is_dir() {
        return;
    }

    fn copy_writable(from: &Path, to: &Path, msg: &str) {
        let _ = std::fs::remove_file(to);
        std::fs::copy(from, to).expect(msg);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = std::fs::metadata(to) {
                let mut perms = meta.permissions();
                perms.set_mode(perms.mode() | 0o200);
                let _ = std::fs::set_permissions(to, perms);
            }
        }
    }

    let kotlin_dest = main_dir.join("java/dev/rstream/app");
    std::fs::create_dir_all(&kotlin_dest).expect("create kotlin package dir");
    for entry in std::fs::read_dir(manifest_dir.join("android/kotlin")).expect("android/kotlin") {
        let path = entry.expect("kotlin entry").path();
        if path.extension().is_some_and(|e| e == "kt") {
            let dest = kotlin_dest.join(path.file_name().unwrap());
            copy_writable(&path, &dest, "copy kotlin bridge");
        } else if path.file_name().is_some_and(|n| n == "proguard-rstream.pro") {
            if let Some(app_dir) = main_dir.parent().and_then(Path::parent) {
                copy_writable(&path, &app_dir.join("proguard-rstream.pro"), "copy proguard rules");
            }
        }
    }

    fn overlay(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).expect("res dir");
        for entry in std::fs::read_dir(from).expect("android/res") {
            let path = entry.expect("res entry").path();
            let dest = to.join(path.file_name().unwrap());
            if path.is_dir() {
                overlay(&path, &dest);
            } else {
                if let Some(stem) = path.file_stem() {
                    for ext in ["png", "webp", "xml", "jpg"] {
                        let alt = to.join(format!("{}.{ext}", stem.to_string_lossy()));
                        if alt != dest {
                            let _ = std::fs::remove_file(alt);
                        }
                    }
                }
                let _ = std::fs::remove_file(&dest);
                std::fs::copy(&path, &dest).expect("copy res file");
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if let Ok(meta) = std::fs::metadata(&dest) {
                        let mut perms = meta.permissions();
                        perms.set_mode(perms.mode() | 0o200);
                        let _ = std::fs::set_permissions(&dest, perms);
                    }
                }
            }
        }
    }
    overlay(&manifest_dir.join("android/res"), &main_dir.join("res"));
    tv_launcher(&main_dir.join("AndroidManifest.xml"));
    patch_android_gradle(&main_dir);

    let libs = main_dir.join("jniLibs").join(abi);
    std::fs::create_dir_all(&libs).expect("jniLibs dir");
    for entry in std::fs::read_dir(&mpv_libs).expect("mpv-android libraries") {
        let path = entry.expect("mpv entry").path();
        if path.file_name().is_some_and(|n| n == "libplayer.so") {
            continue;
        }
        if path.extension().is_some_and(|e| e == "so") {
            let dest = libs.join(path.file_name().unwrap());
            copy_writable(&path, &dest, "copy mpv library");
        }
    }

    let vendor_rclone = std::env::var_os("RSTREAM_LIBRCLONE_VENDOR_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.join("../../vendor/librclone"));
    let rclone_so = vendor_rclone.join(format!("android-{abi}")).join("librclone.so");
    assert!(
        rclone_so.is_file(),
        "librclone for Android ({abi}) is missing at {}; run tools/build-goengine.sh android",
        rclone_so.display()
    );
    copy_writable(&rclone_so, &libs.join("librclone.so"), "copy librclone.so for Android");

    let assets = main_dir.join("assets");
    std::fs::create_dir_all(&assets).expect("assets dir");
    copy_writable(&manifest_dir.join("tauri.conf.json"), &assets.join("tauri.conf.json"), "copy tauri.conf.json");
    let cacert = vendor_mpv.join("cacert.pem");
    assert!(
        cacert.is_file(),
        "cacert.pem is missing at {}; run tools/fetch-mpv-android.sh",
        cacert.display()
    );
    copy_writable(&cacert, &assets.join("cacert.pem"), "copy cacert.pem");
}

fn rustls_platform_verifier_android_version(lock_path: &Path) -> String {
    let Ok(lock) = std::fs::read_to_string(lock_path) else {
        return "0.1.1".to_owned();
    };
    let mut in_pkg = false;
    for line in lock.lines() {
        let t = line.trim();
        if t == "[[package]]" {
            in_pkg = false;
        } else if t == r#"name = "rustls-platform-verifier-android""# {
            in_pkg = true;
        } else if in_pkg {
            if let Some(ver) = t.strip_prefix("version = \"").and_then(|s| s.strip_suffix('"')) {
                if !ver.is_empty() {
                    return ver.to_owned();
                }
            }
        }
    }
    "0.1.1".to_owned()
}

fn patch_android_gradle(main_dir: &Path) {
    let Some(app_dir) = main_dir.parent().and_then(Path::parent) else { return };
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let lock_path = manifest_dir.join("../../Cargo.lock");
    let verifier_ver = rustls_platform_verifier_android_version(&lock_path);

    if let Some(root_gradle) = app_dir.parent().map(|p| p.join("build.gradle.kts")) {
        if let Ok(root_raw) = std::fs::read_to_string(&root_gradle) {
            if !root_raw.contains("rustls-platform-verifier") {
                if let Some(all_pos) = root_raw.find("allprojects") {
                    if let Some(mc_rel) = root_raw[all_pos..].find("mavenCentral()") {
                        let insert_at = all_pos + mc_rel + "mavenCentral()".len();
                        let mut root_patched = String::with_capacity(root_raw.len() + 140);
                        root_patched.push_str(&root_raw[..insert_at]);
                        root_patched.push_str(
                            "\n        maven { url = uri(\"https://raw.githubusercontent.com/rustls/rustls-platform-verifier/maven-archive/android-release-support/maven/\") }",
                        );
                        root_patched.push_str(&root_raw[insert_at..]);
                        let _ = std::fs::write(&root_gradle, root_patched);
                    }
                }
            }
        }
    }

    let gradle = app_dir.join("build.gradle.kts");
    let Ok(raw) = std::fs::read_to_string(&gradle) else { return };
    let mut text = raw
        .replace("compileSdk = 37", "compileSdk = 36")
        .replace("minSdk = 24", "minSdk = 26")
        .replace("targetSdk = 37", "targetSdk = 36")
        .replace("targetSdk = 34", "targetSdk = 36")
        .replace("targetSdk = 35", "targetSdk = 36");
    if !text.contains("org.rustls:rustls-platform-verifier") {
        let dep_line = format!("implementation(\"org.rustls:rustls-platform-verifier:{verifier_ver}\")");
        text = text.replacen("dependencies {\n", &format!("dependencies {{\n    {dep_line}\n"), 1);
    }
    if text != raw {
        let _ = std::fs::write(&gradle, text);
    }
}

fn tv_launcher(manifest: &Path) {
    let Ok(xml) = std::fs::read_to_string(manifest) else { return };
    let mut patched = xml
        .replace("<application\n", "<application ")
        .replace("<application\r\n", "<application ")
        .replace("<activity\n", "<activity ")
        .replace("<activity\r\n", "<activity ");
    if !patched.contains("android:banner=") {
        patched = patched.replacen("<application ", "<application android:banner=\"@drawable/tv_banner\" ", 1);
    }
    if !patched.contains("networkSecurityConfig") {
        patched = patched.replacen(
            "<application ",
            "<application android:networkSecurityConfig=\"@xml/network_security_config\" ",
            1,
        );
    }
    if !patched.contains("LEANBACK_LAUNCHER") {
        patched = patched.replacen(
            "<category android:name=\"android.intent.category.LAUNCHER\" />",
            "<category android:name=\"android.intent.category.LAUNCHER\" />\n                <category android:name=\"android.intent.category.LEANBACK_LAUNCHER\" />",
            1,
        );
    }
    if !patched.contains("supportsPictureInPicture") {
        patched = patched.replacen("<activity ", "<activity android:supportsPictureInPicture=\"true\" ", 1);
    }
    if !patched.contains("android:launchMode=") {
        patched = patched.replacen("<activity ", "<activity android:launchMode=\"singleTask\" ", 1);
    }
    if !patched.contains("android.software.leanback") {
        patched = patched.replacen(
            "<application ",
            "    <uses-feature android:name=\"android.software.leanback\" android:required=\"false\" />\n    <uses-feature android:name=\"android.hardware.touchscreen\" android:required=\"false\" />\n    <application ",
            1,
        );
    }
    for perm in [
        "android.permission.ACCESS_NETWORK_STATE",
        "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
        "android.permission.POST_NOTIFICATIONS",
        "android.permission.ACCESS_WIFI_STATE",
        "android.permission.WAKE_LOCK",
    ] {
        if !patched.contains(perm) {
            patched = patched.replacen(
                "<application ",
                &format!("    <uses-permission android:name=\"{perm}\" />\n    <application "),
                1,
            );
        }
    }
    if !patched.contains("dev.rstream.app.RStreamOAuthService") {
        patched = patched.replacen(
            "</application>",
            "        <service android:name=\"dev.rstream.app.RStreamOAuthService\" android:exported=\"false\" android:foregroundServiceType=\"shortService\" />\n    </application>",
            1,
        );
    }
    if !patched.contains("dev.rstream.app.RStreamTransferService") {
        patched = patched.replacen(
            "</application>",
            "        <service android:name=\"dev.rstream.app.RStreamTransferService\" android:exported=\"false\" android:foregroundServiceType=\"dataSync\" />\n    </application>",
            1,
        );
    }
    if patched != xml {
        let _ = std::fs::write(manifest, patched);
    }
}

fn link_linux_appindicator_rpath() {
    let Ok(out) = std::process::Command::new("pkg-config")
        .args(["--libs-only-L", "ayatana-appindicator3-0.1"])
        .output()
    else {
        return;
    };
    if !out.status.success() {
        return;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for tok in text.split_whitespace() {
        if let Some(dir) = tok.strip_prefix("-L") {
            if !dir.is_empty() && Path::new(dir).is_dir() {
                println!("cargo:rustc-link-arg=-Wl,-rpath,{dir}");
            }
        }
    }
}

fn stage_desktop_librclone(os: &str) {
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let lib_name = match os {
        "windows" => "librclone.dll",
        "macos" => "librclone.dylib",
        _ => "librclone.so",
    };
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let vendor_rclone = std::env::var_os("RSTREAM_LIBRCLONE_VENDOR_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.join("../../vendor/librclone"));
    let src = vendor_rclone.join(format!("{os}-{arch}")).join(lib_name);
    println!("cargo:rerun-if-changed={}", src.display());
    if !src.is_file() {
        return;
    }
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    if let Some(profile) = out
        .ancestors()
        .find(|a| a.file_name().is_some_and(|n| n == "build"))
        .and_then(Path::parent)
    {
        for to in [profile.to_path_buf(), profile.join("deps")] {
            let dest = to.join(lib_name);
            let stale = std::fs::metadata(&dest).and_then(|m| m.modified()).ok()
                < std::fs::metadata(&src).and_then(|m| m.modified()).ok();
            if stale && std::fs::create_dir_all(&to).is_ok() {
                let _ = std::fs::copy(&src, &dest);
            }
        }
    }
}

fn build_windows_vulkan_shim(out: &Path) -> PathBuf {
    println!("cargo:rerun-if-changed=windows/vulkan_shim.rs");
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let shim_src = manifest_dir.join("windows/vulkan_shim.rs");
    let shim_dll = out.join("vulkan-1.dll");
    let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    let target = std::env::var("TARGET").expect("TARGET env var");
    let mut cmd = std::process::Command::new(rustc);
    cmd.arg("--crate-type=cdylib")
        .arg("--edition=2021")
        .arg("-Copt-level=s")
        .arg("-Cstrip=symbols")
        .arg("-Dwarnings")
        .arg("--target")
        .arg(&target);
    let mut has_linker = false;
    if let Ok(encoded) = std::env::var("CARGO_ENCODED_RUSTFLAGS") {
        for flag in encoded.split('\x1f').filter(|s| !s.is_empty()) {
            if flag.contains("linker=") {
                has_linker = true;
            }
            cmd.arg(flag);
        }
    }
    if !has_linker {
        let linker_var = format!(
            "CARGO_TARGET_{}_LINKER",
            target.replace('-', "_").to_ascii_uppercase()
        );
        if let Ok(linker) = std::env::var(&linker_var) {
            if !linker.trim().is_empty() {
                cmd.arg(format!("-Clinker={linker}"));
            }
        }
    }
    cmd.arg(&shim_src).arg("-o").arg(&shim_dll);
    let status = cmd.status().expect("invoke rustc for vulkan-1.dll shim");
    assert!(status.success(), "failed to compile windows/vulkan_shim.rs");
    shim_dll
}

fn windows() {
    println!("cargo:rerun-if-env-changed=VEYLO_MPV_DIR");
    println!("cargo:rerun-if-changed=windows/mpv");
    let dir = std::env::var_os("VEYLO_MPV_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("windows/mpv"));
    let dll = dir.join("libmpv-2.dll");
    assert!(dll.is_file(), "libmpv for Windows is missing: set VEYLO_MPV_DIR or populate windows/mpv");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let vk_shim = build_windows_vulkan_shim(&out);
    if !dir.join("mpv.lib").is_file() && dir.join("libmpv.dll.a").is_file() {
        let is_gnu = std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu");
        if !is_gnu {
            std::fs::copy(dir.join("libmpv.dll.a"), out.join("mpv.lib")).expect("copy the mpv import library");
            println!("cargo:rustc-link-search=native={}", out.display());
        }
    }
    println!("cargo:rustc-link-search=native={}", dir.display());
    if let Some(profile) = out
        .ancestors()
        .find(|a| a.file_name().is_some_and(|n| n == "build"))
        .and_then(Path::parent)
    {
        for to in [profile.to_path_buf(), profile.join("deps")] {
            for (src, name) in [(&dll, "libmpv-2.dll"), (&vk_shim, "vulkan-1.dll")] {
                let dest = to.join(name);
                let stale = std::fs::metadata(&dest).and_then(|m| m.modified()).ok()
                    < std::fs::metadata(src).and_then(|m| m.modified()).ok();
                if stale && std::fs::create_dir_all(&to).is_ok() {
                    let _ = std::fs::copy(src, &dest);
                }
            }
        }
    }
}

fn macos() {
    println!("cargo:rerun-if-env-changed=VEYLO_MPV_DIR");
    println!("cargo:rerun-if-env-changed=HOMEBREW_PREFIX");
    let dirs: Vec<PathBuf> = match std::env::var_os("VEYLO_MPV_DIR") {
        Some(dir) => vec![dir.into()],
        None => std::env::var_os("HOMEBREW_PREFIX")
            .map(|p| PathBuf::from(p).join("lib"))
            .into_iter()
            .chain(["/opt/homebrew/lib", "/usr/local/lib"].map(PathBuf::from))
            .collect(),
    };
    let found = dirs.iter().find(|d| d.join("libmpv.dylib").exists() || d.join("libmpv.2.dylib").exists());
    let dir = found.unwrap_or_else(|| panic!("libmpv for macOS is missing: run `brew install mpv` (or set VEYLO_MPV_DIR)"));
    println!("cargo:rustc-link-search=native={}", dir.display());
}
