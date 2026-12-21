{
  description = "RStream — cross-platform serverless media player, downloader & library (Tauri v2 + librclone + anacrolix/torrent + libmpv)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    fenix = {
      url = "github:nix-community/fenix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = { self, nixpkgs, fenix }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      version = "0.3.1";
      versionParts = builtins.map builtins.fromJSON (nixpkgs.lib.splitString "." (nixpkgs.lib.head (nixpkgs.lib.splitString "-" version)));
      androidVersionCode = (builtins.elemAt versionParts 0) * 1000000 + (builtins.elemAt versionParts 1) * 1000 + (builtins.elemAt versionParts 2);

      forAllSystems = f: nixpkgs.lib.genAttrs systems (system:
        let
          pkgs = import nixpkgs {
            inherit system;
            config = {
              allowUnfree = true;
              android_sdk.accept_license = true;
            };
          };
        in f system pkgs);
    in
    {
      packages = forAllSystems (system: pkgs:
        let
          lib = pkgs.lib;
          isAarch64 = pkgs.stdenv.hostPlatform.isAarch64;
          hostArch = if isAarch64 then "aarch64" else "x86_64";
          abi = if isAarch64 then "arm64-v8a" else "x86_64";

          # --- Android SDK 36 + NDK r28 (16 KB page-size support) ---
          # Slim build-only SDK for goengine-android and android-apk (avoids multi-GB emulator images in CI).
          androidBuild = pkgs.androidenv.composeAndroidPackages {
            platformVersions = [ "36" ];
            buildToolsVersions = [ "36.0.0" ];
            includeEmulator = false;
            includeSystemImages = false;
            includeNDK = true;
            ndkVersions = [ "28.2.13676358" ];
          };
          buildSdkRoot = "${androidBuild.androidsdk}/libexec/android-sdk";
          buildNdkHome = "${buildSdkRoot}/ndk/28.2.13676358";
          buildNdkBin = "${buildNdkHome}/toolchains/llvm/prebuilt/linux-x86_64/bin";

          # Minimal build-tools-only SDK for post-build APK signing in CI/local without pulling the NDK.
          androidSign = pkgs.androidenv.composeAndroidPackages {
            platformVersions = [ ];
            buildToolsVersions = [ "36.0.0" ];
            includeEmulator = false;
            includeSystemImages = false;
            includeNDK = false;
          };
          signBuildToolsDir = "${androidSign.androidsdk}/libexec/android-sdk/build-tools/36.0.0";

          # Full SDK with emulator + system images for local `nix run .#android-emulator` and `nix develop`.
          android = pkgs.androidenv.composeAndroidPackages {
            platformVersions = [ "34" "35" "36" ];
            buildToolsVersions = [ "35.0.0" "36.0.0" ];
            includeEmulator = true;
            includeSystemImages = true;
            systemImageTypes = [ "google_apis" ];
            abiVersions = [ abi ];
            includeNDK = true;
            ndkVersions = [ "28.2.13676358" ];
          };
          sdk = android.androidsdk;
          androidSdkRoot = "${sdk}/libexec/android-sdk";
          ndkHome = "${androidSdkRoot}/ndk/28.2.13676358";
          ndkBin = "${ndkHome}/toolchains/llvm/prebuilt/linux-x86_64/bin";

          # --- Rust Toolchain (Host + Android ABIs + Windows x86_64 GNU on x86_64) ---
          fenixPkgs = fenix.packages.${system};
          rustToolchain = fenixPkgs.combine ([
            (fenixPkgs.stable.withComponents [
              "cargo"
              "clippy"
              "rust-src"
              "rustc"
              "rustfmt"
              "rust-std"
            ])
          ] ++ lib.optionals (!isAarch64) [
            fenixPkgs.targets.x86_64-linux-android.stable.rust-std
            fenixPkgs.targets.aarch64-linux-android.stable.rust-std
            fenixPkgs.targets.x86_64-pc-windows-gnu.stable.rust-std
          ]);

          # Offline Cargo vendor directory derived directly from Cargo.lock
          cargoVendor = pkgs.rustPlatform.importCargoLock {
            lockFile = ./Cargo.lock;
          };

          appSrc = lib.cleanSourceWith {
            src = self;
            filter = path: _type:
              let rel = lib.removePrefix (toString self + "/") (toString path);
              in !(rel == "flake.nix" || rel == "flake.lock" || rel == "README.md" || rel == "AGENTS.md" || rel == ".github" || lib.hasPrefix ".github/" rel);
          };

          mingw = pkgs.pkgsCross.mingw-msvcrt-x86_64 or pkgs.pkgsCross.mingwW64;
          mingwCc = mingw.stdenv.cc;
          mingwPthreads = mingw.windows.pthreads;
          mingwMcfgthreads = mingw.windows.mcfgthreads or null;

          # --- Unified Go Engine (`librclone` + `anacrolix/torrent`) ---
          goengineVendorHash = "sha256-VOUA53nl4aBLtp63WY59FFu/aCbufJMoVEA3Gahorrk=";

          goengine-linux = pkgs.buildGoModule {
            pname = "rstream-goengine-linux";
            inherit version;
            src = ./goengine;
            vendorHash = goengineVendorHash;
            doCheck = false;
            dontFixup = true;
            buildPhase = ''
              runHook preBuild
              export HOME="$TMPDIR"
              CGO_ENABLED=1 go build -trimpath -ldflags="-s -w" -buildmode=c-shared \
                -o librclone.so .
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out/linux-${hostArch}"
              cp librclone.so "$out/linux-${hostArch}/librclone.so"
              cp librclone.h "$out/linux-${hostArch}/librclone.h" || true
              runHook postInstall
            '';
          };

          goengine-windows = pkgs.stdenv.mkDerivation {
            pname = "rstream-goengine-windows";
            inherit version;
            src = ./goengine;
            dontFixup = true;
            nativeBuildInputs = [ pkgs.go mingwCc ];
            buildPhase = ''
              runHook preBuild
              export HOME="$TMPDIR"
              export GOCACHE="$TMPDIR/go-cache"
              cp -r --reflink=auto "${goengine-linux.goModules}" vendor
              chmod -R u+w vendor
              CGO_ENABLED=1 GOOS=windows GOARCH=amd64 \
                CC="${mingwCc}/bin/x86_64-w64-mingw32-gcc" \
                CXX="${mingwCc}/bin/x86_64-w64-mingw32-g++" \
                CGO_CFLAGS="-I${mingwPthreads}/include" \
                CGO_LDFLAGS="-L${mingwPthreads}/lib" \
                go build -mod=vendor -trimpath -ldflags="-s -w -checklinkname=0" -buildmode=c-shared \
                -o librclone.dll .
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out/windows-x86_64"
              cp librclone.dll "$out/windows-x86_64/librclone.dll"
              runHook postInstall
            '';
          };

          goengine-android = pkgs.stdenv.mkDerivation {
            pname = "rstream-goengine-android";
            inherit version;
            src = ./goengine;
            dontFixup = true;
            nativeBuildInputs = [ pkgs.go ];
            buildPhase = ''
              runHook preBuild
              export HOME="$TMPDIR"
              export GOCACHE="$TMPDIR/go-cache"
              cp -r --reflink=auto "${goengine-linux.goModules}" vendor
              chmod -R u+w vendor

              mkdir -p android-arm64-v8a android-x86_64
              CGO_ENABLED=1 GOOS=android GOARCH=arm64 \
                CC="${buildNdkBin}/aarch64-linux-android26-clang" \
                CXX="${buildNdkBin}/aarch64-linux-android26-clang++" \
                CGO_LDFLAGS="-Wl,-soname,librclone.so -Wl,-z,max-page-size=16384" \
                go build -mod=vendor -trimpath -ldflags="-s -w -checklinkname=0" -buildmode=c-shared \
                -o android-arm64-v8a/librclone.so .

              CGO_ENABLED=1 GOOS=android GOARCH=amd64 \
                CC="${buildNdkBin}/x86_64-linux-android26-clang" \
                CXX="${buildNdkBin}/x86_64-linux-android26-clang++" \
                CGO_LDFLAGS="-Wl,-soname,librclone.so -Wl,-z,max-page-size=16384" \
                go build -mod=vendor -trimpath -ldflags="-s -w -checklinkname=0" -buildmode=c-shared \
                -o android-x86_64/librclone.so .
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out/android-arm64-v8a" "$out/android-x86_64"
              cp android-arm64-v8a/librclone.so "$out/android-arm64-v8a/librclone.so"
              cp android-x86_64/librclone.so "$out/android-x86_64/librclone.so"
              runHook postInstall
            '';
          };

          # --- Pinned Prebuilt libmpv Bundles (Windows & Android) ---
          mpv-windows = pkgs.stdenvNoCC.mkDerivation {
            pname = "mpv-winbuild-x86_64";
            version = "20261111";
            src = pkgs.fetchurl {
              url = "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261111/mpv-dev-x86_64-20261111-git-bcde6b93cc.7z";
              sha256 = "273c079b11ea5575822f972756f4c9a71149a5c10130353abeb8586738938452";
            };
            nativeBuildInputs = [ pkgs.p7zip ];
            unpackPhase = ''
              mkdir -p "$out"
              7z x -y "-o$out" "$src" >/dev/null
              if [ -f "$out/libmpv.dll.a" ] && [ ! -f "$out/mpv.lib" ]; then
                cp "$out/libmpv.dll.a" "$out/mpv.lib"
              fi
            '';
            dontBuild = true;
            dontInstall = true;
          };

          mpv-android = pkgs.stdenvNoCC.mkDerivation {
            pname = "mpv-android-libs";
            version = "2026-09-17";
            dontUnpack = true;
            nativeBuildInputs = [ pkgs.unzip ];
            apkX86_64 = pkgs.fetchurl {
              url = "https://github.com/mpv-android/mpv-android/releases/download/2026-09-17/app-default-x86_64-release.apk";
              hash = "sha256-NHzvXQwv527JXhloVZetXSCOUwnMBkLVGuZWsSXOHQc=";
            };
            apkArm64 = pkgs.fetchurl {
              url = "https://github.com/mpv-android/mpv-android/releases/download/2026-09-17/app-default-arm64-v8a-release.apk";
              hash = "sha256-Cw4KU03WuNKxF/BpUuBgAGStl3AuSL/wJUPj4yEHgD0=";
            };
            buildPhase = ''
              mkdir -p "$out/x86_64" "$out/arm64-v8a"
              unzip -joq "$apkX86_64" "lib/x86_64/*.so" -x "lib/x86_64/libplayer.so" -d "$out/x86_64"
              unzip -joq "$apkArm64" "lib/arm64-v8a/*.so" -x "lib/arm64-v8a/libplayer.so" -d "$out/arm64-v8a"
              unzip -joq "$apkArm64" "assets/cacert.pem" -d "$out"
            '';
            dontInstall = true;
          };

          appimageRuntime = pkgs.fetchurl (if isAarch64 then {
            url = "https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-aarch64";
            hash = "sha256-mnKnRNIhV2yTR+wHQkOsxcPHVoiWsScU4Ogunwv0eQA=";
          } else {
            url = "https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64";
            hash = "sha256-YXqncxTVfIuOT66cPws1r3sw1VKctp6Y9k+SUQ7ZikY=";
          });

          # --- 1. NixOS Desktop Package (`nix build` / `nix build .#rstream`) ---
          linuxBuildInputs = [
            pkgs.gtk3
            pkgs.webkitgtk_4_1
            pkgs.libsoup_3
            pkgs.sqlite
            pkgs.glib
            pkgs.glib-networking
            pkgs.dconf
            pkgs.mpv-unwrapped
            pkgs.libayatana-appindicator
            pkgs.libdbusmenu-gtk3
            pkgs.xdotool
            pkgs.wayland
            pkgs.libGL
            pkgs.libglvnd
            pkgs.vulkan-loader
          ];

          runtimeLibPath = lib.makeLibraryPath [
            pkgs.mpv-unwrapped
            pkgs.wayland
            pkgs.libGL
            pkgs.libglvnd
            pkgs.vulkan-loader
            pkgs.gtk3
            pkgs.webkitgtk_4_1
            pkgs.glib
            pkgs.libayatana-appindicator
            pkgs.libdbusmenu-gtk3
          ];

          rstream-unwrapped = pkgs.stdenv.mkDerivation {
            pname = "rstream-unwrapped";
            inherit version;
            src = appSrc;

            cargoDeps = cargoVendor;
            nativeBuildInputs = [
              rustToolchain
              pkgs.rustPlatform.cargoSetupHook
              pkgs.pkg-config
            ];
            buildInputs = linuxBuildInputs;

            RSTREAM_LIBRCLONE_VENDOR_DIR = "${goengine-linux}";

            buildPhase = ''
              runHook preBuild
              sed -i 's/crate-type = \["staticlib", "cdylib", "rlib"\]/crate-type = ["rlib"]/' apps/rstream/Cargo.toml
              cargo build --release --offline -p rstream --bin rstream
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p "$out/bin"
              cp target/release/rstream "$out/bin/rstream"
              runHook postInstall
            '';

            postFixup = ''
              mkdir -p "$out/lib/rstream"
              cp "${goengine-linux}/linux-${hostArch}/librclone.so" "$out/lib/rstream/librclone.so"
            '';
          };

          rstream = pkgs.stdenv.mkDerivation {
            pname = "rstream";
            inherit version;
            src = appSrc;

            nativeBuildInputs = [
              pkgs.wrapGAppsHook3
              pkgs.librsvg
            ];
            buildInputs = linuxBuildInputs ++ [ pkgs.gsettings-desktop-schemas ];

            dontBuild = true;
            dontPatchELF = true;
            dontStrip = true;

            installPhase = ''
              runHook preInstall
              mkdir -p "$out/bin" "$out/lib/rstream" \
                "$out/share/applications" \
                "$out/share/icons/hicolor/scalable/apps" \
                "$out/share/icons/hicolor/512x512/apps" \
                "$out/share/licenses/rstream"

              cp "${rstream-unwrapped}/bin/rstream" "$out/bin/rstream"
              cp "${rstream-unwrapped}/lib/rstream/librclone.so" "$out/lib/rstream/librclone.so"
              cp LICENSE THIRD_PARTY_LICENSES.md "$out/share/licenses/rstream/"
              cp branding/rstream-icon.svg "$out/share/icons/hicolor/scalable/apps/dev.rstream.app.svg"
              rsvg-convert -w 512 -h 512 branding/rstream-icon.svg \
                -o "$out/share/icons/hicolor/512x512/apps/dev.rstream.app.png"

              cat > "$out/share/applications/dev.rstream.app.desktop" <<EOF
              [Desktop Entry]
              Type=Application
              Name=RStream
              Comment=Serverless media player, downloader and library
              Exec=rstream
              Icon=dev.rstream.app
              Terminal=false
              Categories=AudioVideo;Video;Player;
              StartupWMClass=rstream
              EOF
              runHook postInstall
            '';

            preFixup = ''
              gappsWrapperArgs+=(
                --set RSTREAM_LIBRCLONE_PATH "$out/lib/rstream/librclone.so"
                --set-default WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS "1"
                --set-default LIBVA_DRIVERS_PATH "/run/opengl-driver/lib/dri"
                --prefix GIO_EXTRA_MODULES : "${pkgs.glib-networking}/lib/gio/modules:${pkgs.dconf.lib}/lib/gio/modules"
                --prefix LD_LIBRARY_PATH : "/run/opengl-driver/lib:${runtimeLibPath}"
              )
            '';

            meta = {
              description = "Cross-platform serverless media player, torrent streamer and encrypted rclone library";
              mainProgram = "rstream";
              platforms = systems;
            };
          };

          # --- 2. Portable Self-Contained Linux AppImage (`nix build .#appimage`) ---
          appimage = pkgs.stdenv.mkDerivation {
            pname = "rstream-appimage";
            inherit version;
            src = appSrc;
            dontFixup = true;

            nativeBuildInputs = [
              pkgs.pkg-config
              pkgs.patchelf
              pkgs.python3
              pkgs.squashfsTools
              pkgs.librsvg
              pkgs.glib
              pkgs.gdk-pixbuf
              pkgs.file
              pkgs.findutils
            ];
            buildInputs = linuxBuildInputs ++ [ pkgs.gsettings-desktop-schemas ];

            GIO_EXTRA_MODULES = "${pkgs.glib-networking}/lib/gio/modules:${pkgs.dconf.lib}/lib/gio/modules";

            buildPhase = ''
              runHook preBuild
              export HOME="$TMPDIR"
              export SKIP_CARGO_BUILD=1
              export RSTREAM_VERSION="v${version}"
              export RSTREAM_BIN_PATH="${rstream-unwrapped}/bin/rstream"
              export RSTREAM_RCLONE_SO="${goengine-linux}/linux-${hostArch}/librclone.so"
              export APPIMAGE_RUNTIME_BIN="${appimageRuntime}"
              export RSTREAM_OUT_APPIMAGE="$TMPDIR/RStream-v${version}-${hostArch}.AppImage"
              bash ./tools/package-appimage.sh
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp "$TMPDIR/RStream-v${version}-${hostArch}.AppImage" "$out/RStream-v${version}-${hostArch}.AppImage"
              ln -s "RStream-v${version}-${hostArch}.AppImage" "$out/RStream-${hostArch}.AppImage"
              runHook postInstall
            '';
          };

          # --- 3. Portable Single-File Windows EXE (`nix build .#windows-portable`) ---
          windows-portable = pkgs.stdenv.mkDerivation {
            pname = "rstream-windows-portable";
            inherit version;
            src = appSrc;

            cargoDeps = cargoVendor;
            dontCargoUseSystemLibs = true;
            nativeBuildInputs = [
              rustToolchain
              pkgs.rustPlatform.cargoSetupHook
              mingwCc
              pkgs.python3
              pkgs.binutils
            ];

            CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = "${mingwCc}/bin/x86_64-w64-mingw32-gcc";
            CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS = "-L native=${mingwPthreads}/lib -C link-arg=-static-libgcc -C link-arg=-Wl,--exclude-all-symbols";
            CC_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-gcc";
            CXX_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-g++";
            CFLAGS_x86_64_pc_windows_gnu = "-I${mingwPthreads}/include";
            AR_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-ar";
            WINDRES_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-windres";
            VEYLO_MPV_DIR = "${mpv-windows}";
            RSTREAM_LIBRCLONE_VENDOR_DIR = "${goengine-windows}";

            buildPhase = ''
              runHook preBuild
              export HOME="$TMPDIR"
              sed -i 's/crate-type = \["staticlib", "cdylib", "rlib"\]/crate-type = ["rlib"]/' apps/rstream/Cargo.toml
              cargo build --release --offline \
                --target x86_64-pc-windows-gnu \
                -p rstream --bin rstream
              cargo build --release --offline \
                --target x86_64-pc-windows-gnu \
                -p rstream-portable-sfx --bin rstream-portable-sfx

              extra_dlls=()
              wv2_dll="$(find target/x86_64-pc-windows-gnu/release/build -type f -path '*/x64/WebView2Loader.dll' | head -n 1 || true)"
              if [ -n "$wv2_dll" ] && [ -f "$wv2_dll" ]; then
                cp -Lf "$wv2_dll" "$TMPDIR/WebView2Loader.dll"
                extra_dlls+=("$TMPDIR/WebView2Loader.dll")
              fi
              mingw_search_dirs=(
                "${mingwPthreads}/bin"
                ${lib.optionalString (mingwMcfgthreads != null) ''"${mingwMcfgthreads}/bin"''}
                "${mingwCc.cc.lib or mingwCc.cc}/x86_64-w64-mingw32/lib"
                "${mingwCc.cc}/x86_64-w64-mingw32/lib"
                "${mingwCc.cc}/bin"
              )
              scan_queue=(
                target/x86_64-pc-windows-gnu/release/rstream.exe
                "${mpv-windows}/libmpv-2.dll"
                "${goengine-windows}/windows-x86_64/librclone.dll"
                target/x86_64-pc-windows-gnu/release/vulkan-1.dll
                "''${extra_dlls[@]}"
              )
              while [ "''${#scan_queue[@]}" -gt 0 ]; do
                next_queue=()
                imported_dlls="$(${mingwCc}/bin/x86_64-w64-mingw32-objdump -p "''${scan_queue[@]}" 2>/dev/null \
                  | sed -n 's/^[[:space:]]*DLL Name:[[:space:]]*//p' | sort -u || true)"
                while IFS= read -r dll_name; do
                  [ -n "$dll_name" ] || continue
                  case "''${dll_name,,}" in
                    libmpv-2.dll|librclone.dll) continue ;;
                    lib*.dll) ;;
                    *) continue ;;
                  esac
                  [ -f "$TMPDIR/$dll_name" ] && continue
                  found_dll=""
                  gcc_cand="$(${mingwCc}/bin/x86_64-w64-mingw32-gcc -print-file-name="$dll_name" 2>/dev/null || true)"
                  if [ -n "$gcc_cand" ] && [ -f "$gcc_cand" ]; then
                    found_dll="$gcc_cand"
                  else
                    for cand_dir in "''${mingw_search_dirs[@]}"; do
                      if [ -f "$cand_dir/$dll_name" ]; then
                        found_dll="$cand_dir/$dll_name"
                        break
                      fi
                    done
                  fi
                  [ -n "$found_dll" ] && [ -f "$found_dll" ] || { echo "Missing required MinGW runtime DLL: $dll_name" >&2; exit 1; }
                  cp -Lf "$found_dll" "$TMPDIR/$dll_name"
                  extra_dlls+=("$TMPDIR/$dll_name")
                  next_queue+=("$TMPDIR/$dll_name")
                done <<<"$imported_dlls"
                scan_queue=("''${next_queue[@]}")
              done

              python3 ./tools/pack-windows-portable.py \
                target/x86_64-pc-windows-gnu/release/rstream-portable-sfx.exe \
                "$TMPDIR/RStream-v${version}-windows-x86_64.exe" \
                target/x86_64-pc-windows-gnu/release/rstream.exe \
                "${mpv-windows}/libmpv-2.dll" \
                "${goengine-windows}/windows-x86_64/librclone.dll" \
                target/x86_64-pc-windows-gnu/release/vulkan-1.dll \
                "''${extra_dlls[@]}"
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp "$TMPDIR/RStream-v${version}-windows-x86_64.exe" "$out/RStream-v${version}-windows-x86_64.exe"
              ln -s "RStream-v${version}-windows-x86_64.exe" "$out/RStream-windows-x86_64.exe"
              runHook postInstall
            '';
          };

          # --- 4. Signed 16 KB Universal Android APK (`nix build .#android-apk`) ---
          android-apk = pkgs.stdenv.mkDerivation (finalAttrs: {
            pname = "rstream-android-apk";
            inherit version;
            src = appSrc;

            cargoDeps = cargoVendor;
            dontCargoUseSystemLibs = true;
            nativeBuildInputs = [
              rustToolchain
              pkgs.rustPlatform.cargoSetupHook
              pkgs.gradle_9
              pkgs.jdk21
              pkgs.python3
              pkgs.unzip
              pkgs.zip
            ];

            mitmCache = pkgs.gradle_9.fetchDeps {
              pkg = finalAttrs.finalPackage;
              data = ./apps/rstream/gen/android/gradle-deps.json;
              useBwrap = false;
            };

            dontUseGradleBuild = true;
            dontUseGradleCheck = true;

            ANDROID_HOME = buildSdkRoot;
            ANDROID_SDK_ROOT = buildSdkRoot;
            ANDROID_NDK_HOME = buildNdkHome;
            JAVA_HOME = "${pkgs.jdk21}";
            ORG_GRADLE_PROJECT_android_aapt2FromMavenOverride = "${buildSdkRoot}/build-tools/36.0.0/aapt2";

            CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER = "${buildNdkBin}/x86_64-linux-android26-clang";
            CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384";
            CC_x86_64_linux_android = "${buildNdkBin}/x86_64-linux-android26-clang";
            CXX_x86_64_linux_android = "${buildNdkBin}/x86_64-linux-android26-clang++";
            AR_x86_64_linux_android = "${buildNdkBin}/llvm-ar";

            CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "${buildNdkBin}/aarch64-linux-android26-clang";
            CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384";
            CC_aarch64_linux_android = "${buildNdkBin}/aarch64-linux-android26-clang";
            CXX_aarch64_linux_android = "${buildNdkBin}/aarch64-linux-android26-clang++";
            AR_aarch64_linux_android = "${buildNdkBin}/llvm-ar";

            RSTREAM_MPV_ANDROID_DIR = "${mpv-android}";
            RSTREAM_LIBRCLONE_VENDOR_DIR = "${goengine-android}";

            preGradleUpdate = ''
              tauri_src="$(find -L "${cargoVendor}" -maxdepth 1 -type d -name 'tauri-2.[0-9]*' | head -n 1)/mobile/android"
              rm -rf "$TMPDIR/tauri-android"
              cp -rL "$tauri_src" "$TMPDIR/tauri-android"
              chmod -R u+w "$TMPDIR/tauri-android"

              cd apps/rstream/gen/android
              cat > tauri.settings.gradle <<EOF
              include ':tauri-android'
              project(':tauri-android').projectDir = new File("$TMPDIR/tauri-android")
              EOF
              cat > app/tauri.build.gradle.kts <<EOF
              val implementation by configurations
              dependencies {
                implementation("androidx.lifecycle:lifecycle-process:2.10.0")
                implementation(project(":tauri-android"))
              }
              EOF
              cat > app/src/main/java/dev/rstream/app/TauriActivity.kt <<EOF
              package dev.rstream.app
              open class TauriActivity : androidx.appcompat.app.AppCompatActivity()
              EOF
            '';

            gradleUpdateTask = "assembleUniversalRelease";

            gradleFlags = [
              "--no-configuration-cache"
              "-Pandroid.aapt2FromMavenOverride=${buildSdkRoot}/build-tools/36.0.0/aapt2"
              "-PabiList=arm64-v8a,x86_64"
              "-ParchList=arm64,x86_64"
              "-PtargetList=aarch64,x86_64"
              "-PskipRustBuild=true"
            ];

            buildPhase = ''
              runHook preBuild
              export HOME="$TMPDIR"

              gradle_dir="$PWD/apps/rstream/gen/android"
              kotlin_out="$gradle_dir/app/src/main/java/dev/rstream/app"
              mkdir -p "$kotlin_out" "$gradle_dir/app/src/main/assets"
              cp LICENSE THIRD_PARTY_LICENSES.md apps/rstream/tauri.conf.json "$gradle_dir/app/src/main/assets/"
              printf 'tauri.android.versionCode=${toString androidVersionCode}\ntauri.android.versionName=${version}\n' > "$gradle_dir/app/tauri.properties"

              export WRY_ANDROID_PACKAGE="dev.rstream.app"
              export WRY_ANDROID_LIBRARY="rstream_lib"
              export WRY_ANDROID_KOTLIN_FILES_OUT_DIR="$kotlin_out"
              export TAURI_ANDROID_PROJECT_PATH="$gradle_dir"

              cargo build --release --offline -p rstream --lib --target aarch64-linux-android
              cargo build --release --offline -p rstream --lib --target x86_64-linux-android

              mkdir -p "$gradle_dir/app/src/main/jniLibs/arm64-v8a" "$gradle_dir/app/src/main/jniLibs/x86_64"
              cp -f target/aarch64-linux-android/release/librstream_lib.so "$gradle_dir/app/src/main/jniLibs/arm64-v8a/librstream_lib.so"
              cp -f target/x86_64-linux-android/release/librstream_lib.so "$gradle_dir/app/src/main/jniLibs/x86_64/librstream_lib.so"
              chmod -R u+w "$gradle_dir"

              # Copy :tauri-android out of read-only /nix/store so Gradle can write its build outputs cleanly.
              tauri_src="$(find -L "${cargoVendor}" -maxdepth 1 -type d -name 'tauri-2.[0-9]*' | head -n 1)/mobile/android"
              rm -rf "$TMPDIR/tauri-android"
              cp -rL "$tauri_src" "$TMPDIR/tauri-android"
              chmod -R u+w "$TMPDIR/tauri-android"
              cat > "$gradle_dir/tauri.settings.gradle" <<EOF
              include ':tauri-android'
              project(':tauri-android').projectDir = new File("$TMPDIR/tauri-android")
              EOF

              pushd "$gradle_dir" >/dev/null
              gradle assembleUniversalRelease
              popd >/dev/null

              unsigned_apk="$(find "$gradle_dir/app/build/outputs/apk" -type f -name '*universal*release*.apk' | head -n 1)"
              [ -n "$unsigned_apk" ] && [ -f "$unsigned_apk" ]

              apk_contents="$(unzip -l "$unsigned_apk")"
              for check_abi in arm64-v8a x86_64; do
                for check_lib in librstream_lib.so libmpv.so librclone.so; do
                  grep -q "lib/''${check_abi}/''${check_lib}" <<<"$apk_contents"
                done
              done
              grep -q "assets/cacert.pem" <<<"$apk_contents"
              grep -q "assets/tauri.conf.json" <<<"$apk_contents"

              zipalign="${buildSdkRoot}/build-tools/36.0.0/zipalign"
              apksigner="${buildSdkRoot}/build-tools/36.0.0/apksigner"
              "$zipalign" -P 16 -f 4 "$unsigned_apk" "$TMPDIR/aligned.apk"

              ks="$TMPDIR/release.jks"
              ks_pass="rstream-nix-portable"
              "${pkgs.jdk21}/bin/keytool" -genkeypair -noprompt \
                -keystore "$ks" \
                -storepass "$ks_pass" \
                -keypass "$ks_pass" \
                -alias rstream \
                -keyalg RSA -keysize 2048 -validity 10000 \
                -dname "CN=RStream,O=RStream,C=US" >/dev/null 2>&1

              "$apksigner" sign \
                --ks "$ks" \
                --ks-key-alias rstream \
                --ks-pass "pass:''${ks_pass}" \
                --key-pass "pass:''${ks_pass}" \
                --out "$TMPDIR/RStream-v${version}-universal.apk" \
                "$TMPDIR/aligned.apk"

              "$apksigner" verify --verbose "$TMPDIR/RStream-v${version}-universal.apk" >/dev/null
              "$zipalign" -c -P 16 4 "$TMPDIR/RStream-v${version}-universal.apk"
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp "$TMPDIR/aligned.apk" "$out/RStream-v${version}-universal-unsigned.apk"
              ln -s "RStream-v${version}-universal-unsigned.apk" "$out/RStream-universal-unsigned.apk"
              cp "$TMPDIR/RStream-v${version}-universal.apk" "$out/RStream-v${version}-universal.apk"
              ln -s "RStream-v${version}-universal.apk" "$out/RStream-universal.apk"
              runHook postInstall
            '';
          });

          sign-android-apk = pkgs.writeShellApplication {
            name = "sign-android-apk";
            runtimeInputs = [ pkgs.jdk21 pkgs.coreutils pkgs.findutils ];
            text = ''
              export JAVA_HOME="${pkgs.jdk21}"
              export ZIPALIGN="${signBuildToolsDir}/zipalign"
              export APKSIGNER="${signBuildToolsDir}/apksigner"
              exec bash ${./tools/sign-android-apk.sh} "$@"
            '';
          };

          emuLibPath = lib.makeLibraryPath [ pkgs.vulkan-loader pkgs.libGL ];
          android-emulator = pkgs.writeShellApplication {
            name = "android-emulator";
            runtimeInputs = [ sdk pkgs.jdk21 ];
            text = ''
              export ANDROID_HOME="${androidSdkRoot}"
              export ANDROID_SDK_ROOT="${androidSdkRoot}"
              export ANDROID_NDK_HOME="${ndkHome}"
              export JAVA_HOME="${pkgs.jdk21}"
              export ANDROID_AVD_HOME="''${XDG_CACHE_HOME:-$HOME/.cache}/nix-avd/rstream"
              export ANDROID_USER_HOME="$ANDROID_AVD_HOME/user-home"
              export LD_LIBRARY_PATH="${emuLibPath}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

              mkdir -p "$ANDROID_AVD_HOME" "$ANDROID_USER_HOME"
              if [ ! -f "$ANDROID_AVD_HOME/rstream.ini" ]; then
                avdmanager create avd --force \
                  --name "rstream" \
                  --package "system-images;android-34;google_apis;${abi}" \
                  --device "pixel_6" <<< "no"
                printf 'hw.keyboard=yes\ndisk.dataPartition.size=4096M\n' >> "$ANDROID_AVD_HOME/rstream.avd/config.ini"
              fi

              adb start-server >/dev/null 2>&1 || true
              args=(-avd "rstream" -gpu "auto")
              if [ "''${SIDEMU_ACTIVE:-}" = "1" ]; then
                args+=(-no-window -no-audio -no-boot-anim)
              fi
              exec emulator "''${args[@]}" "$@"
            '';
          };
        in
        {
          default = rstream;
          inherit
            rstream
            appimage
            windows-portable
            android-apk
            sign-android-apk
            android-emulator
            sdk
            goengine-linux
            goengine-windows
            goengine-android;
        });

      nixosModules = rec {
        rstream = { config, lib, pkgs, ... }:
          let
            cfg = config.programs.rstream;
          in
          {
            options.programs.rstream = {
              enable = lib.mkEnableOption "RStream serverless media player and encrypted rclone library";
              package = lib.mkOption {
                type = lib.types.package;
                default = self.packages.${pkgs.stdenv.hostPlatform.system}.rstream;
                description = "The RStream package to install.";
              };
            };

            config = lib.mkIf cfg.enable {
              environment.systemPackages = [ cfg.package ];
              hardware.graphics.enable = lib.mkDefault true;
            };
          };
        default = rstream;
      };

      apps = forAllSystems (system: _: {
        default = {
          type = "app";
          program = "${self.packages.${system}.rstream}/bin/rstream";
        };
        android-emulator = {
          type = "app";
          program = "${self.packages.${system}.android-emulator}/bin/android-emulator";
        };
        sign-android-apk = {
          type = "app";
          program = "${self.packages.${system}.sign-android-apk}/bin/sign-android-apk";
        };
      });

      devShells = forAllSystems (system: pkgs:
        let
          sdk = self.packages.${system}.sdk;
          androidSdkRoot = "${sdk}/libexec/android-sdk";
          ndkHome = "${androidSdkRoot}/ndk/28.2.13676358";
          ndkBin = "${ndkHome}/toolchains/llvm/prebuilt/linux-x86_64/bin";

          mingw = pkgs.pkgsCross.mingw-msvcrt-x86_64 or pkgs.pkgsCross.mingwW64;
          mingwCc = mingw.stdenv.cc;
          mingwPthreads = mingw.windows.pthreads;
          mingwMcfgthreads = mingw.windows.mcfgthreads or null;

          fenixPkgs = fenix.packages.${system};
          rustToolchain = fenixPkgs.combine [
            (fenixPkgs.stable.withComponents [
              "cargo"
              "clippy"
              "rust-src"
              "rustc"
              "rustfmt"
              "rust-std"
            ])
            fenixPkgs.targets.x86_64-linux-android.stable.rust-std
            fenixPkgs.targets.aarch64-linux-android.stable.rust-std
            fenixPkgs.targets.x86_64-pc-windows-gnu.stable.rust-std
          ];

          runtimeLibPath = pkgs.lib.makeLibraryPath [
            pkgs.mpv-unwrapped
            pkgs.wayland
            pkgs.libGL
            pkgs.libglvnd
            pkgs.vulkan-loader
            pkgs.gtk3
            pkgs.webkitgtk_4_1
            pkgs.glib
            pkgs.libayatana-appindicator
            pkgs.libdbusmenu-gtk3
          ];
        in
        {
          default = pkgs.mkShell {
            packages = [
              rustToolchain
              sdk
              pkgs.jdk21
              pkgs.gradle_9
              pkgs.go
              pkgs.cargo-tauri
              pkgs.pkg-config
              pkgs.clang
              pkgs.lld
              pkgs.llvm
              pkgs.cmake
              pkgs.unzip
              pkgs.zip
              pkgs.p7zip
              pkgs.python3
              pkgs.squashfsTools
              pkgs.patchelf
              pkgs.librsvg
              pkgs.file
              pkgs.binutils
              pkgs.curl
              pkgs.jq
              pkgs.sqlite
              pkgs.mpv-unwrapped
              pkgs.webkitgtk_4_1
              pkgs.gtk3
              pkgs.glib-networking
              pkgs.libsoup_3
              pkgs.xdotool
              pkgs.libayatana-appindicator
              pkgs.libdbusmenu-gtk3
              pkgs.wayland
              pkgs.libGL
              pkgs.libglvnd
              pkgs.vulkan-loader
              pkgs.xvfb-run
              pkgs.imagemagick
              pkgs.adw-gtk3
              pkgs.dconf
              mingwCc
            ];

            ANDROID_HOME = androidSdkRoot;
            ANDROID_SDK_ROOT = androidSdkRoot;
            ANDROID_NDK_HOME = ndkHome;
            JAVA_HOME = "${pkgs.jdk21}";
            RSTREAM_USE_SYSTEM_GRADLE = "1";
            ORG_GRADLE_PROJECT_android_aapt2FromMavenOverride = "${androidSdkRoot}/build-tools/36.0.0/aapt2";
            GIO_EXTRA_MODULES = "${pkgs.glib-networking}/lib/gio/modules:${pkgs.dconf.lib}/lib/gio/modules";
            WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS = "1";

            CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER = "${ndkBin}/x86_64-linux-android26-clang";
            CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384";
            CC_x86_64_linux_android = "${ndkBin}/x86_64-linux-android26-clang";
            CXX_x86_64_linux_android = "${ndkBin}/x86_64-linux-android26-clang++";
            AR_x86_64_linux_android = "${ndkBin}/llvm-ar";

            CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "${ndkBin}/aarch64-linux-android26-clang";
            CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384";
            CC_aarch64_linux_android = "${ndkBin}/aarch64-linux-android26-clang";
            CXX_aarch64_linux_android = "${ndkBin}/aarch64-linux-android26-clang++";
            AR_aarch64_linux_android = "${ndkBin}/llvm-ar";

            CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = "${mingwCc}/bin/x86_64-w64-mingw32-gcc";
            CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS = "-L native=${mingwPthreads}/lib -C link-arg=-static-libgcc -C link-arg=-Wl,--exclude-all-symbols";
            CC_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-gcc";
            CXX_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-g++";
            AR_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-ar";
            WINDRES_x86_64_pc_windows_gnu = "${mingwCc}/bin/x86_64-w64-mingw32-windres";

            shellHook = ''
              _rstream_ld="${runtimeLibPath}"
              if [ -d /run/opengl-driver/lib ]; then
                _rstream_ld="/run/opengl-driver/lib:$_rstream_ld"
              fi
              export LD_LIBRARY_PATH="$_rstream_ld''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
              unset _rstream_ld
              if [ -d /run/opengl-driver/lib/dri ]; then
                export LIBVA_DRIVERS_PATH="/run/opengl-driver/lib/dri"
              fi
              if [ -z "''${GTK_DATA_PREFIX:-}" ]; then
                if [ -d "/etc/profiles/per-user/$USER/share/themes" ]; then
                  export GTK_DATA_PREFIX="/etc/profiles/per-user/$USER"
                elif [ -d "/run/current-system/sw/share/themes" ]; then
                  export GTK_DATA_PREFIX="/run/current-system/sw"
                else
                  export GTK_DATA_PREFIX="${pkgs.adw-gtk3}"
                fi
              fi
            '';
          };
        });
    };
}
