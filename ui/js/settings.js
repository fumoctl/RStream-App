// Settings screen:
// - Charts & Posters (BetterPosters vs Add-on), Screen HDR summary & Windows HDR toggle
// - Optional TMDB API key connect/remove
// - Streaming: Audio language, Up Next countdown, Parallel downloads (1..=6), Desktop close-to-tray
// - Add-ons: Zero bundled add-ons; installed user add-ons with Update & Remove + masked manifest URL installer
// - Torrent & VPN Killswitch: Killswitch toggle, network interface bind selector, and 60s RAM-only ipleak.net probe
// - Rclone & Encrypted Remotes: Default save destination, Serverless Profile Sync + Sync Now, connected remotes,
//   and 3-tab wizard (Guided 8 provider cards, All 70+ Rclone Providers dynamic schema, Import rclone.conf)
//   with zero-knowledge `rclone crypt` encryption wrapper & OAuth cancel support
// - Player Config & GLSL Shaders: live `mpv.conf` + `input.conf` editors, `.glsl`/`.hook` shader upload & delete
// - Library Data & Diagnostics: Watch history JSON/CSV import & JSON export, redacted diagnostic log viewer/copy.

import { invoke, esc, openExternal, readClipboard, writeClipboard } from "./api.js";
import { icons } from "./icons.js";
import { invalidateHomeCache } from "./home.js";

const GUIDED_PROVIDERS = [
  {
    prefix: "drive",
    title: "Google Drive",
    badge: "OAuth 2.0",
    default_name: "gdrive",
    about: "Browser OAuth connect with optional custom Client ID & Secret for dedicated API quota.",
    is_oauth: true,
  },
  {
    prefix: "onedrive",
    title: "Microsoft OneDrive",
    badge: "OAuth 2.0",
    default_name: "onedrive",
    about: "Personal or SharePoint OneDrive storage connected via browser sign-in.",
    is_oauth: true,
  },
  {
    prefix: "dropbox",
    title: "Dropbox",
    badge: "OAuth 2.0",
    default_name: "dropbox",
    about: "Fast cloud streaming and snapshot sync with official Dropbox OAuth.",
    is_oauth: true,
  },
  {
    prefix: "protondrive",
    title: "Proton Drive",
    badge: "Zero-Knowledge",
    default_name: "proton",
    about: "End-to-end encrypted Proton storage using account credentials & 2FA.",
    is_oauth: false,
  },
  {
    prefix: "s3",
    title: "S3 / Cloudflare R2",
    badge: "S3 Object Store",
    default_name: "r2",
    about: "Zero-egress Cloudflare R2, AWS S3, Wasabi, Backblaze S3, or MinIO buckets.",
    is_oauth: false,
  },
  {
    prefix: "webdav",
    title: "WebDAV",
    badge: "HTTPS WebDAV",
    default_name: "webdav",
    about: "Nextcloud, ownCloud, Koofr, Hetzner Storage Box, or any HTTPS WebDAV server.",
    is_oauth: false,
  },
  {
    prefix: "sftp",
    title: "SFTP / SSH",
    badge: "SSH",
    default_name: "nas",
    about: "Connect to any Linux or NAS server over SSH with password or key file.",
    is_oauth: false,
  },
  {
    prefix: "local",
    title: "Local Folder",
    badge: "Local",
    default_name: "vault",
    about: "Mounted external drive, NAS share, or local folder on this device.",
    is_oauth: false,
  },
];

export function mountSettings(container, shell) {
  let disposed = false;
  shell.setLamp("");

  let cfg = { ...(shell.settings || {}) };
  let screenSummary = { ...(shell.screenSummary || { title: "Standard dynamic range", about: "" }) };
  let tmdbChecking = false;
  let tmdbProblem = null;

  // Add-ons state
  let addonsOv = shell.addonsOverview || { updates: 0, others: [] };
  let addonBusy = false;
  let addonNote = null;
  let addonProblem = null;
  let customUrlDraft = "";

  // VPN & Leak Probe state (ephemeral RAM-only)
  let netInfo = { interfaces: [], android_vpn_active: false, android_vpn_iface: null };
  let leakMagnet = "";
  let probeStatus = { active: false, summary: "", trackers_ok: 0, trackers_total: 0, remaining_secs: 0, error: null };
  let probeErr = null;
  let probePollTimer = null;

  // Rclone state
  let remotes = [];
  let rcloneLoadErr = null;
  let allProviders = [];
  let rcTab = "guided"; // guided | all | import
  let rcMode = "CreateNew"; // CreateNew | ConnectExisting
  let guidedIdx = 0;
  let remoteName = GUIDED_PROVIDERS[0].default_name;
  let nameTouched = false;
  let rcParams = {};
  let headlessOpen = false;
  let providerSearch = "";
  let selectedPrefix = "b2";
  let showAdvanced = false;
  let cryptEnabled = false;
  let cryptPw = "";
  let cryptSalt = "";
  let cryptFolder = "RStream";
  let importIniRaw = "";
  let rcSaving = false;
  let rcOauthWaiting = false;
  let rcSyncing = false;
  let profileDraft = cfg.sync_profile || "default";
  let rcNote = null;
  let rcErr = null;
  let revealedSecrets = new Set();

  // Player config & shaders state
  let mpvData = { mpv_dir: "", shaders_dir: "", mpv_conf: "", input_conf: "", shaders: [] };
  let mpvEditOpen = false;
  let mpvNote = null;
  let mpvErr = null;

  // Library Data & Diagnostics state
  let importHistOpen = false;
  let importHistText = "";
  let dataNote = null;
  let diagOpen = false;
  let diagText = "";
  let diagCopied = false;

  async function patchSettings(patch) {
    try {
      const updated = await invoke("update_app_settings", { patch });
      cfg = updated;
      shell.settings = updated;
      if ("better_posters" in patch || "tmdb_key" in patch || "clear_tmdb_key" in patch) {
        invalidateHomeCache();
      }
      render();
    } catch (_) {}
  }

  function secretFieldHtml(key, placeholder, value, allowPaste = false) {
    const rev = revealedSecrets.has(key);
    return `<div class="rclone-secret-wrap">
      <input class="rclone-input" type="${rev ? "text" : "password"}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" autocomplete="off" spellcheck="false" value="${esc(value || "")}" data-rc-param="${esc(key)}" />
      ${
        allowPaste
          ? `<button type="button" class="bare rclone-icon-btn" title="Paste from clipboard" data-rc-paste="${esc(key)}">${icons.clipboard}</button>`
          : ""
      }
      <button type="button" class="bare rclone-icon-btn" title="${rev ? "Hide secret" : "Show secret"}" data-rc-reveal="${esc(key)}">${rev ? icons.eyeOff : icons.eye}</button>
    </div>`;
  }

  function cryptSectionHtml(isConnect) {
    return `<div class="${cryptEnabled ? "rclone-crypt-card on" : "rclone-crypt-card"}">
      <div class="rclone-crypt-head">
        <span class="rclone-crypt-lock">${icons.lock}</span>
        <div class="rclone-crypt-copy">
          <span class="rclone-crypt-title">${isConnect ? "Encrypted remote (crypt — enter Recovery Password & Salt)" : "Encrypt remote (crypt)"}</span>
          <span class="dim rclone-crypt-desc">${
            isConnect
              ? "Enable if this existing remote uses rclone crypt encryption. Enter the recovery password and optional salt."
              : "Automatically wraps this remote in zero-knowledge rclone crypt encryption (0600 config permissions)."
          }</span>
        </div>
        <button type="button" class="${cryptEnabled ? "rclone-switch on" : "rclone-switch"}" role="switch" aria-checked="${cryptEnabled ? "true" : "false"}" data-toggle-crypt="1"><span class="rclone-switch-knob"></span></button>
      </div>
      ${
        cryptEnabled
          ? `<div class="rclone-crypt-fields">
              ${secretFieldHtml("__crypt_pw", isConnect ? "Crypt Recovery Password" : "Encryption Password", cryptPw, true)}
              ${secretFieldHtml("__crypt_salt", isConnect ? "Crypt Salt (password2)" : "Optional Salt (password2)", cryptSalt, true)}
              ${
                isConnect
                  ? `<label class="rclone-label">Encrypted Folder (leave RStream or clear for root)</label>
                     <input class="rclone-input" placeholder="RStream (or blank for root)" value="${esc(cryptFolder)}" data-rc-param="__crypt_folder" />`
                  : ""
              }
            </div>`
          : ""
      }
    </div>`;
  }

  function renderRcloneWizardHtml() {
    const isConnect = rcMode === "ConnectExisting";
    if (rcTab === "import") {
      return `<div class="rclone-form-card glass" style="margin-top:12px;">
        <h3 class="rclone-form-title">Import rclone.conf</h3>
        <p class="dim setting-about">Paste standard rclone.conf INI sections. Saved privately with owner-only 0600 permissions.</p>
        <textarea class="import-area" id="rc-import-ini" rows="6" placeholder="Paste rclone.conf INI contents…">${esc(importIniRaw)}</textarea>
        <div class="account-actions">
          <button type="button" class="pill accent small" data-rc-save-ini="1" ${!importIniRaw.trim() || rcSaving ? "disabled" : ""}>${icons.check}<span>Save rclone.conf</span></button>
        </div>
      </div>`;
    }

    if (rcTab === "guided") {
      const g = GUIDED_PROVIDERS[guidedIdx] || GUIDED_PROVIDERS[0];
      const submitDisabled =
        rcSaving || !remoteName.trim() || (cryptEnabled && !cryptPw.trim());
      let fields = "";

      if (["drive", "onedrive", "dropbox"].includes(g.prefix)) {
        fields = `<div class="rclone-subcard">
          <span class="rclone-subcard-title">Optional: Custom ${esc(g.title)} OAuth Client ID &amp; Secret</span>
          <p class="dim rclone-subcard-desc">Supplying your own OAuth credentials avoids shared-quota rate limits during large library scans and 4K streaming. Leave blank for standard rclone OAuth.</p>
          <label class="rclone-label">Custom Client ID (optional)</label>
          <input class="rclone-input" placeholder="${g.prefix === "drive" ? "1234567890-abcdef.apps.googleusercontent.com" : "Client ID"}" value="${esc(rcParams.client_id || "")}" data-rc-param="client_id" />
          <label class="rclone-label">Custom Client Secret (optional)</label>
          ${secretFieldHtml("client_secret", g.prefix === "drive" ? "GOCSPX-..." : "Client Secret", rcParams.client_secret)}
          <button type="button" class="link-btn" style="min-height:32px;padding:0;align-self:flex-start;" data-toggle-headless="1">
            <span>${headlessOpen ? "Hide headless token JSON" : "Headless / pre-authorized token JSON (optional)"}</span>
          </button>
          ${headlessOpen ? secretFieldHtml("token", 'OAuth token JSON ({"access_token":"…"})', rcParams.token, true) : ""}
        </div>`;
      } else if (g.prefix === "protondrive") {
        fields = `
          <label class="rclone-label">Proton Username / Email</label>
          <input class="rclone-input" placeholder="you@proton.me" value="${esc(rcParams.username || "")}" data-rc-param="username" />
          <label class="rclone-label">Proton Password</label>
          ${secretFieldHtml("password", "Account password", rcParams.password)}
          <label class="rclone-label">2FA Code (optional)</label>
          <input class="rclone-input" placeholder="6-digit TOTP code" value="${esc(rcParams["2fa"] || "")}" data-rc-param="2fa" />
        `;
      } else if (g.prefix === "s3") {
        const curPv = rcParams.provider || "Cloudflare";
        fields = `
          <label class="rclone-label">S3 Provider</label>
          <select class="select-field" style="width:100%;border-radius:12px;" data-rc-param="provider">
            ${["Cloudflare", "AWS", "Wasabi", "Backblaze", "Minio", "DigitalOcean", "Other"]
              .map((pv) => `<option value="${pv}" ${curPv === pv ? "selected" : ""}>${pv}</option>`)
              .join("")}
          </select>
          <label class="rclone-label">Endpoint URL</label>
          <input class="rclone-input" placeholder="https://<accountid>.r2.cloudflarestorage.com" value="${esc(rcParams.endpoint || "")}" data-rc-param="endpoint" />
          <label class="rclone-label">Access Key ID</label>
          <input class="rclone-input" placeholder="Access Key ID" value="${esc(rcParams.access_key_id || "")}" data-rc-param="access_key_id" />
          <label class="rclone-label">Secret Access Key</label>
          ${secretFieldHtml("secret_access_key", "Secret Access Key", rcParams.secret_access_key, true)}
          <label class="rclone-label">Region (optional)</label>
          <input class="rclone-input" placeholder="auto / us-east-1" value="${esc(rcParams.region || "")}" data-rc-param="region" />
        `;
      } else if (g.prefix === "webdav") {
        const curVd = rcParams.vendor || "nextcloud";
        fields = `
          <label class="rclone-label">WebDAV HTTPS URL</label>
          <input class="rclone-input" placeholder="https://cloud.example.com/remote.php/dav/files/user/" value="${esc(rcParams.url || "")}" data-rc-param="url" />
          <label class="rclone-label">Vendor</label>
          <select class="select-field" style="width:100%;border-radius:12px;" data-rc-param="vendor">
            ${["nextcloud", "owncloud", "sharepoint", "other"]
              .map((vd) => `<option value="${vd}" ${curVd === vd ? "selected" : ""}>${vd}</option>`)
              .join("")}
          </select>
          <label class="rclone-label">Username</label>
          <input class="rclone-input" placeholder="Username" value="${esc(rcParams.user || "")}" data-rc-param="user" />
          <label class="rclone-label">Password / App Token</label>
          ${secretFieldHtml("pass", "Password or app password", rcParams.pass, true)}
        `;
      } else if (g.prefix === "sftp") {
        fields = `
          <label class="rclone-label">SSH Host</label>
          <input class="rclone-input" placeholder="nas.local or 192.168.1.10" value="${esc(rcParams.host || "")}" data-rc-param="host" />
          <label class="rclone-label">Port</label>
          <input class="rclone-input" placeholder="22" value="${esc(rcParams.port || "")}" data-rc-param="port" />
          <label class="rclone-label">SSH User</label>
          <input class="rclone-input" placeholder="root / media" value="${esc(rcParams.user || "")}" data-rc-param="user" />
          <label class="rclone-label">Password (optional if using key)</label>
          ${secretFieldHtml("pass", "SSH password", rcParams.pass)}
          <label class="rclone-label">Private Key File Path (optional)</label>
          <input class="rclone-input" placeholder="~/.ssh/id_ed25519" value="${esc(rcParams.key_file || "")}" data-rc-param="key_file" />
        `;
      } else if (g.prefix === "local") {
        fields = `
          <label class="rclone-label">Local Folder Path (Root)</label>
          <input class="rclone-input" placeholder="/mnt/storage/RStream" value="${esc(rcParams.Root || "")}" data-rc-param="Root" />
        `;
      }

      return `<div class="rclone-wizard">
        <div class="rclone-cards" role="radiogroup" aria-label="Cloud providers">
          ${GUIDED_PROVIDERS.map(
            (p, idx) => `<button type="button" class="${guidedIdx === idx ? "rclone-pcard on" : "rclone-pcard"}" role="radio" aria-checked="${guidedIdx === idx ? "true" : "false"}" data-guided-idx="${idx}">
              <div class="rclone-pcard-head">
                <span class="rclone-pcard-title">${esc(p.title)}</span>
                <span class="rclone-pcard-badge">${esc(p.badge)}</span>
              </div>
              <p class="rclone-pcard-about">${esc(p.about)}</p>
            </button>`
          ).join("")}
        </div>
        <div class="rclone-form-card glass">
          <h3 class="rclone-form-title">${isConnect ? `Connect Existing ${esc(g.title)}` : `Create New ${esc(g.title)}`}</h3>
          ${
            isConnect
              ? `<p class="rclone-connect-hint">Used RStream on another PC or phone? Pick the same cloud provider, enter the exact same Remote Name, and sign in. Your cloud library and encrypted archives connect right away.</p>`
              : ""
          }
          <label class="rclone-label">Remote Name</label>
          <input class="rclone-input" placeholder="${esc(g.default_name)}" aria-label="Remote Name" value="${esc(remoteName)}" data-rc-remote-name="1" />
          ${fields}
          ${cryptSectionHtml(isConnect)}
          <button type="button" class="rclone-submit" ${submitDisabled ? "disabled" : ""} data-rc-submit="1">
            ${
              rcOauthWaiting
                ? "Waiting for browser sign-in…"
                : rcSaving
                ? "Configuring Remote…"
                : isConnect
                ? "Connect Existing Remote"
                : cryptEnabled
                ? "Create Encrypted Remote"
                : "Create New Remote"
            }
          </button>
          ${
            rcOauthWaiting
              ? `<button type="button" class="pill glass small" style="align-self:center;" data-rc-cancel-oauth="1"><span>Cancel browser sign-in</span></button>`
              : ""
          }
        </div>
      </div>`;
    }

    // All Providers tab
    const q = providerSearch.trim().toLowerCase();
    const filtered = allProviders.filter(
      (p) =>
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.prefix.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
    );
    const chosen =
      allProviders.find((p) => p.prefix === selectedPrefix) || filtered[0] || null;
    const canWrapCrypt = chosen?.prefix !== "crypt";
    const submitDisabled =
      rcSaving || !remoteName.trim() || (canWrapCrypt && cryptEnabled && !cryptPw.trim());
    const basicOpts = (chosen?.options || []).filter((o) => !o.advanced);
    const advOpts = (chosen?.options || []).filter((o) => o.advanced);

    const optFieldHtml = (opt) => {
      const firstHelp = (opt.help || "").split("\n")[0].trim();
      const ph = opt.default_value
        ? `Default: ${opt.default_value}`
        : opt.examples?.[0]
        ? `e.g. ${opt.examples[0]}`
        : opt.name;
      return `<div class="rclone-opt-field">
        <label class="rclone-label">${esc(opt.name)}${opt.required ? `<span class="rclone-req"> *required</span>` : ""}</label>
        ${firstHelp ? `<span class="dim rclone-opt-help">${esc(firstHelp)}</span>` : ""}
        ${
          opt.is_password
            ? secretFieldHtml(opt.name, ph, rcParams[opt.name], true)
            : `<input class="rclone-input" placeholder="${esc(ph)}" value="${esc(rcParams[opt.name] || "")}" data-rc-param="${esc(opt.name)}" />`
        }
      </div>`;
    };

    return `<div class="rclone-form-card glass" style="margin-top:12px;">
      <h3 class="rclone-form-title">${isConnect ? "Connect Existing Rclone Backend" : "Configure Any Rclone Backend"}</h3>
      <div class="rclone-two-inputs">
        <div class="rclone-col">
          <label class="rclone-label">Search Providers (${filtered.length})</label>
          <input class="rclone-input" id="rc-prov-search" placeholder="Filter 70+ providers (b2, mega, pcloud, box, smb…)" value="${esc(providerSearch)}" />
        </div>
        <div class="rclone-col">
          <label class="rclone-label">Backend Provider</label>
          <select class="select-field" id="rc-prov-select" style="width:100%;border-radius:12px;">
            ${filtered
              .map(
                (p) =>
                  `<option value="${esc(p.prefix)}" ${chosen?.prefix === p.prefix ? "selected" : ""}>${esc(p.prefix)} — ${esc(p.description)}</option>`
              )
              .join("")}
          </select>
        </div>
      </div>
      <label class="rclone-label">Remote Name</label>
      <input class="rclone-input" placeholder="Remote Name" value="${esc(remoteName)}" data-rc-remote-name="1" />
      ${chosen?.is_oauth ? `<p class="rclone-connect-hint">OAuth provider detected: clicking Submit launches browser sign-in automatically unless you paste a pre-authorized token below.</p>` : ""}
      ${basicOpts.map(optFieldHtml).join("")}
      ${
        advOpts.length > 0
          ? `<button type="button" class="pill glass small" style="align-self:flex-start;" data-toggle-adv="1"><span>${showAdvanced ? `Hide ${advOpts.length} advanced options` : `Show ${advOpts.length} advanced options`}</span></button>
             ${showAdvanced ? advOpts.map(optFieldHtml).join("") : ""}`
          : ""
      }
      ${canWrapCrypt ? cryptSectionHtml(isConnect) : ""}
      <button type="button" class="rclone-submit" ${submitDisabled ? "disabled" : ""} data-rc-submit="1">
        ${rcOauthWaiting ? "Waiting for browser sign-in…" : rcSaving ? "Configuring Remote…" : isConnect ? "Connect Existing Remote" : "Create New Remote"}
      </button>
      ${
        rcOauthWaiting
          ? `<button type="button" class="pill glass small" style="align-self:center;" data-rc-cancel-oauth="1"><span>Cancel browser sign-in</span></button>`
          : ""
      }
    </div>`;
  }

  function render() {
    if (disposed) return;

    const vpnSummary = shell.isAndroid
      ? netInfo.android_vpn_active
        ? `Android VPN active (${netInfo.android_vpn_iface || "tunnel"})`
        : "No active Android VPN detected"
      : (() => {
          const upVpns = (netInfo.interfaces || [])
            .filter((i) => i.is_up && i.is_vpn_like)
            .map((i) => i.name);
          return upVpns.length > 0
            ? `Active VPN interface(s): ${upVpns.join(", ")}`
            : "No active VPN tunnel interface detected (tun/wg/tap/ppp)";
        })();

    const savedIface = cfg.torrent_bind_interface || "";
    const offlineSavedIface =
      savedIface && !(netInfo.interfaces || []).some((i) => i.name === savedIface)
        ? savedIface
        : null;

    const savedTarget = cfg.default_save_target || "";
    const savedSyncRemote = cfg.sync_remote || "";
    const installedAddons = addonsOv.others || [];

    container.innerHTML = `<div class="settings">
      <h1 class="display title">Settings</h1>

      <section class="settings-block">
        <div class="group-head"><span class="group-icon">${icons.grid}</span><span class="group-name">Charts and posters</span></div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Source</span>
            <span class="dim setting-about">${
              cfg.better_posters
                ? "BetterPosters: Trakt and TMDB charts on Home (when an IMDb-capable metadata add-on is installed), posters with rating tags, and fuller details."
                : "Your installed add-ons' own catalogs, posters and details"
            }</span>
          </div>
          <div class="segmented glass" role="radiogroup" aria-label="Charts and posters source">
            <i class="slider" aria-hidden="true"></i>
            <button type="button" class="${cfg.better_posters ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${cfg.better_posters ? "true" : "false"}" data-set-bp="true">BetterPosters</button>
            <button type="button" class="${!cfg.better_posters ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${!cfg.better_posters ? "true" : "false"}" data-set-bp="false">Add-on</button>
          </div>
        </div>
      </section>

      <section class="settings-block">
        <div class="group-head"><span class="group-icon">${icons.tv}</span><span class="group-name">Screen</span></div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">This screen: ${esc(screenSummary.title)}</span>
            <span class="dim setting-about">${esc(screenSummary.about)}</span>
          </div>
          <button type="button" class="pill glass" data-refresh-screen="1">${icons.refresh}<span>Check again</span></button>
        </div>
        ${
          shell.isWindows
            ? `<div class="setting-row glass">
                <div class="setting-copy">
                  <span class="setting-name">HDR output</span>
                  <span class="dim setting-about">Automatic sends HDR videos to the screen in HDR when Windows HDR is on. Always SDR tone-maps them. Applies from the next video.</span>
                </div>
                <div class="segmented glass" role="radiogroup" aria-label="HDR output">
                  <i class="slider" aria-hidden="true"></i>
                  <button type="button" class="${cfg.hdr_output ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${cfg.hdr_output ? "true" : "false"}" data-set-hdr="true">Automatic</button>
                  <button type="button" class="${!cfg.hdr_output ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${!cfg.hdr_output ? "true" : "false"}" data-set-hdr="false">Always SDR</button>
                </div>
              </div>`
            : ""
        }
      </section>

      <section class="settings-block">
        <div class="group-head"><span class="group-icon">${icons.globe}</span><span class="group-name">Artwork</span></div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">TMDB</span>
            <span class="dim setting-about">${
              tmdbChecking
                ? "Checking your key…"
                : cfg.tmdb_key
                ? "Connected: free sources run first; TMDB adds textless backdrops, actor/producer photos, videos and gap-fill stills"
                : "Optional. Free sources (BetterPosters, TVmaze, AniList, Wikidata) always run first; TMDB adds textless backdrops, actor photos, taglines and videos"
            }</span>
          </div>
          ${
            cfg.tmdb_key
              ? `<button type="button" class="pill glass" data-clear-tmdb="1">${icons.trash}<span>Remove key</span></button>`
              : `<button type="button" class="link-btn" data-ext-url="${esc(shell.tmdbKeyUrl || "https://www.themoviedb.org/settings/api")}">${icons.link}<span>Get a TMDB key</span></button>
                 <input class="key-field" id="tmdb-key-input" type="password" placeholder="TMDB API key" aria-label="TMDB API key" autocomplete="off" ${tmdbChecking ? "disabled" : ""} />`
          }
        </div>
        ${tmdbProblem ? `<p class="addon-problem" role="alert">${icons.alert}<span>${esc(tmdbProblem)}</span></p>` : ""}
      </section>

      <section class="settings-block">
        <div class="group-head"><span class="group-icon">${icons.magnet}</span><span class="group-name">Streaming</span></div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Audio language</span>
            <span class="dim setting-about">Play picks sources in this language first</span>
          </div>
          <select class="select-field" id="stream-lang-select" aria-label="Audio language">
            ${(shell.languages || [])
              .map(
                (l) =>
                  `<option value="${esc(l.key)}" ${(cfg.stream_language || "en") === l.key ? "selected" : ""}>${esc(l.label)}</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Up Next countdown</span>
            <span class="dim setting-about">Show a short countdown to the next episode when credits begin or an episode ends</span>
          </div>
          <div class="segmented glass" role="radiogroup" aria-label="Up Next countdown">
            <i class="slider" aria-hidden="true"></i>
            <button type="button" class="${cfg.auto_next ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${cfg.auto_next ? "true" : "false"}" data-set-autonext="true">On</button>
            <button type="button" class="${!cfg.auto_next ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${!cfg.auto_next ? "true" : "false"}" data-set-autonext="false">Off</button>
          </div>
        </div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Parallel downloads</span>
            <span class="dim setting-about">How many episodes or films download concurrently (cloud rclone uploads run on a separate queue)</span>
          </div>
          <select class="select-field" id="parallel-dl-select" aria-label="Parallel downloads">
            ${[1, 2, 3, 4, 5, 6]
              .map(
                (n) =>
                  `<option value="${n}" ${(cfg.max_parallel_downloads || 2) === n ? "selected" : ""}>${n === 1 ? "1 at a time" : `${n} in parallel`}</option>`
              )
              .join("")}
          </select>
        </div>
        ${
          !shell.isAndroid
            ? `<div class="setting-row glass">
                <div class="setting-copy">
                  <span class="setting-name">Minimize to system tray on close</span>
                  <span class="dim setting-about">Closing the window stops video playback and hides RStream in the system tray so downloads and cloud sync finish in the background</span>
                </div>
                <div class="segmented glass" role="radiogroup" aria-label="Minimize to system tray on close">
                  <i class="slider" aria-hidden="true"></i>
                  <button type="button" class="${cfg.close_to_tray ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${cfg.close_to_tray ? "true" : "false"}" data-set-tray="true">On</button>
                  <button type="button" class="${!cfg.close_to_tray ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${!cfg.close_to_tray ? "true" : "false"}" data-set-tray="false">Off</button>
                </div>
              </div>`
            : ""
        }
      </section>

      <section class="settings-block">
        <div class="group-head">
          <span class="group-icon">${icons.stack}</span>
          <span class="group-name">Add-ons</span>
          <span class="topbar-spacer"></span>
          <button type="button" class="pill glass small" data-check-addons="1" ${addonBusy ? "disabled" : ""}>
            ${icons.refresh}<span>${addonBusy ? "Working…" : "Check for updates"}</span>
          </button>
        </div>
        ${addonNote ? `<p class="check-note" role="status">${icons.check}<span>${esc(addonNote)}</span></p>` : ""}
        ${addonProblem ? `<p class="addon-problem" role="alert">${icons.alert}<span>${esc(addonProblem)}</span></p>` : ""}
        ${
          installedAddons.length === 0
            ? `<p class="dim" style="margin:6px 0 10px;">No Stremio add-ons installed. RStream bundles zero pre-configured add-ons — paste any Stremio manifest URL below.</p>`
            : `<div class="addon-list">
                ${installedAddons
                  .map(
                    (r) => `<div class="addon-row glass">
                      <span class="addon-name">${esc(r.name)}</span>
                      ${r.offers ? `<span class="dim addon-offers">${esc(r.offers)}</span>` : ""}
                      <span class="topbar-spacer"></span>
                      ${
                        r.update
                          ? `<button type="button" class="pill accent small" data-update-addon="${esc(r.handle)}" ${addonBusy ? "disabled" : ""}>${icons.refresh}<span>Update to ${esc(r.update)}</span></button>`
                          : r.version
                          ? `<span class="dim tnum addon-offers">v${esc(r.version)}</span>`
                          : ""
                      }
                      <button type="button" class="pill glass small" data-remove-addon="${esc(r.handle)}" ${addonBusy ? "disabled" : ""}>${icons.trash}<span>Remove</span></button>
                    </div>`
                  )
                  .join("")}
              </div>`
        }
        <div class="setting-row glass" style="margin-top:12px;">
          <div class="setting-copy">
            <span class="setting-name">Install Stremio add-on</span>
            <span class="dim setting-about">Install any Stremio-compatible manifest URL (https://…/manifest.json or stremio://…). Links stay masked and are never logged.</span>
          </div>
          <input class="key-field" id="custom-addon-input" type="password" placeholder="https://…/manifest.json" aria-label="Stremio add-on manifest URL" autocomplete="off" value="${esc(customUrlDraft)}" ${addonBusy ? "disabled" : ""} />
          <button type="button" class="pill accent small" id="custom-addon-btn" data-install-addon="1" ${addonBusy || !customUrlDraft.trim() ? "disabled" : ""}>${icons.plus}<span>Install</span></button>
        </div>
      </section>

      <section class="settings-block">
        <div class="group-head">
          <span class="group-icon">${icons.lock}</span>
          <span class="group-name">Torrent &amp; VPN killswitch</span>
          <span class="topbar-spacer"></span>
          <button type="button" class="pill glass small" data-refresh-net="1">${icons.refresh}<span>Refresh interfaces</span></button>
        </div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">VPN killswitch</span>
            <span class="dim setting-about">Block all BitTorrent P2P streaming and downloads (TCP, uTP, UDP/HTTP trackers, WebSeeds &amp; Mainline DHT) unless a VPN tunnel or bound interface is active. ${esc(vpnSummary)}.</span>
          </div>
          <div class="segmented glass" role="radiogroup" aria-label="Torrent VPN killswitch">
            <i class="slider" aria-hidden="true"></i>
            <button type="button" class="${cfg.torrent_killswitch ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${cfg.torrent_killswitch ? "true" : "false"}" data-set-ks="true">On</button>
            <button type="button" class="${!cfg.torrent_killswitch ? "seg wide on" : "seg wide"}" role="radio" aria-checked="${!cfg.torrent_killswitch ? "true" : "false"}" data-set-ks="false">Off</button>
          </div>
        </div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Bind network interface</span>
            <span class="dim setting-about">Pin all BitTorrent TCP, uTP, tracker &amp; DHT sockets directly to a specific OS interface (or Automatic to bind any active VPN tunnel).</span>
          </div>
          <select class="select-field" id="vpn-iface-select" aria-label="Bind torrent interface">
            <option value="" ${!savedIface ? "selected" : ""}>Automatic</option>
            ${offlineSavedIface ? `<option value="${esc(offlineSavedIface)}" selected>${esc(offlineSavedIface)} (offline)</option>` : ""}
            ${(netInfo.interfaces || [])
              .map((iface) => {
                const tags = [iface.is_vpn_like ? "VPN" : null, iface.is_up ? "up" : "down"]
                  .filter(Boolean)
                  .join(", ");
                return `<option value="${esc(iface.name)}" ${savedIface === iface.name ? "selected" : ""}>${esc(iface.name)} (${tags})</option>`;
              })
              .join("")}
          </select>
        </div>
        <div class="leak-card glass">
          <div class="leak-head">
            <span class="leak-title">Torrent Leak Test (ipleak.net) — Ephemeral RAM-Only</span>
            <span class="leak-badge">RAM-Only · Zero Disk Writes</span>
            <span class="topbar-spacer"></span>
            <button type="button" class="pill glass small" data-ext-url="https://ipleak.net">${icons.external}<span>Open ipleak.net</span></button>
          </div>
          <p class="dim leak-desc">Paste the temporary magnet URI from ipleak.net Torrent Address detection to verify tracker announces leave strictly through your bound VPN tunnel. Auto-expires after 60s.</p>
          <div class="leak-input-wrap">
            <input class="leak-input" id="leak-magnet-input" type="text" placeholder="ipleak.net Magnet URI" aria-label="ipleak.net Magnet URI" autocomplete="off" spellcheck="false" value="${esc(leakMagnet)}" />
            <button type="button" class="bare leak-paste" title="Paste from clipboard" data-paste-leak="1">${icons.clipboard}</button>
          </div>
          <div class="leak-actions">
            <button type="button" class="pill accent small leak-start" id="leak-start-btn" data-start-leak="1" ${!leakMagnet.trim() ? "disabled" : ""}>${icons.radar}<span>Start Leak Probe</span></button>
            <button type="button" class="pill glass small" data-stop-leak="1">${icons.stopCircle}<span>Stop &amp; Clear</span></button>
          </div>
          <div id="leak-status-slot">${renderLeakStatusHtml()}</div>
        </div>
      </section>

      <section class="settings-block">
        <div class="group-head"><span class="group-icon">${icons.upload}</span><span class="group-name">Rclone &amp; encrypted remotes</span></div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Default save destination</span>
            <span class="dim setting-about">Initial destination pre-selected in the Download dialog (local device storage or a configured rclone remote).</span>
          </div>
          <select class="select-field" id="def-save-select" aria-label="Default save destination">
            <option value="" ${!savedTarget ? "selected" : ""}>Local device</option>
            ${remotes.map((r) => `<option value="${esc(r.name)}" ${savedTarget === r.name ? "selected" : ""}>${esc(r.name)} (${esc(r.kind)})</option>`).join("")}
          </select>
        </div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Library, watch history &amp; progress sync</span>
            <span class="dim setting-about">Sync your Library, Continue Watching timestamps, watched episodes, bingeGroup locks, and track preferences across devices via RStream/.profiles/ (end-to-end encrypted on crypt remotes).</span>
          </div>
          <select class="select-field" id="sync-remote-select" aria-label="Library and progress sync remote">
            <option value="" ${!savedSyncRemote ? "selected" : ""}>Off (this device only)</option>
            ${remotes.map((r) => `<option value="${esc(r.name)}" ${savedSyncRemote === r.name ? "selected" : ""}>${esc(r.name)} (${esc(r.kind)})</option>`).join("")}
          </select>
        </div>
        ${
          savedSyncRemote
            ? `<div class="setting-row glass">
                <div class="setting-copy">
                  <span class="setting-name">Sync profile</span>
                  <span class="dim setting-about">Devices using the same profile name share watch history and progress; different profile names share cloud downloads without mixing watch history.</span>
                </div>
                <div class="account-actions">
                  <input class="key-field" id="sync-profile-input" style="max-width:160px;" type="text" placeholder="default" aria-label="Sync profile name" value="${esc(profileDraft)}" />
                  <button type="button" class="pill accent small" data-sync-now="1" ${rcSyncing ? "disabled" : ""}>${icons.refresh}<span>${rcSyncing ? "Syncing…" : "Sync now"}</span></button>
                </div>
              </div>`
            : ""
        }
        ${
          remotes.length > 0
            ? `<div class="addon-list">
                ${remotes
                  .map(
                    (r) => `<div class="addon-row glass">
                      <span class="addon-name">${esc(r.name)}</span>
                      <span class="dim addon-offers">${esc(r.kind)}</span>
                      <span class="topbar-spacer"></span>
                      <button type="button" class="pill glass small" data-del-remote="${esc(r.name)}">${icons.trash}<span>Delete</span></button>
                    </div>`
                  )
                  .join("")}
              </div>`
            : rcloneLoadErr
            ? `<p class="dim">Rclone unavailable: ${esc(rcloneLoadErr)}</p>`
            : ""
        }
        ${rcNote ? `<p class="check-note" role="status">${icons.check}<span>${esc(rcNote)}</span></p>` : ""}
        ${rcErr ? `<p class="addon-problem" role="alert">${icons.alert}<span>${esc(rcErr)}</span></p>` : ""}

        <div class="rclone-tabs glass" role="tablist" aria-label="Rclone setup tiers">
          <button type="button" class="${rcTab === "guided" ? "rclone-tab on" : "rclone-tab"}" role="tab" aria-selected="${rcTab === "guided"}" data-rc-tab="guided">Guided Provider Cards</button>
          <button type="button" class="${rcTab === "all" ? "rclone-tab on" : "rclone-tab"}" role="tab" aria-selected="${rcTab === "all"}" data-rc-tab="all">All Rclone Providers</button>
          <button type="button" class="${rcTab === "import" ? "rclone-tab on" : "rclone-tab"}" role="tab" aria-selected="${rcTab === "import"}" data-rc-tab="import">Import rclone.conf</button>
        </div>
        ${
          rcTab !== "import"
            ? `<div class="rclone-modes" role="radiogroup" aria-label="Remote setup mode">
                <button type="button" class="${rcMode === "CreateNew" ? "rclone-mode-btn on" : "rclone-mode-btn"}" role="radio" aria-checked="${rcMode === "CreateNew"}" data-rc-mode="CreateNew">${icons.plus}<span>Create New Remote</span></button>
                <button type="button" class="${rcMode === "ConnectExisting" ? "rclone-mode-btn on" : "rclone-mode-btn"}" role="radio" aria-checked="${rcMode === "ConnectExisting"}" data-rc-mode="ConnectExisting">${icons.users}<span>Connect Existing Remote</span></button>
              </div>`
            : ""
        }
        ${renderRcloneWizardHtml()}
      </section>

      <section class="settings-block">
        <div class="group-head">
          <span class="group-icon">${icons.film}</span>
          <span class="group-name">Player config &amp; GLSL shaders</span>
          <span class="topbar-spacer"></span>
          <button type="button" class="pill glass small" data-toggle-mpv-edit="1">${icons.pen}<span>${mpvEditOpen ? "Hide configs" : "Edit mpv.conf & input.conf"}</span></button>
        </div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Drop-in folder &amp; shaders</span>
            <span class="dim setting-about">Folder: ${esc(mpvData.mpv_dir || "mpv")} · ${(mpvData.shaders || []).length} shader(s) found in shaders/.</span>
          </div>
          <label class="pill glass small" style="cursor:pointer;">
            ${icons.upload}<span>Add .glsl / .hook</span>
            <input type="file" id="shader-file-input" ${shell.isAndroid ? "" : 'accept=".glsl,.hook"'} multiple style="display:none;" />
          </label>
        </div>
        ${
          (mpvData.shaders || []).length > 0
            ? `<div class="addon-list">
                ${mpvData.shaders
                  .map(
                    (sh) => `<div class="addon-row glass">
                      <span class="addon-name">${esc(sh.name)}</span>
                      ${sh.description ? `<span class="dim addon-offers">${esc(sh.description)}</span>` : ""}
                      <span class="topbar-spacer"></span>
                      <button type="button" class="pill glass small" data-del-shader="${esc(sh.name)}">${icons.trash}<span>Remove</span></button>
                    </div>`
                  )
                  .join("")}
              </div>`
            : ""
        }
        ${
          mpvEditOpen
            ? `<div class="account-form glass">
                <span class="setting-name">mpv.conf</span>
                <textarea class="import-area" id="mpv-conf-area" rows="6">${esc(mpvData.mpv_conf || "")}</textarea>
                <span class="setting-name">input.conf (keybinds also populate the in-player Commands menu)</span>
                <textarea class="import-area" id="input-conf-area" rows="6">${esc(mpvData.input_conf || "")}</textarea>
                <div class="account-actions">
                  <button type="button" class="pill accent small" data-save-mpv-cfg="1">${icons.check}<span>Save configs</span></button>
                </div>
              </div>`
            : ""
        }
        ${mpvNote ? `<p class="check-note" role="status">${icons.check}<span>${esc(mpvNote)}</span></p>` : ""}
        ${mpvErr ? `<p class="addon-problem" role="alert">${icons.alert}<span>${esc(mpvErr)}</span></p>` : ""}
      </section>

      <section class="settings-block">
        <div class="group-head"><span class="group-icon">${icons.history}</span><span class="group-name">Library data &amp; diagnostics</span></div>
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Import or export watch history</span>
            <span class="dim setting-about">Bring in a Trakt watched JSON, IMDb CSV, or RStream backup. Exports include no keys or add-on links.</span>
          </div>
          <div class="account-actions">
            <button type="button" class="pill glass small" data-toggle-hist-import="1">${icons.upload}<span>${importHistOpen ? "Hide import" : "Import"}</span></button>
            <button type="button" class="pill glass small" data-export-hist="1">${icons.download}<span>Export JSON</span></button>
          </div>
        </div>
        ${
          importHistOpen
            ? `<div class="account-form glass">
                <textarea class="import-area" id="hist-import-area" rows="5" placeholder="Paste Trakt watched JSON, RStream export JSON, or IMDb CSV…">${esc(importHistText)}</textarea>
                <div class="account-actions">
                  <button type="button" class="pill accent small" data-run-hist-import="1">${icons.check}<span>Import titles</span></button>
                </div>
              </div>`
            : ""
        }
        ${dataNote ? `<p class="check-note" role="status">${icons.check}<span>${esc(dataNote)}</span></p>` : ""}
        <div class="setting-row glass">
          <div class="setting-copy">
            <span class="setting-name">Diagnostic log</span>
            <span class="dim setting-about">Recent playback and system events with URLs, API keys, and tokens automatically redacted.</span>
          </div>
          <div class="account-actions">
            <button type="button" class="pill glass small" data-copy-diag="1">${icons.copy}<span>${diagCopied ? "Copied" : "Copy log"}</span></button>
            <button type="button" class="pill glass small" data-toggle-diag="1"><span>${diagOpen ? "Hide" : "View"}</span></button>
          </div>
        </div>
        ${diagOpen ? `<pre class="diag-log glass">${esc(diagText)}</pre>` : ""}
      </section>
    </div>`;

    bindInputs();
  }

  function renderLeakStatusHtml() {
    if (probeErr) {
      return `<p class="addon-problem" role="alert">${icons.alert}<span>${esc(probeErr)}</span></p>`;
    }
    if (!probeStatus.active && !probeStatus.summary && !probeStatus.error) {
      return "";
    }
    const iface = probeStatus.bound_interface || "default route";
    const base = probeStatus.active
      ? `${probeStatus.summary} · Bound: ${iface} · Trackers OK: ${probeStatus.trackers_ok}/${probeStatus.trackers_total} · ${probeStatus.remaining_secs}s remaining`
      : `${probeStatus.summary} · Bound: ${iface} · Trackers OK: ${probeStatus.trackers_ok}/${probeStatus.trackers_total}`;
    const full = probeStatus.error ? `${base} — ${probeStatus.error}` : base;
    return `<div class="${probeStatus.error ? "addon-problem" : "check-note tnum"}" role="status">
      ${probeStatus.error ? icons.alert : icons.check}<span>${esc(full)}</span>
    </div>`;
  }

  function bindInputs() {
    const stopKeys = (el) => el?.addEventListener("keydown", (e) => e.stopPropagation());

    const tmdbInput = container.querySelector("#tmdb-key-input");
    if (tmdbInput) {
      stopKeys(tmdbInput);
      tmdbInput.addEventListener("change", async () => {
        const key = tmdbInput.value.trim();
        if (!key || tmdbChecking) return;
        tmdbChecking = true;
        tmdbProblem = null;
        render();
        try {
          await invoke("check_tmdb_key", { key });
          tmdbChecking = false;
          await patchSettings({ tmdb_key: key });
        } catch (e) {
          tmdbChecking = false;
          tmdbProblem = String(e);
          render();
        }
      });
    }

    const langSel = container.querySelector("#stream-lang-select");
    if (langSel) {
      stopKeys(langSel);
      langSel.addEventListener("change", () => patchSettings({ stream_language: langSel.value }));
    }

    const pdlSel = container.querySelector("#parallel-dl-select");
    if (pdlSel) {
      stopKeys(pdlSel);
      pdlSel.addEventListener("change", () =>
        patchSettings({ max_parallel_downloads: parseInt(pdlSel.value, 10) })
      );
    }

    const customInput = container.querySelector("#custom-addon-input");
    if (customInput) {
      stopKeys(customInput);
      customInput.addEventListener("input", () => {
        customUrlDraft = customInput.value;
        const btn = container.querySelector("#custom-addon-btn");
        if (btn) btn.disabled = addonBusy || !customUrlDraft.trim();
      });
    }

    const vpnIfaceSel = container.querySelector("#vpn-iface-select");
    if (vpnIfaceSel) {
      stopKeys(vpnIfaceSel);
      vpnIfaceSel.addEventListener("change", () =>
        patchSettings({ torrent_bind_interface: vpnIfaceSel.value })
      );
    }

    const leakInput = container.querySelector("#leak-magnet-input");
    if (leakInput) {
      stopKeys(leakInput);
      leakInput.addEventListener("input", () => {
        leakMagnet = leakInput.value;
        const btn = container.querySelector("#leak-start-btn");
        if (btn) btn.disabled = !leakMagnet.trim();
      });
    }

    const defSaveSel = container.querySelector("#def-save-select");
    if (defSaveSel) {
      stopKeys(defSaveSel);
      defSaveSel.addEventListener("change", () =>
        patchSettings({ default_save_target: defSaveSel.value || "local" })
      );
    }

    const syncRemSel = container.querySelector("#sync-remote-select");
    if (syncRemSel) {
      stopKeys(syncRemSel);
      syncRemSel.addEventListener("change", () =>
        patchSettings({ sync_remote: syncRemSel.value })
      );
    }

    const syncProfInput = container.querySelector("#sync-profile-input");
    if (syncProfInput) {
      stopKeys(syncProfInput);
      syncProfInput.addEventListener("input", () => {
        profileDraft = syncProfInput.value;
      });
      syncProfInput.addEventListener("change", () =>
        patchSettings({ sync_profile: syncProfInput.value })
      );
    }

    container.querySelectorAll("[data-rc-remote-name]").forEach((el) => {
      stopKeys(el);
      el.addEventListener("input", () => {
        nameTouched = true;
        remoteName = el.value;
        const sub = container.querySelector("[data-rc-submit]");
        if (sub) sub.disabled = rcSaving || !remoteName.trim() || (cryptEnabled && !cryptPw.trim());
      });
    });

    container.querySelectorAll("[data-rc-param]").forEach((el) => {
      stopKeys(el);
      const handler = () => {
        const k = el.getAttribute("data-rc-param");
        if (k === "__crypt_pw") cryptPw = el.value;
        else if (k === "__crypt_salt") cryptSalt = el.value;
        else if (k === "__crypt_folder") cryptFolder = el.value;
        else rcParams[k] = el.value;
        const sub = container.querySelector("[data-rc-submit]");
        if (sub) sub.disabled = rcSaving || !remoteName.trim() || (cryptEnabled && !cryptPw.trim());
      };
      el.addEventListener("input", handler);
      el.addEventListener("change", handler);
    });

    const provSearch = container.querySelector("#rc-prov-search");
    if (provSearch) {
      stopKeys(provSearch);
      provSearch.addEventListener("input", () => {
        const pos = provSearch.selectionStart;
        providerSearch = provSearch.value;
        render();
        const nextEl = container.querySelector("#rc-prov-search");
        if (nextEl) {
          nextEl.focus();
          if (typeof pos === "number") nextEl.setSelectionRange(pos, pos);
        }
      });
    }

    const provSelect = container.querySelector("#rc-prov-select");
    if (provSelect) {
      stopKeys(provSelect);
      provSelect.addEventListener("change", () => {
        selectedPrefix = provSelect.value;
        rcParams = {};
        if (!nameTouched || !remoteName.trim()) remoteName = selectedPrefix;
        render();
      });
    }

    const rcIniArea = container.querySelector("#rc-import-ini");
    if (rcIniArea) {
      stopKeys(rcIniArea);
      rcIniArea.addEventListener("input", () => {
        importIniRaw = rcIniArea.value;
        const b = container.querySelector("[data-rc-save-ini]");
        if (b) b.disabled = !importIniRaw.trim() || rcSaving;
      });
    }

    const mpvArea = container.querySelector("#mpv-conf-area");
    if (mpvArea) {
      stopKeys(mpvArea);
      mpvArea.addEventListener("input", () => {
        mpvData.mpv_conf = mpvArea.value;
      });
    }
    const inpArea = container.querySelector("#input-conf-area");
    if (inpArea) {
      stopKeys(inpArea);
      inpArea.addEventListener("input", () => {
        mpvData.input_conf = inpArea.value;
      });
    }

    const shaderFileInput = container.querySelector("#shader-file-input");
    if (shaderFileInput) {
      shaderFileInput.addEventListener("change", async () => {
        const files = [...(shaderFileInput.files || [])];
        mpvNote = null;
        mpvErr = null;
        try {
          for (const f of files) {
            const text = await f.text();
            await invoke("mpv_shader_upload", { name: f.name, contents: text });
          }
          mpvData = await invoke("mpv_config_load");
          mpvNote = `Uploaded ${files.length} shader(s).`;
        } catch (e) {
          mpvErr = String(e);
        }
        render();
      });
    }

    const histArea = container.querySelector("#hist-import-area");
    if (histArea) {
      stopKeys(histArea);
      histArea.addEventListener("input", () => {
        importHistText = histArea.value;
      });
    }
  }

  async function submitRcloneWizard() {
    const cleanName = remoteName.trim();
    if (!cleanName || rcSaving) return;

    let provider = "";
    let isOauth = false;
    if (rcTab === "guided") {
      const g = GUIDED_PROVIDERS[guidedIdx] || GUIDED_PROVIDERS[0];
      provider = g.prefix;
      isOauth = g.is_oauth;
      if (provider === "s3" && !rcParams.provider) rcParams.provider = "Cloudflare";
      if (provider === "webdav" && !rcParams.vendor) rcParams.vendor = "nextcloud";
    } else {
      const p = allProviders.find((x) => x.prefix === selectedPrefix) || allProviders[0];
      provider = p ? p.prefix : selectedPrefix;
      isOauth = Boolean(p?.is_oauth);
    }

    const parameters = {};
    for (const [k, v] of Object.entries(rcParams)) {
      if (typeof v === "string" && v.trim()) parameters[k] = v;
    }
    const interactiveOauth = isOauth && !parameters.token;
    if (interactiveOauth) parameters.authorize_oauth = true;

    const canWrapCrypt = provider !== "crypt";
    const crypt =
      canWrapCrypt && cryptEnabled
        ? {
            password: cryptPw,
            salt: cryptSalt.trim() ? cryptSalt.trim() : null,
            folder: cryptFolder.trim(),
          }
        : null;

    rcSaving = true;
    rcOauthWaiting = interactiveOauth;
    rcNote = null;
    rcErr = null;
    render();

    try {
      const created = await invoke("rclone_setup_remote", {
        req: {
          name: cleanName,
          provider,
          parameters,
          mode: rcMode,
          crypt,
        },
      });
      cryptPw = "";
      cryptSalt = "";
      for (const sk of ["password", "pass", "secret_access_key", "client_secret", "token", "2fa"]) {
        delete rcParams[sk];
      }
      remotes = await invoke("rclone_remotes_list").catch(() => remotes);
      rcNote = `${rcMode === "ConnectExisting" ? "Connected" : "Created"} remote \`${created}\` ready.`;
    } catch (e) {
      rcErr = String(e);
    }
    rcOauthWaiting = false;
    rcSaving = false;
    render();
  }

  async function onClick(ev) {
    const ext = ev.target.closest("[data-ext-url]");
    if (ext) {
      openExternal(ext.getAttribute("data-ext-url"));
      return;
    }
    const bpBtn = ev.target.closest("[data-set-bp]");
    if (bpBtn) {
      patchSettings({ better_posters: bpBtn.getAttribute("data-set-bp") === "true" });
      return;
    }
    const hdrBtn = ev.target.closest("[data-set-hdr]");
    if (hdrBtn) {
      patchSettings({ hdr_output: hdrBtn.getAttribute("data-set-hdr") === "true" });
      return;
    }
    if (ev.target.closest("[data-refresh-screen]")) {
      invoke("screen_hdr_info")
        .then((s) => {
          screenSummary = s;
          shell.screenSummary = s;
          render();
        })
        .catch(() => {});
      return;
    }
    if (ev.target.closest("[data-clear-tmdb]")) {
      patchSettings({ clear_tmdb_key: true });
      return;
    }
    const anBtn = ev.target.closest("[data-set-autonext]");
    if (anBtn) {
      patchSettings({ auto_next: anBtn.getAttribute("data-set-autonext") === "true" });
      return;
    }
    const trayBtn = ev.target.closest("[data-set-tray]");
    if (trayBtn) {
      patchSettings({ close_to_tray: trayBtn.getAttribute("data-set-tray") === "true" });
      return;
    }

    // Add-ons
    if (ev.target.closest("[data-check-addons]")) {
      addonBusy = true;
      addonNote = null;
      addonProblem = null;
      render();
      try {
        const res = await invoke("addons_check_updates");
        addonsOv = res.overview || addonsOv;
        shell.addonsOverview = addonsOv;
        shell.setAddonUpdates(addonsOv.updates || 0);
        addonNote = res.note;
      } catch (e) {
        addonProblem = String(e);
      }
      addonBusy = false;
      render();
      return;
    }

    if (ev.target.closest("[data-install-addon]")) {
      const url = customUrlDraft.trim();
      if (!url || addonBusy) return;
      addonBusy = true;
      customUrlDraft = "";
      addonNote = null;
      addonProblem = null;
      render();
      try {
        const res = await invoke("addon_install", { url });
        addonsOv = res.overview || addonsOv;
        shell.addonsOverview = addonsOv;
        shell.setAddonUpdates(addonsOv.updates || 0);
        invalidateHomeCache();
        addonNote = `Installed ${res.installed_name}.`;
      } catch (e) {
        addonProblem = String(e);
      }
      addonBusy = false;
      render();
      return;
    }

    const remAddon = ev.target.closest("[data-remove-addon]");
    if (remAddon) {
      addonBusy = true;
      addonNote = null;
      addonProblem = null;
      render();
      try {
        const ov = await invoke("addon_remove", {
          handle: remAddon.getAttribute("data-remove-addon"),
        });
        addonsOv = ov;
        shell.addonsOverview = ov;
        shell.setAddonUpdates(ov.updates || 0);
        invalidateHomeCache();
      } catch (e) {
        addonProblem = String(e);
      }
      addonBusy = false;
      render();
      return;
    }

    const updAddon = ev.target.closest("[data-update-addon]");
    if (updAddon) {
      addonBusy = true;
      addonNote = null;
      addonProblem = null;
      render();
      try {
        const ov = await invoke("addon_update", {
          handle: updAddon.getAttribute("data-update-addon"),
        });
        addonsOv = ov;
        shell.addonsOverview = ov;
        shell.setAddonUpdates(ov.updates || 0);
        invalidateHomeCache();
      } catch (e) {
        addonProblem = String(e);
      }
      addonBusy = false;
      render();
      return;
    }

    // VPN & Leak Probe
    if (ev.target.closest("[data-refresh-net]")) {
      invoke("torrent_network_info")
        .then((info) => {
          netInfo = info || netInfo;
          render();
        })
        .catch(() => {});
      return;
    }
    const ksBtn = ev.target.closest("[data-set-ks]");
    if (ksBtn) {
      patchSettings({ torrent_killswitch: ksBtn.getAttribute("data-set-ks") === "true" });
      return;
    }
    if (ev.target.closest("[data-paste-leak]")) {
      const txt = await readClipboard();
      if (txt) {
        leakMagnet = txt;
        render();
      }
      return;
    }
    if (ev.target.closest("[data-start-leak]")) {
      probeErr = null;
      try {
        probeStatus = await invoke("torrent_leak_probe_start", { magnetUri: leakMagnet.trim() });
      } catch (e) {
        probeErr = String(e);
      }
      const slot = container.querySelector("#leak-status-slot");
      if (slot) slot.innerHTML = renderLeakStatusHtml();
      return;
    }
    if (ev.target.closest("[data-stop-leak]")) {
      leakMagnet = "";
      probeErr = null;
      probeStatus = await invoke("torrent_leak_probe_stop").catch(() => probeStatus);
      render();
      return;
    }

    // Rclone controls
    if (ev.target.closest("[data-sync-now]")) {
      rcSyncing = true;
      rcNote = null;
      rcErr = null;
      render();
      try {
        await patchSettings({ sync_profile: profileDraft });
        const res = await invoke("rclone_sync_now");
        invalidateHomeCache();
        const total = (res?.synced_remotes || 0) + (res?.synced_events || 0);
        rcNote = total > 0 ? `Profile synced (${total} remote update(s) applied).` : "Profile synced (up to date).";
      } catch (e) {
        rcErr = `Sync failed: ${e}`;
      }
      rcSyncing = false;
      render();
      return;
    }

    const delRem = ev.target.closest("[data-del-remote]");
    if (delRem) {
      const name = delRem.getAttribute("data-del-remote");
      rcNote = null;
      rcErr = null;
      try {
        remotes = await invoke("rclone_delete_remote", { name });
        cfg = (await invoke("app_bootstrap")).settings || cfg;
        shell.settings = cfg;
        rcNote = `Removed remote ${name}.`;
      } catch (e) {
        rcErr = String(e);
      }
      render();
      return;
    }

    const rcTabBtn = ev.target.closest("[data-rc-tab]");
    if (rcTabBtn) {
      rcTab = rcTabBtn.getAttribute("data-rc-tab");
      render();
      return;
    }
    const rcModeBtn = ev.target.closest("[data-rc-mode]");
    if (rcModeBtn) {
      rcMode = rcModeBtn.getAttribute("data-rc-mode");
      render();
      return;
    }
    const gBtn = ev.target.closest("[data-guided-idx]");
    if (gBtn) {
      guidedIdx = parseInt(gBtn.getAttribute("data-guided-idx"), 10);
      rcParams = {};
      if (!nameTouched || !remoteName.trim()) {
        remoteName = GUIDED_PROVIDERS[guidedIdx].default_name;
      }
      render();
      return;
    }
    if (ev.target.closest("[data-toggle-headless]")) {
      headlessOpen = !headlessOpen;
      render();
      return;
    }
    if (ev.target.closest("[data-toggle-adv]")) {
      showAdvanced = !showAdvanced;
      render();
      return;
    }
    if (ev.target.closest("[data-toggle-crypt]")) {
      cryptEnabled = !cryptEnabled;
      render();
      return;
    }
    const revBtn = ev.target.closest("[data-rc-reveal]");
    if (revBtn) {
      const k = revBtn.getAttribute("data-rc-reveal");
      if (revealedSecrets.has(k)) revealedSecrets.delete(k);
      else revealedSecrets.add(k);
      render();
      return;
    }
    const pasteSecBtn = ev.target.closest("[data-rc-paste]");
    if (pasteSecBtn) {
      const k = pasteSecBtn.getAttribute("data-rc-paste");
      const txt = await readClipboard();
      if (txt) {
        if (k === "__crypt_pw") cryptPw = txt;
        else if (k === "__crypt_salt") cryptSalt = txt;
        else rcParams[k] = txt;
        render();
      }
      return;
    }
    if (ev.target.closest("[data-rc-submit]")) {
      submitRcloneWizard();
      return;
    }
    if (ev.target.closest("[data-rc-cancel-oauth]")) {
      invoke("rclone_cancel_oauth").catch(() => {});
      return;
    }
    if (ev.target.closest("[data-rc-save-ini]")) {
      if (!importIniRaw.trim() || rcSaving) return;
      rcSaving = true;
      rcNote = null;
      rcErr = null;
      render();
      try {
        remotes = await invoke("rclone_import_conf", { rawIni: importIniRaw });
        importIniRaw = "";
        rcNote = "Imported rclone.conf safely (0600).";
      } catch (e) {
        rcErr = String(e);
      }
      rcSaving = false;
      render();
      return;
    }

    // Player config & shaders
    if (ev.target.closest("[data-toggle-mpv-edit]")) {
      mpvEditOpen = !mpvEditOpen;
      render();
      return;
    }
    if (ev.target.closest("[data-save-mpv-cfg]")) {
      mpvNote = null;
      mpvErr = null;
      try {
        const res = await invoke("mpv_config_save", {
          mpvConf: mpvData.mpv_conf || "",
          inputConf: mpvData.input_conf || "",
        });
        mpvData = await invoke("mpv_config_load");
        mpvNote = `Saved (${res.applied_options} safe mpv option(s), ${res.bindings_count} input.conf command(s)).`;
      } catch (e) {
        mpvErr = String(e);
      }
      render();
      return;
    }
    const delSh = ev.target.closest("[data-del-shader]");
    if (delSh) {
      mpvNote = null;
      mpvErr = null;
      try {
        await invoke("mpv_shader_delete", { name: delSh.getAttribute("data-del-shader") });
        mpvData = await invoke("mpv_config_load");
      } catch (e) {
        mpvErr = String(e);
      }
      render();
      return;
    }

    // History Import/Export & Diagnostics
    if (ev.target.closest("[data-toggle-hist-import]")) {
      importHistOpen = !importHistOpen;
      render();
      return;
    }
    if (ev.target.closest("[data-export-hist]")) {
      dataNote = null;
      try {
        const jsonText = await invoke("watch_history_export");
        await writeClipboard(jsonText);
        dataNote = "Watch history exported to rstream-history-export.json and copied to clipboard.";
      } catch (e) {
        dataNote = `Export failed: ${e}`;
      }
      render();
      return;
    }
    if (ev.target.closest("[data-run-hist-import]")) {
      if (!importHistText.trim()) return;
      dataNote = null;
      try {
        const n = await invoke("watch_history_import", { raw: importHistText });
        importHistText = "";
        importHistOpen = false;
        invalidateHomeCache();
        dataNote = `Imported ${n} title(s) into your Library.`;
      } catch (e) {
        dataNote = String(e);
      }
      render();
      return;
    }
    if (ev.target.closest("[data-copy-diag]")) {
      const report = await invoke("diagnostic_report").catch(() => "");
      diagText = report;
      await writeClipboard(report);
      diagCopied = true;
      render();
      return;
    }
    if (ev.target.closest("[data-toggle-diag]")) {
      if (!diagOpen) {
        diagText = await invoke("diagnostic_report").catch(() => "");
      }
      diagOpen = !diagOpen;
      render();
    }
  }

  container.addEventListener("click", onClick);
  render();

  // Load dynamic Settings panels in parallel
  Promise.all([
    invoke("addons_overview").catch(() => null),
    invoke("torrent_network_info").catch(() => null),
    invoke("rclone_remotes_list").then((r) => ({ ok: r })).catch((e) => ({ err: String(e) })),
    invoke("rclone_providers_list").catch(() => []),
    invoke("mpv_config_load").catch(() => null),
  ]).then(([ov, net, remRes, provs, mpv]) => {
    if (disposed) return;
    if (ov) {
      addonsOv = ov;
      shell.addonsOverview = ov;
      shell.setAddonUpdates(ov.updates || 0);
    }
    if (net) {
      netInfo = net;
      if (net.leak_probe) probeStatus = net.leak_probe;
    }
    if (remRes?.ok) {
      remotes = remRes.ok;
      rcloneLoadErr = null;
    } else if (remRes?.err) {
      rcloneLoadErr = remRes.err;
    }
    if (Array.isArray(provs)) allProviders = provs;
    if (mpv) mpvData = mpv;
    render();
  });

  let probePollBusy = false;
  probePollTimer = setInterval(async () => {
    if (disposed || probePollBusy || !probeStatus.active) return;
    probePollBusy = true;
    try {
      const next = await invoke("torrent_leak_probe_status");
      if (disposed) return;
      if (JSON.stringify(next) !== JSON.stringify(probeStatus)) {
        probeStatus = next;
        const slot = container.querySelector("#leak-status-slot");
        if (slot) slot.innerHTML = renderLeakStatusHtml();
      }
    } catch (_) {
    } finally {
      probePollBusy = false;
    }
  }, 500);

  return {
    refreshHistory() {},
    destroy() {
      disposed = true;
      if (probePollTimer) clearInterval(probePollTimer);
      invoke("torrent_leak_probe_stop").catch(() => {});
      container.removeEventListener("click", onClick);
    },
  };
}
