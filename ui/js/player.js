// Video Player HUD over transparent WebView (`libmpv` renders directly underneath):
// - Auto-hiding chrome (3s idle), chapter-tick scrubber, OSD feedback pills
// - Android touch gestures (double-tap ±10s, vertical swipe brightness/volume, 450ms long-press 2×)
// - Android rotation lock & Picture-in-Picture controls, Direct-mode HTML subtitle captions
// - Skip Intro / Skip Recap / Next Episode pill + Up Next 10s/5s auto-countdown card
// - 9 interactive sheets/dropdowns: Audio, Subtitles (with online subtitle search/download),
//   Chapters, Speed, Picture, GLSL Shaders, Commands (`input.conf` grouped menu for touch/mouse/TV!),
//   Details, and Shortcuts.

import { invoke, esc, formatClock } from "./api.js";
import { icons, iconBtn } from "./icons.js";

const SPEEDS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
const FITS = [
  { id: "Fit", name: "Fit", about: "The whole frame, letterboxed if needed" },
  { id: "Fill", name: "Fill", about: "Fills the screen, cropping the edges" },
  { id: "Stretch", name: "Stretch", about: "Stretches to screen dimensions" },
];
const PLAYER_KEYS = [
  [["Space", "K"], "Play or pause"],
  [["←", "→"], "Back or forward 10 seconds"],
  [["J", "L"], "Back or forward 10 seconds"],
  [["↑", "↓"], "Volume up or down"],
  [["M"], "Mute or unmute"],
  [["F"], "Full screen"],
  [["A"], "Cycle audio track"],
  [["C"], "Cycle subtitle track"],
  [["S"], "Subtitles & online search"],
  [[",", "."], "Subtitle timing −/+ 0.25 s"],
  [["[" , "]"], "Playback speed −/+ 0.25× (\\ resets)"],
  [["B"], "Chapters"],
  [["Z"], "Cycle picture fit (Fit / Fill / Stretch)"],
  [["I"], "Playback & HDR details"],
  [["N"], "Next episode"],
  [["H", "?"], "Show or hide shortcuts"],
  [["Esc", "Q"], "Leave player"],
];

function normalizeKeyForMpv(raw) {
  let parts = String(raw || "").split("+");
  let key = parts.pop() || "";
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const map = {
    " ": "SPACE",
    ArrowLeft: "LEFT",
    ArrowRight: "RIGHT",
    ArrowUp: "UP",
    ArrowDown: "DOWN",
    Escape: "ESC",
    Backspace: "BS",
    PageUp: "PGUP",
    PageDown: "PGDWN",
    Enter: "ENTER",
    Tab: "TAB",
  };
  let normKey = map[key] || (key.length === 1 ? key : key.toUpperCase());
  return {
    key: normKey,
    ctrl: mods.has("ctrl"),
    alt: mods.has("alt"),
    shift: mods.has("shift"),
    meta: mods.has("meta"),
  };
}

function isCycleFullscreen(cmd) {
  const parts = String(cmd || "").trim().split(/\s+/);
  return (
    parts.length === 2 &&
    parts[0].toLowerCase() === "cycle" &&
    parts[1].toLowerCase() === "fullscreen"
  );
}

export function renderPendingPlayer(host, title, step, shell) {
  host.innerHTML = `<div class="player pending" role="dialog" aria-label="${esc(title)}">
    <div class="player-top">
      <button type="button" class="bare" data-pending-cancel="1" aria-label="Back (Esc)" title="Back (Esc)">${icons.arrowLeft}</button>
      <div class="player-heading">
        <span class="player-title display">${esc(title)}</span>
        <span class="player-facts-line"><span>${esc(step)}</span></span>
      </div>
      <span class="topbar-spacer"></span>
      <button type="button" class="bare" data-pending-shortcuts="1" aria-label="Page shortcuts (?)" title="Page shortcuts (?)">${icons.keyboard}</button>
    </div>
    <div class="player-center" role="status" aria-label="${esc(step)}">
      <div class="player-pending-note"><div class="player-spinner"></div><span class="dim">${esc(step)}</span></div>
    </div>
  </div>`;
  host.querySelector("[data-pending-cancel]")?.addEventListener("click", () => {
    shell.cancelPlayback();
  });
  host.querySelector("[data-pending-shortcuts]")?.addEventListener("click", () => {
    shell.setShortcutsOpen(true);
  });
}

export function mountPlayer(host, shell) {
  let disposed = false;
  let shown = true;
  let hideTimer = null;
  let lastMousePoke = 0;
  let activeSheet = null; // "audio"|"subtitles"|"chapters"|"speed"|"picture"|"shaders"|"commands"|"info"|"keys"
  let sheetPointerDown = false;
  let sheetRenderPending = false;
  let scrubVal = null;
  let fullscreen = false;
  let rotationLocked = false;
  let osdTimer = null;

  let upNextDismissed = false;
  let upNextSecs = null;
  let upNextInterval = null;

  let mpvCfg = { bindings: [], menu_groups: [], shaders: [], shaders_dir: "" };
  let detailRows = [];

  let onlineSubs = { status: "idle", list: [] }; // idle | loading | ready | failed
  let subQuery = "";
  let subBusyUrl = null;
  let subAddedByUrl = new Map();

  let payload = {
    state: {
      loaded: false,
      paused: false,
      buffering: true,
      ended: false,
      position: 0,
      duration: 0,
      buffered: 0,
      volume: 100,
      muted: false,
      speed: 1.0,
      width: 0,
      height: 0,
      aspect: 1.777,
      codec: "",
      hwdec: "",
      fit: "Fit",
      direct: false,
      html_captions: false,
      subtitle: "",
      secondary_subtitle: "",
      sub_delay: 0,
      secondary_sub_delay: 0,
      audio_delay: 0,
      sub_scale: shell.settings?.sub_scale ?? 1.05,
      secondary_sub_scale: shell.settings?.secondary_sub_scale ?? shell.settings?.sub_scale ?? 1.05,
      sub_pos: 100,
      sub_bg: false,
      sub_stack: shell.settings?.sub_stack ?? true,
      tracks: [],
      chapters: [],
      active_shaders: [],
      error: null,
    },
    skip_offer: null,
    up_next_due: false,
    title: shell.playerStatus?.title || "",
    subtitle: shell.playerStatus?.subtitle || "",
    has_next: Boolean(shell.playerStatus?.has_next),
    next_label: shell.playerStatus?.next_label || null,
  };

  // Initial DOM skeleton — kept stable so scrubbing/dragging never loses pointer capture!
  host.innerHTML = `<div class="player" id="player-root">
    <div class="player-surface" id="player-surface"></div>
    <div id="player-caption-slot"></div>
    <div id="player-osd-slot"></div>
    <div id="player-upnext-slot"></div>
    <div id="player-skip-slot"></div>
    <div id="player-center-slot"></div>
    <div class="player-chrome" id="player-chrome">
      <div class="player-top">
        <button type="button" class="bare" data-p-act="close" aria-label="Back (Esc)" title="Back (Esc)">${icons.arrowLeft}</button>
        <div class="player-heading">
          <span class="player-title display" id="p-title"></span>
          <span class="player-facts-line" id="p-facts"></span>
        </div>
        <span class="topbar-spacer"></span>
        ${
          shell.isAndroid && !shell.isTv
            ? `<button type="button" class="bare" id="p-rot-btn" data-p-act="toggle_rot" aria-label="Lock orientation" title="Lock orientation">${icons.unlock}</button>
               <button type="button" class="bare" data-p-act="pip" aria-label="Picture-in-picture" title="Picture-in-picture">${icons.pip}</button>`
            : ""
        }
        <button type="button" class="bare" id="p-btn-keys" data-p-sheet="keys" aria-label="Player shortcuts (H / ?)" title="Player shortcuts (H / ?)">${icons.keyboard}</button>
        <button type="button" class="bare" id="p-btn-info" data-p-sheet="info" aria-label="Details (I)" title="Details (I)">${icons.info}</button>
      </div>

      <div class="player-mid" id="p-mid">
        <button type="button" class="bare" data-p-act="rewind" aria-label="Back 10 seconds (←)" title="Back 10 seconds (←)">${icons.rewind10}</button>
        <button type="button" class="bare player-big" id="p-play-btn" data-p-act="toggle_pause" aria-label="Pause (Space)" title="Pause (Space)">${icons.pause}</button>
        <button type="button" class="bare" data-p-act="forward" aria-label="Forward 10 seconds (→)" title="Forward 10 seconds (→)">${icons.forward10}</button>
      </div>

      <div class="player-bottom">
        <span class="player-time tnum" id="p-time-cur">0:00</span>
        <div class="scrubber-wrap" id="p-scrub-wrap">
          <input class="scrubber" id="p-scrubber" type="range" aria-label="Position" min="0" max="1" step="0.5" value="0" />
          <div id="p-chapter-ticks"></div>
        </div>
        <span class="player-time tnum dim" id="p-time-rem"></span>
        <div class="player-actions">
          <button type="button" class="bare" id="p-btn-chapters" data-p-sheet="chapters" aria-label="Chapters (B)" title="Chapters (B)" style="display:none">${icons.list}</button>
          <button type="button" class="bare" id="p-btn-audio" data-p-sheet="audio" aria-label="Audio tracks (A cycles them)" title="Audio tracks (A cycles them)">${icons.audio}</button>
          <button type="button" class="bare" id="p-btn-subtitles" data-p-sheet="subtitles" aria-label="Subtitles (S)" title="Subtitles (S)">${icons.subtitles}</button>
          <button type="button" class="bare" id="p-btn-speed" data-p-sheet="speed" aria-label="Speed ([ ])" title="Speed ([ ])">${icons.gauge}</button>
          <button type="button" class="bare" id="p-btn-picture" data-p-sheet="picture" aria-label="Picture (Z)" title="Picture (Z)">${icons.resize}</button>
          <button type="button" class="bare" id="p-btn-shaders" data-p-sheet="shaders" aria-label="GLSL Shaders" title="GLSL Shaders">${icons.sparkles}</button>
          <button type="button" class="bare" id="p-btn-commands" data-p-sheet="commands" aria-label="Commands (input.conf)" title="Commands (input.conf)">${icons.layers}</button>
          ${
            !shell.isAndroid
              ? `<button type="button" class="bare" id="p-mute-btn" data-p-act="toggle_mute" aria-label="Mute (M)" title="Mute (M)">${icons.audio}</button>
                 <input class="scrubber volume" id="p-vol-slider" type="range" aria-label="Volume" min="0" max="100" step="1" value="100" style="--played:100%;--buffered:0%" />
                 <button type="button" class="bare" id="p-fs-btn" data-p-act="toggle_fs" aria-label="Full screen (F)" title="Full screen (F)">${icons.expand}</button>`
              : ""
          }
          <button type="button" class="bare player-next" id="p-next-btn" data-p-act="next_episode" title="Next episode (N)" style="display:none"><span>Next</span>${icons.next}</button>
        </div>
      </div>
    </div>
    <div id="player-sheet-slot"></div>
  </div>`;

  const rootEl = host.querySelector("#player-root");
  const surfaceEl = host.querySelector("#player-surface");
  const captionSlot = host.querySelector("#player-caption-slot");
  const osdSlot = host.querySelector("#player-osd-slot");
  const upNextSlot = host.querySelector("#player-upnext-slot");
  const skipSlot = host.querySelector("#player-skip-slot");
  const centerSlot = host.querySelector("#player-center-slot");
  const chromeEl = host.querySelector("#player-chrome");
  const sheetSlot = host.querySelector("#player-sheet-slot");
  const scrubberEl = host.querySelector("#p-scrubber");
  const chapterTicksEl = host.querySelector("#p-chapter-ticks");
  const volSliderEl = host.querySelector("#p-vol-slider");
  const titleEl = host.querySelector("#p-title");
  const factsEl = host.querySelector("#p-facts");
  const midEl = host.querySelector("#p-mid");
  const playBtn = host.querySelector("#p-play-btn");
  const timeCurEl = host.querySelector("#p-time-cur");
  const timeRemEl = host.querySelector("#p-time-rem");
  const chBtn = host.querySelector("#p-btn-chapters");
  const muteBtn = host.querySelector("#p-mute-btn");
  const nextBtn = host.querySelector("#p-next-btn");
  const rotBtn = host.querySelector("#p-rot-btn");

  function setHtml(el, html) {
    if (el && el._prevHtml !== html) {
      el._prevHtml = html;
      el.innerHTML = html;
    }
  }

  function setText(el, text) {
    if (el && el.textContent !== text) {
      el.textContent = text;
    }
  }

  function say(text) {
    if (disposed) return;
    osdSlot.innerHTML = `<div class="player-osd" role="status">${esc(text)}</div>`;
    if (osdTimer) clearTimeout(osdTimer);
    osdTimer = setTimeout(() => {
      if (!disposed) osdSlot.innerHTML = "";
    }, 1400);
  }

  function isVisible() {
    const s = payload.state;
    return Boolean(
      shown || s.paused || activeSheet || scrubVal !== null || s.error || !s.loaded
    );
  }

  function poke() {
    shown = true;
    syncVisibility();
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!disposed) {
        shown = false;
        syncVisibility();
      }
    }, 3000);
  }

  function act(action, args = {}) {
    return invoke("player_action", { action, payload: args }).catch((e) => {
      say(String(e));
    });
  }

  function syncVisibility() {
    if (disposed) return;
    const vis = isVisible();
    rootEl.className = vis ? "player" : "player calm";
    if (!vis || activeSheet === "keys") {
      chromeEl.setAttribute("inert", "");
    } else {
      chromeEl.removeAttribute("inert");
    }
  }

  function loadMpvConfig() {
    invoke("mpv_config_load")
      .then((cfg) => {
        if (disposed) return;
        mpvCfg = cfg || mpvCfg;
        if (activeSheet === "shaders" || activeSheet === "commands") renderSheet();
      })
      .catch(() => {});
  }

  function ensureOnlineSubtitles() {
    if (onlineSubs.status === "loading" || onlineSubs.status === "ready") return;
    onlineSubs = { status: "loading", list: [] };
    if (activeSheet === "subtitles") renderSheet();
    invoke("player_online_subtitles")
      .then((list) => {
        if (disposed) return;
        onlineSubs = { status: "ready", list: list || [] };
        if (activeSheet === "subtitles") renderSheet();
      })
      .catch(() => {
        if (disposed) return;
        onlineSubs = { status: "failed", list: [] };
        if (activeSheet === "subtitles") renderSheet();
      });
  }

  function setSheet(next) {
    activeSheet = activeSheet === next ? null : next;
    poke();
    if (activeSheet === "subtitles") {
      if (onlineSubs.status === "failed") onlineSubs.status = "idle";
      ensureOnlineSubtitles();
    } else if (activeSheet === "info") {
      invoke("player_details")
        .then((rows) => {
          if (disposed) return;
          detailRows = rows || [];
          if (activeSheet === "info") renderSheet();
        })
        .catch(() => {});
    } else if (activeSheet === "shaders" || activeSheet === "commands") {
      loadMpvConfig();
    }
    syncHud();
    renderSheet(true);
  }

  function optionRowHtml({ on, label, about = "", attrs = "", role = "menuitemradio", badge = "" }) {
    return `<button type="button" class="${on ? "player-option on" : "player-option"}" role="${role}" aria-checked="${on ? "true" : "false"}" ${attrs}>
      <span class="player-option-text">
        <span class="player-option-label">${esc(label)}</span>
        ${about ? `<span class="player-option-about dim">${esc(about)}</span>` : ""}
      </span>
      ${badge ? `<span class="player-sub-slot tnum">${esc(badge)}</span>` : ""}
      ${on ? `<span class="player-option-check">${icons.check}</span>` : ""}
    </button>`;
  }

  function renderSheet(force = false) {
    if (disposed) return;
    if (!activeSheet) {
      sheetPointerDown = false;
      sheetRenderPending = false;
      if (sheetSlot._sheetKind) {
        sheetSlot._sheetKind = null;
        sheetSlot.innerHTML = "";
      }
      return;
    }
    if (!force && sheetPointerDown && sheetSlot._sheetKind === activeSheet) {
      sheetRenderPending = true;
      return;
    }
    const s = payload.state;
    const titles = {
      audio: "Audio",
      subtitles: "Subtitles",
      chapters: "Chapters",
      speed: "Speed",
      picture: "Picture",
      shaders: "Shaders",
      commands: "Commands",
      info: "Details",
      keys: "Shortcuts",
    };
    const sheetTitle = titles[activeSheet] || "Options";
    let inner = "";

    if (activeSheet === "audio" || activeSheet === "subtitles") {
      const isAudio = activeSheet === "audio";
      const tracks = (s.tracks || []).filter((t) => Boolean(t.audio) === isAudio);
      const activeSubs = !isAudio ? tracks.filter((t) => t.selected) : [];
      const subOn = activeSubs.length > 0;
      const dualOn = activeSubs.length >= 2;

      if (isAudio) {
        const ad = Number(s.audio_delay) || 0;
        inner += `<div class="player-stepper">
          <span class="player-stepper-label">Audio sync</span>
          <div class="player-stepper-controls">
            <button type="button" class="player-step-btn" data-step-act="audio_delay" data-val="${(ad - 0.1).toFixed(2)}">−0.1s</button>
            <button type="button" class="player-step-btn player-step-val tnum" title="Reset sync" data-step-act="audio_delay" data-val="0">${ad >= 0 ? "+" : ""}${ad.toFixed(2)} s</button>
            <button type="button" class="player-step-btn" data-step-act="audio_delay" data-val="${(ad + 0.1).toFixed(2)}">+0.1s</button>
          </div>
        </div>`;
      } else {
        const sd = Number(s.sub_delay) || 0;
        const sd2 = Number(s.secondary_sub_delay) || 0;
        const sc = Number(s.sub_scale) || 1.05;
        const sc2 = Number(s.secondary_sub_scale) || sc;
        const sp = Number(s.sub_pos) || 100;
        const subStack = s.sub_stack !== false;
        inner += `<div class="player-stepper">
          <span class="player-stepper-label">Sub 1 sync</span>
          <div class="player-stepper-controls">
            <button type="button" class="player-step-btn" data-step-act="sub_delay" data-val="${(sd - 0.25).toFixed(2)}">−0.25s</button>
            <button type="button" class="player-step-btn player-step-val tnum" title="Reset Sub 1 sync" data-step-act="sub_delay" data-val="0">${sd >= 0 ? "+" : ""}${sd.toFixed(2)} s</button>
            <button type="button" class="player-step-btn" data-step-act="sub_delay" data-val="${(sd + 0.25).toFixed(2)}">+0.25s</button>
          </div>
        </div>
        <div class="${dualOn ? "player-stepper" : "player-stepper muted"}">
          <span class="player-stepper-label">Sub 2 sync</span>
          <div class="player-stepper-controls">
            <button type="button" class="player-step-btn" ${dualOn ? "" : "disabled"} data-step-act="secondary_sub_delay" data-val="${(sd2 - 0.25).toFixed(2)}">−0.25s</button>
            <button type="button" class="player-step-btn player-step-val tnum" ${dualOn ? "" : "disabled"} title="Reset Sub 2 sync" data-step-act="secondary_sub_delay" data-val="0">${sd2 >= 0 ? "+" : ""}${sd2.toFixed(2)} s</button>
            <button type="button" class="player-step-btn" ${dualOn ? "" : "disabled"} data-step-act="secondary_sub_delay" data-val="${(sd2 + 0.25).toFixed(2)}">+0.25s</button>
          </div>
        </div>
        <div class="player-stepper">
          <span class="player-stepper-label">Sub 1 size</span>
          <div class="player-stepper-controls">
            <button type="button" class="player-step-btn" data-step-act="sub_scale" data-val="${(sc - 0.1).toFixed(2)}">−</button>
            <button type="button" class="player-step-btn player-step-val tnum" title="Reset Sub 1 size" data-step-act="sub_scale" data-val="1.05">${Math.round(sc * 100)}%</button>
            <button type="button" class="player-step-btn" data-step-act="sub_scale" data-val="${(sc + 0.1).toFixed(2)}">+</button>
          </div>
        </div>
        <div class="${dualOn ? "player-stepper" : "player-stepper muted"}">
          <span class="player-stepper-label">Sub 2 size</span>
          <div class="player-stepper-controls">
            <button type="button" class="player-step-btn" ${dualOn ? "" : "disabled"} data-step-act="secondary_sub_scale" data-val="${(sc2 - 0.1).toFixed(2)}">−</button>
            <button type="button" class="player-step-btn player-step-val tnum" ${dualOn ? "" : "disabled"} title="Reset Sub 2 size" data-step-act="secondary_sub_scale" data-val="1.05">${Math.round(sc2 * 100)}%</button>
            <button type="button" class="player-step-btn" ${dualOn ? "" : "disabled"} data-step-act="secondary_sub_scale" data-val="${(sc2 + 0.1).toFixed(2)}">+</button>
          </div>
        </div>
        <div class="player-stepper">
          <span class="player-stepper-label">Position &amp; box</span>
          <div class="player-stepper-controls">
            <button type="button" class="player-step-btn" data-step-act="sub_pos" data-val="${sp - 4}">Up</button>
            <button type="button" class="player-step-btn" data-step-act="sub_pos" data-val="${sp + 4}">Down</button>
            <button type="button" class="player-step-btn" aria-pressed="${s.sub_bg ? "true" : "false"}" data-step-act="sub_bg" data-val="${!s.sub_bg}">${s.sub_bg ? "Box on" : "Box off"}</button>
          </div>
        </div>
        <div class="player-stepper">
          <span class="player-stepper-label">Dual layout</span>
          <div class="player-stepper-controls">
            <button type="button" class="player-step-btn" aria-pressed="${subStack ? "true" : "false"}" data-step-act="sub_stack" data-val="true">Stacked</button>
            <button type="button" class="player-step-btn" aria-pressed="${!subStack ? "true" : "false"}" data-step-act="sub_stack" data-val="false">Top &amp; bottom</button>
            <button type="button" class="player-step-btn" ${dualOn ? "" : "disabled"} title="Swap Sub 1 and Sub 2" data-step-act="swap_subs" data-val="1">Swap</button>
          </div>
        </div>`;
      }

      if (!isAudio && tracks.length > 0) {
        inner += `<div class="player-options-head-row"><p class="player-options-head">In this video</p><span class="player-options-hint dim">Toggle up to 2</span></div>`;
      }
      if (!isAudio) {
        inner += optionRowHtml({
          on: !subOn,
          label: "Off",
          role: "menuitemcheckbox",
          attrs: `data-pick-track="sub" data-track-id=""`,
        });
      }
      for (const t of tracks) {
        let about = "";
        if (!isAudio && s.direct) {
          if (t.image) about = "Image subtitles: drawn by mpv, off the direct path";
          else if (t.styled) about = "Styled: full look on SDR, plain text over HDR";
        }
        const badge = !isAudio && dualOn && t.selected ? (t.secondary ? "2" : "1") : "";
        inner += optionRowHtml({
          on: Boolean(t.selected),
          label: t.label || `Track ${t.id}`,
          about,
          role: isAudio ? "menuitemradio" : "menuitemcheckbox",
          badge,
          attrs: `data-pick-track="${isAudio ? "audio" : "sub"}" data-track-id="${t.id}"`,
        });
      }
      if (isAudio && tracks.length === 0) {
        inner += `<p class="dim player-empty">No audio tracks.</p>`;
      }

      if (!isAudio) {
        const list = onlineSubs.list || [];
        const langs = [];
        for (const item of list) {
          if (item.language && !langs.includes(item.language)) langs.push(item.language);
        }
        const q = subQuery.trim().toLowerCase();
        const matching = list.filter(
          (it) =>
            !q ||
            String(it.language || "").toLowerCase().includes(q) ||
            String(it.code || "").toLowerCase().includes(q) ||
            String(it.release || "").toLowerCase().includes(q)
        );
        const counts = new Map();
        const shownRows = matching.slice(0, 40).map((it) => {
          const n = (counts.get(it.language) || 0) + 1;
          counts.set(it.language, n);
          return { sub: it, n };
        });

        inner += tracks.length === 0
          ? `<div class="player-options-head-row"><p class="player-options-head">Download</p><span class="player-options-hint dim">Toggle up to 2</span></div>`
          : `<p class="player-options-head">Download</p>`;
        inner += `<div class="sub-search">
          <span class="sub-search-icon" aria-hidden="true">${icons.search}</span>
          <input id="p-sub-search-input" type="search" placeholder="Search by language" aria-label="Search subtitles by language" value="${esc(subQuery)}" autocomplete="off" spellcheck="false" />
          ${subQuery ? `<button type="button" class="bare sub-search-clear" data-clear-sub-q="1" aria-label="Clear">${icons.close}</button>` : ""}
        </div>`;

        if (langs.length > 1) {
          inner += `<div class="sub-langs" role="group" aria-label="Languages">
            ${langs
              .slice(0, 10)
              .map((l) => {
                const on = subQuery.toLowerCase() === l.toLowerCase();
                return `<button type="button" class="${on ? "sub-lang on" : "sub-lang"}" aria-pressed="${on ? "true" : "false"}" data-sub-lang-chip="${esc(l)}">${esc(l)}</button>`;
              })
              .join("")}
          </div>`;
        }

        if (onlineSubs.status === "idle" || onlineSubs.status === "loading") {
          inner += `<div class="player-empty sub-loading dim"><span class="spinner" aria-hidden="true"></span><span>Looking for subtitles</span></div>`;
        } else if (onlineSubs.status === "failed") {
          inner += `<p class="dim player-empty">Subtitles couldn’t be found right now.</p>`;
        } else if (list.length === 0) {
          inner += `<p class="dim player-empty">No installed add-on has subtitles for this video.</p>`;
        } else {
          if (shownRows.length === 0) {
            inner += `<p class="dim player-empty">No subtitles matching “${esc(subQuery)}”.</p>`;
          }
          for (const { sub, n } of shownRows) {
            const addedId = subAddedByUrl.get(sub.url);
            const matchedTrack = addedId !== undefined ? tracks.find((t) => t.id === addedId) : null;
            const isLoading = subBusyUrl === sub.url;
            const isSelected = Boolean(matchedTrack?.selected);
            const slotBadge = dualOn && isSelected ? (matchedTrack.secondary ? "2" : "1") : "";
            const about = isLoading
              ? "Downloading…"
              : matchedTrack
              ? "Downloaded"
              : sub.release || sub.code || "";
            const subJson = esc(JSON.stringify(sub));
            inner += `<button type="button" class="${isSelected ? "player-option on" : "player-option"}" role="menuitemcheckbox" aria-checked="${isSelected ? "true" : "false"}" ${subBusyUrl && !isLoading ? "disabled" : ""} data-dl-online-sub="${subJson}" data-sub-url="${esc(sub.url)}">
              <span class="player-option-text">
                <span class="player-option-label">${esc(sub.language)} ${n}</span>
                <span class="player-option-about dim sub-release" title="${esc(about)}">${esc(about)}</span>
              </span>
              ${slotBadge ? `<span class="player-sub-slot tnum">${slotBadge}</span>` : ""}
              ${
                isLoading
                  ? `<span class="spinner" aria-hidden="true"></span>`
                  : isSelected
                  ? `<span class="player-option-check">${icons.check}</span>`
                  : !matchedTrack
                  ? `<span class="player-option-check dim">${icons.download}</span>`
                  : ""
              }
            </button>`;
          }
          if (matching.length > 40) {
            inner += `<p class="dim player-empty">${matching.length - 40} more: type a language to narrow the list.</p>`;
          }
        }
      }
    } else if (activeSheet === "chapters") {
      const chs = s.chapters || [];
      const pos = scrubVal ?? s.position ?? 0;
      chs.forEach((ch, idx) => {
        const nextStart = chs[idx + 1]?.start ?? Infinity;
        const on = pos >= ch.start && pos < nextStart;
        inner += optionRowHtml({
          on,
          label: ch.title || `Chapter ${idx + 1}`,
          about: formatClock(ch.start),
          attrs: `data-seek-chapter="${ch.start}"`,
        });
      });
    } else if (activeSheet === "speed") {
      for (const v of SPEEDS) {
        const on = Math.abs((s.speed || 1) - v) < 0.01;
        inner += optionRowHtml({
          on,
          label: v === 1.0 ? "Normal" : `${v}×`,
          attrs: `data-pick-speed="${v}"`,
        });
      }
    } else if (activeSheet === "picture") {
      for (const f of FITS) {
        inner += optionRowHtml({
          on: s.fit === f.id,
          label: f.name,
          about: f.about,
          attrs: `data-pick-fit="${f.id}"`,
        });
      }
      if (shell.isAndroid) {
        inner += `<p class="player-options-head">Output</p>`;
        inner += optionRowHtml({
          on: Boolean(s.direct),
          label: "Direct to the display",
          about: "MediaCodec straight to the screen: real HDR10, HLG and HDR10+, lowest power",
          attrs: `data-pick-direct="true"`,
        });
        inner += optionRowHtml({
          on: !s.direct,
          label: "Rendered by mpv",
          about: "Full ASS, GLSL shaders and image subtitles; HDR is tone-mapped to SDR",
          attrs: `data-pick-direct="false"`,
        });
      }
    } else if (activeSheet === "shaders") {
      const shaders = mpvCfg.shaders || [];
      if (shaders.length === 0) {
        inner += `<p class="dim player-empty">Drop .glsl or .hook shaders into ${esc(mpvCfg.shaders_dir || "mpv/shaders")} (or upload in Settings → Player).</p>`;
      }
      for (const sh of shaders) {
        const pStr = String(sh.path || "");
        const on = (s.active_shaders || []).includes(pStr);
        inner += optionRowHtml({
          on,
          label: sh.name,
          about: sh.description || "",
          attrs: `data-toggle-shader="${esc(pStr)}" data-shader-name="${esc(sh.name)}"`,
        });
      }
    } else if (activeSheet === "commands") {
      const groups = mpvCfg.menu_groups || [];
      if (groups.length === 0) {
        inner += `<p class="dim player-empty">No input.conf commands defined yet. Edit input.conf in Settings → Player.</p>`;
      }
      for (const grp of groups) {
        inner += `<p class="player-options-head">${esc(grp.group)}</p>`;
        for (const item of grp.items || []) {
          inner += `<button type="button" class="player-option" role="menuitem" data-run-mpv-cmd="${esc(item.command)}" data-cmd-label="${esc(item.label)}">
            <span class="player-option-text">
              <span class="player-option-label">${esc(item.label)}</span>
              <span class="player-option-about dim">${esc(item.command)}</span>
            </span>
            ${item.key_hint ? `<kbd class="keycap">${esc(item.key_hint)}</kbd>` : ""}
          </button>`;
        }
      }
    } else if (activeSheet === "keys") {
      inner += `<div class="shortcut-list player-keys">
        ${PLAYER_KEYS.filter(([k]) => !(shell.isAndroid && k[0] === "F") && (payload.has_next || k[0] !== "N"))
          .map(
            ([keys, what]) =>
              `<div class="shortcut"><span class="caps">${keys
                .map((c) => `<kbd class="keycap">${esc(c)}</kbd>`)
                .join("")}</span><span>${esc(what)}</span></div>`
          )
          .join("")}
      </div>`;
    } else if (activeSheet === "info") {
      inner += `<dl class="player-facts">
        ${detailRows
          .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
          .join("")}
      </dl>`;
    }

    if (sheetSlot._sheetKind !== activeSheet) {
      sheetSlot._sheetKind = activeSheet;
      sheetSlot.innerHTML = `<section class="player-sheet glass" role="dialog" aria-label="${esc(sheetTitle)}" ${activeSheet === "keys" ? 'aria-modal="true" tabindex="-1"' : ""}>
        <div class="sheet-head">
          <span class="group-name">${esc(sheetTitle)}</span>
          ${iconBtn({ label: "Close (Esc)", icon: icons.close, cls: "glass", attrs: 'data-close-sheet="1"' })}
        </div>
        <div class="player-options"></div>
      </section>`;
    }

    const optsEl = sheetSlot.querySelector(".player-options");
    let restoreSelector = null;
    if (
      optsEl &&
      optsEl.contains(document.activeElement) &&
      document.activeElement.id !== "p-sub-search-input" &&
      (shell.isTv || document.activeElement.matches(":focus-visible"))
    ) {
      const ae = document.activeElement;
      if (ae.hasAttribute("data-track-id") && ae.hasAttribute("data-pick-track")) {
        restoreSelector = `[data-pick-track="${CSS.escape(ae.getAttribute("data-pick-track"))}"][data-track-id="${CSS.escape(ae.getAttribute("data-track-id"))}"]`;
      } else if (ae.hasAttribute("data-sub-url")) {
        restoreSelector = `[data-sub-url="${CSS.escape(ae.getAttribute("data-sub-url"))}"]`;
      } else if (ae.hasAttribute("data-toggle-shader")) {
        restoreSelector = `[data-toggle-shader="${CSS.escape(ae.getAttribute("data-toggle-shader"))}"]`;
      } else if (ae.hasAttribute("data-step-act")) {
        restoreSelector = `[data-step-act="${CSS.escape(ae.getAttribute("data-step-act"))}"]`;
      }
    }
    const prevScroll = optsEl ? optsEl.scrollTop : 0;
    const changed = optsEl && optsEl._prevHtml !== inner;
    setHtml(optsEl, inner);
    if (changed && optsEl) {
      if (prevScroll > 0) optsEl.scrollTop = prevScroll;
      if (restoreSelector) {
        optsEl.querySelector(restoreSelector)?.focus({ preventScroll: true });
      }
    }

    if (changed) {
      const subSearchEl = sheetSlot.querySelector("#p-sub-search-input");
      if (subSearchEl) {
        subSearchEl.addEventListener("input", () => {
          const pos = subSearchEl.selectionStart;
          subQuery = subSearchEl.value;
          renderSheet();
          const nextEl = sheetSlot.querySelector("#p-sub-search-input");
          if (nextEl) {
            nextEl.focus();
            if (typeof pos === "number") nextEl.setSelectionRange(pos, pos);
          }
        });
        subSearchEl.addEventListener("keydown", (e) => {
          if (e.key !== "Escape") e.stopPropagation();
        });
      }
    }
  }

  function syncUpNextTimer() {
    const s = payload.state;
    const autoOn = Boolean(shell.settings?.auto_next);
    const active =
      autoOn &&
      payload.up_next_due &&
      payload.has_next &&
      !upNextDismissed &&
      !activeSheet &&
      !s.error &&
      scrubVal === null;

    if (!active) {
      if (upNextInterval) {
        clearInterval(upNextInterval);
        upNextInterval = null;
      }
      upNextSecs = null;
      upNextSlot.innerHTML = "";
      return;
    }

    if (!upNextInterval) {
      upNextSecs = s.ended ? 5 : 10;
      upNextInterval = setInterval(() => {
        if (disposed) return;
        if (upNextDismissed || activeSheet) return;
        if (payload.state.paused && !payload.state.ended) return;
        if (upNextSecs <= 1) {
          clearInterval(upNextInterval);
          upNextInterval = null;
          upNextSecs = null;
          act("next_episode");
          return;
        }
        upNextSecs -= 1;
        renderUpNextCard();
      }, 1000);
    }
    renderUpNextCard();
  }

  function renderUpNextCard() {
    const vis = isVisible();
    const cls = vis ? "player-upnext lifted" : "player-upnext";
    const meta = upNextSecs !== null ? `Up next in ${upNextSecs} s` : "Up next";
    const label = payload.next_label || "Next episode";
    let card = upNextSlot.querySelector(".player-upnext");
    if (!card) {
      upNextSlot.innerHTML = `<div class="${cls}" role="region" aria-label="Up next">
        <span class="player-upnext-meta">${esc(meta)}</span>
        <span class="player-upnext-title display">${esc(label)}</span>
        <div class="player-upnext-actions">
          <button type="button" class="pill accent" data-p-act="next_episode">${icons.play}<span>Play now</span></button>
          <button type="button" class="pill glass" data-dismiss-upnext="1"><span>Stay</span></button>
        </div>
      </div>`;
      return;
    }
    if (card.className !== cls) card.className = cls;
    setText(card.querySelector(".player-upnext-meta"), meta);
    setText(card.querySelector(".player-upnext-title"), label);
  }

  function syncHud() {
    if (disposed) return;
    syncVisibility();
    const s = payload.state;
    const vis = isVisible();
    const pos = scrubVal !== null ? scrubVal : Number(s.position) || 0;
    const dur = Math.max(0, Number(s.duration) || 0);
    const pct = (v) => (dur > 0 ? Math.min(100, Math.max(0, (v / dur) * 100)) : 0);

    setText(titleEl, payload.title || "");

    const stFacts = payload.facts || shell.playerStatus?.facts || {};
    const hw =
      payload.hardware !== undefined
        ? payload.hardware
        : s.hwdec && s.hwdec !== "no"
        ? s.hwdec
        : null;
    const pic = stFacts.picture || "";
    const shortPic = pic
      ? pic.includes("to SDR")
        ? `${pic.split(",")[0]} → SDR`
        : pic.split(",")[0]
      : "";
    const isHdr = /^(HDR|HLG|Dolby)/.test(pic) && !pic.includes("tone-mapped");

    const factsParts = [];
    if (payload.subtitle) factsParts.push(`<span>${esc(payload.subtitle)}</span>`);
    if (stFacts.resolution) factsParts.push(`<span>${esc(stFacts.resolution)}</span>`);
    if (stFacts.size) factsParts.push(`<span class="tnum" title="File size">${esc(stFacts.size)}</span>`);
    if (shortPic) {
      factsParts.push(
        `<span class="${isHdr ? "lit" : ""}" title="${esc(pic)}">${esc(shortPic)}</span>`
      );
    }
    if (s.loaded && s.codec) {
      factsParts.push(
        `<span class="${hw ? "" : "warn"}" title="${hw ? "Hardware decoding" : "Software decoding"}">${esc(hw || "Software")}</span>`
      );
    }
    setHtml(factsEl, factsParts.join(""));

    // Mid play/pause controls
    if (midEl) {
      midEl.style.display = s.loaded && !s.error ? "" : "none";
      if (playBtn) {
        setHtml(playBtn, s.paused ? icons.play : icons.pause);
        const playLabel = s.paused ? "Play (Space)" : "Pause (Space)";
        if (playBtn.getAttribute("aria-label") !== playLabel) {
          playBtn.setAttribute("aria-label", playLabel);
          playBtn.setAttribute("title", playLabel);
        }
      }
    }

    // Scrubber & time
    setText(timeCurEl, formatClock(pos));
    setText(timeRemEl, dur > 0 ? `-${formatClock(Math.max(0, dur - pos))}` : "");
    if (scrubVal === null) {
      scrubberEl.max = String(Math.max(1, dur));
      scrubberEl.value = String(pos);
    }
    scrubberEl.disabled = dur <= 0;
    scrubberEl.style.setProperty("--played", `${pct(pos).toFixed(2)}%`);
    scrubberEl.style.setProperty("--buffered", `${pct(pos + (Number(s.buffered) || 0)).toFixed(2)}%`);

    if (dur > 0 && Array.isArray(s.chapters) && s.chapters.length > 0) {
      setHtml(
        chapterTicksEl,
        s.chapters
          .filter((c) => c.start > 1 && c.start < dur - 1)
          .map(
            (c) =>
              `<span class="chapter-tick" style="left:${pct(c.start).toFixed(2)}%" title="${esc(c.title)}"></span>`
          )
          .join("")
      );
    } else {
      setHtml(chapterTicksEl, "");
    }

    // Bottom buttons state
    if (chBtn) chBtn.style.display = (s.chapters || []).length > 0 ? "" : "none";

    for (const id of ["chapters", "audio", "subtitles", "speed", "picture", "shaders", "commands", "info", "keys"]) {
      const b = host.querySelector(`#p-btn-${id}`);
      const pressed = activeSheet === id ? "true" : "false";
      if (b && b.getAttribute("aria-pressed") !== pressed) b.setAttribute("aria-pressed", pressed);
    }

    const subBtn = host.querySelector("#p-btn-subtitles");
    if (subBtn) {
      const activeSubCount = (s.tracks || []).filter((t) => !t.audio && t.selected).length;
      const badgeAttr = activeSubCount >= 2 ? String(activeSubCount) : "";
      if ((subBtn.getAttribute("data-badge") || "") !== badgeAttr) {
        if (badgeAttr) subBtn.setAttribute("data-badge", badgeAttr);
        else subBtn.removeAttribute("data-badge");
      }
    }

    if (volSliderEl) {
      const vol = Math.min(100, Math.max(0, Number(s.volume) || 0));
      volSliderEl.value = String(vol);
      volSliderEl.style.setProperty("--played", `${vol}%`);
      if (muteBtn) {
        setHtml(muteBtn, s.muted || vol <= 0 ? icons.muted : icons.audio);
        const muteLabel = s.muted ? "Unmute (M)" : "Mute (M)";
        if (muteBtn.getAttribute("aria-label") !== muteLabel) {
          muteBtn.setAttribute("aria-label", muteLabel);
        }
      }
    }

    if (nextBtn) nextBtn.style.display = payload.has_next ? "" : "none";

    if (rotBtn) {
      setHtml(rotBtn, rotationLocked ? icons.lock : icons.unlock);
      const rotPressed = rotationLocked ? "true" : "false";
      if (rotBtn.getAttribute("aria-pressed") !== rotPressed) {
        rotBtn.setAttribute("aria-pressed", rotPressed);
      }
    }

    // HTML subtitle captions (Android Direct mode, and Stacked plain-text dual subtitles;
    // ASS/SSA and bitmap subtitles always stay on libmpv's native libass renderer so formatting is kept)
    const subTracks = (s.tracks || []).filter((t) => !t.audio && t.selected && !t.image);
    const primaryOn = subTracks.some((t) => !t.secondary);
    const secondaryOn = subTracks.some((t) => t.secondary);
    const anyStyled = (s.tracks || []).some((t) => !t.audio && t.selected && (t.styled || t.image));
    const useHtmlCaptions = Boolean(
      s.html_captions ||
        (s.direct && subTracks.length > 0) ||
        (!s.direct && s.sub_stack !== false && primaryOn && secondaryOn && !anyStyled)
    );
    const pText = primaryOn ? (s.subtitle || "").trim() : "";
    const sText = secondaryOn ? (s.secondary_subtitle || "").trim() : "";
    if (useHtmlCaptions && (pText || sText)) {
      const subBottom = Math.min(35, Math.max(5, 107 - (Number(s.sub_pos) || 100)));
      const scale = s.sub_scale || 1.05;
      const scale2 = s.secondary_sub_scale || scale;
      const baseCls = `${vis ? " lifted" : ""}${s.sub_bg ? " bg" : ""}`;
      const linesHtml = (txt) =>
        txt
          .split("\n")
          .map((ln) => `<span>${esc(ln)}</span>`)
          .join("");
      if (s.sub_stack !== false || !secondaryOn) {
        const dual = primaryOn && secondaryOn;
        let groups = "";
        if (sText) {
          groups += `<div class="player-caption-group${dual ? " secondary" : ""}">${linesHtml(sText)}</div>`;
        }
        if (pText) {
          groups += `<div class="player-caption-group primary">${linesHtml(pText)}</div>`;
        } else if (dual && sText) {
          groups += `<div class="player-caption-group primary placeholder" aria-hidden="true"><span>&nbsp;</span></div>`;
        }
        setHtml(
          captionSlot,
          `<div class="player-caption${dual ? " dual" : ""}${baseCls}" style="--sub-scale:${scale};--sub2-scale:${scale2};--sub-bottom:${subBottom}%" aria-live="polite">${groups}</div>`
        );
      } else {
        let html = "";
        if (sText) {
          html += `<div class="player-caption top${baseCls}" style="--sub-scale:${scale};--sub2-scale:${scale2};--sub-top:${subBottom}%" aria-live="polite"><div class="player-caption-group secondary">${linesHtml(sText)}</div></div>`;
        }
        if (pText) {
          html += `<div class="player-caption${baseCls}" style="--sub-scale:${scale};--sub2-scale:${scale2};--sub-bottom:${subBottom}%" aria-live="polite"><div class="player-caption-group primary">${linesHtml(pText)}</div></div>`;
        }
        setHtml(captionSlot, html);
      }
    } else {
      setHtml(captionSlot, "");
    }

    // Error / Loading spinner center slot
    if (s.error) {
      setHtml(
        centerSlot,
        `<div class="player-center">
        <div class="glass panel player-error" role="alert">
          <span class="warn-icon big-icon">${icons.alert}</span>
          <p class="body-strong">${esc(s.error)}</p>
          <p class="dim">Another source may play; this one can also be tried again.</p>
          <div class="player-error-actions">
            <button type="button" class="pill accent" data-p-act="another_source">${icons.next}<span>Try another source</span></button>
            <button type="button" class="pill glass" data-p-act="retry">${icons.refresh}<span>Retry</span></button>
            <button type="button" class="pill glass" data-p-act="close">${icons.close}<span>Close</span></button>
          </div>
        </div>
      </div>`
      );
    } else if (s.buffering || !s.loaded) {
      setHtml(
        centerSlot,
        `<div class="player-center" aria-label="Loading"><div class="player-spinner"></div></div>`
      );
    } else {
      setHtml(centerSlot, "");
    }

    // Skip intro / recap / credits pill (updated in place so skip-in animation only plays once)
    syncUpNextTimer();
    const upNextActive = Boolean(upNextInterval);
    const offer = payload.skip_offer;
    if (
      offer &&
      !activeSheet &&
      !s.error &&
      scrubVal === null &&
      !(upNextActive && offer.kind === "Credits")
    ) {
      const lbl =
        offer.kind === "Intro"
          ? "Skip intro"
          : offer.kind === "Recap"
          ? "Skip recap"
          : "Next episode";
      const cls = vis ? "pill glass player-skip lifted" : "pill glass player-skip";
      let skipBtn = skipSlot.querySelector(".player-skip");
      if (!skipBtn) {
        skipSlot.innerHTML = `<button type="button" class="${cls}" title="Enter" data-skip-seg="1">
          <span class="player-skip-lbl">${lbl}</span>${icons.next}
        </button>`;
      } else {
        if (skipBtn.className !== cls) skipBtn.className = cls;
        setText(skipBtn.querySelector(".player-skip-lbl"), lbl);
      }
    } else if (skipSlot.firstChild) {
      skipSlot.innerHTML = "";
    }
  }

  // Scrubber & volume listeners
  scrubberEl.addEventListener("input", () => {
    scrubVal = parseFloat(scrubberEl.value);
    poke();
    syncHud();
  });
  scrubberEl.addEventListener("change", () => {
    const target = parseFloat(scrubberEl.value);
    scrubVal = null;
    if (!Number.isNaN(target)) act("seek_to", { seconds: target });
    syncHud();
  });

  if (volSliderEl) {
    volSliderEl.addEventListener("input", () => {
      const v = parseFloat(volSliderEl.value);
      if (!Number.isNaN(v)) act("set_volume", { volume: v });
    });
  }

  // Pointer & touch gestures on surface
  rootEl.addEventListener("mousemove", () => {
    if (shell.isAndroid) return;
    const now = Date.now();
    if (now - lastMousePoke >= 250 || !shown) {
      lastMousePoke = now;
      poke();
    }
  });

  let touchState = null;
  let touchDragLeft = null;
  let touchBoostPrev = null;
  let lastTap = null;
  let suppressClick = false;
  let longPressTimer = null;

  if (shell.isAndroid) {
    surfaceEl.addEventListener(
      "touchstart",
      (ev) => {
        const t = ev.touches[0];
        if (!t) return;
        const seq = (touchState?.seq || 0) + 1;
        touchState = { x: t.clientX, y: t.clientY, b: 0.5, v: 1.0, seq };
        touchDragLeft = null;
        if (longPressTimer) clearTimeout(longPressTimer);
        longPressTimer = setTimeout(() => {
          if (touchState?.seq === seq && touchDragLeft === null && !activeSheet) {
            touchBoostPrev = payload.state.speed || 1.0;
            suppressClick = true;
            act("set_speed", { speed: 2.0 });
            say("2× speed");
          }
        }, 450);
        Promise.all([
          invoke("player_action", { action: "android_get_brightness", payload: {} }),
          invoke("player_action", { action: "android_get_volume", payload: {} }),
        ])
          .then(([br, vr]) => {
            if (touchState?.seq !== seq) return;
            if (typeof br?.value === "number") touchState.b = br.value;
            if (typeof vr?.value === "number") touchState.v = vr.value;
          })
          .catch(() => {});
      },
      { passive: true }
    );

    surfaceEl.addEventListener(
      "touchmove",
      (ev) => {
        if (!touchState) return;
        const t = ev.touches[0];
        if (!t) return;
        const dx = t.clientX - touchState.x;
        const dy = touchState.y - t.clientY;
        if (touchDragLeft === null) {
          if (Math.abs(dy) > 22 && Math.abs(dy) > Math.abs(dx) * 1.4 && touchBoostPrev === null) {
            touchDragLeft = touchState.x < window.innerWidth * 0.5;
            suppressClick = true;
          } else {
            return;
          }
        }
        const delta = dy / 260;
        if (touchDragLeft) {
          const lvl = Math.min(1.0, Math.max(0.05, touchState.b + delta));
          act("android_set_brightness", { value: lvl });
          say(`Brightness ${Math.round(lvl * 100)}%`);
        } else {
          const lvl = Math.min(1.0, Math.max(0.0, touchState.v + delta));
          act("android_set_volume", { value: lvl });
          say(`Volume ${Math.round(lvl * 100)}%`);
        }
      },
      { passive: true }
    );

    const endTouch = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      if (touchBoostPrev !== null) {
        const prev = touchBoostPrev;
        touchBoostPrev = null;
        act("set_speed", { speed: prev });
        say(Math.abs(prev - 1.0) < 0.01 ? "Normal speed" : `Speed ${prev}×`);
        touchState = null;
        touchDragLeft = null;
        return;
      }
      const dragged = touchDragLeft !== null;
      const st = touchState;
      touchState = null;
      touchDragLeft = null;
      if (!dragged && st) {
        const now = Date.now();
        if (lastTap && now - lastTap.at < 320 && Math.abs(st.x - lastTap.x) < 120) {
          lastTap = null;
          if (st.x < window.innerWidth * 0.36) {
            suppressClick = true;
            act("seek_by", { seconds: -10 });
            say("−10 s");
            return;
          }
          if (st.x > window.innerWidth * 0.64) {
            suppressClick = true;
            act("seek_by", { seconds: 10 });
            say("+10 s");
            return;
          }
        }
        lastTap = { at: now, x: st.x };
      }
    };
    surfaceEl.addEventListener("touchend", endTouch, { passive: true });
    surfaceEl.addEventListener("touchcancel", endTouch, { passive: true });
  }

  surfaceEl.addEventListener("click", () => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (activeSheet) {
      setSheet(null);
    } else if (!isVisible()) {
      poke();
    } else if (shell.isAndroid) {
      shown = false;
      syncVisibility();
    } else {
      act("toggle_pause");
      poke();
    }
  });

  surfaceEl.addEventListener("dblclick", () => {
    if (shell.isAndroid) return;
    fullscreen = !fullscreen;
    act("set_fullscreen", { on: fullscreen });
  });

  // Guard against background `player-state` / async fetches replacing `.player-options` innerHTML
  // mid-press, and provide a `document.elementFromPoint` pointerup fallback whenever WebKitGTK
  // drops native `click` synthesis on slight pointer jitter inside a scrollable sheet.
  let sheetPress = null;
  const flushDeferredSheetRender = () => {
    if (!sheetPointerDown && sheetRenderPending) {
      sheetRenderPending = false;
      if (!disposed && activeSheet) renderSheet();
    }
  };
  const clearSheetPointer = (ev) => {
    const press = sheetPress;
    if (!sheetPointerDown && !press) return;
    const upX = typeof ev?.clientX === "number" ? ev.clientX : null;
    const upY = typeof ev?.clientY === "number" ? ev.clientY : null;
    const cancelled = ev?.type === "pointercancel" || ev?.type === "blur";
    setTimeout(() => {
      if (sheetPress === press) sheetPress = null;
      sheetPointerDown = false;
      if (
        !disposed &&
        !cancelled &&
        press &&
        !press.clicked &&
        upX !== null &&
        upY !== null &&
        Math.hypot(upX - press.x, upY - press.y) <= 14 &&
        Date.now() - press.at < 800
      ) {
        const hit = document.elementFromPoint(upX, upY);
        if (hit && sheetSlot.contains(hit) && !hit.closest("input, textarea, select")) {
          press.clicked = true;
          handlePlayerTapTarget(hit);
        }
      }
      flushDeferredSheetRender();
    }, 0);
  };
  sheetSlot.addEventListener("pointerdown", (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    sheetPointerDown = true;
    sheetPress = { x: ev.clientX, y: ev.clientY, at: Date.now(), clicked: false };
  });
  window.addEventListener("pointerup", clearSheetPointer, true);
  window.addEventListener("pointercancel", clearSheetPointer, true);
  window.addEventListener("blur", clearSheetPointer);

  // Delegated click handler inside player
  async function handlePlayerTapTarget(rawTarget) {
    if (!rawTarget || typeof rawTarget.closest !== "function") return;
    const target = rawTarget;
    const sheetBtn = target.closest("[data-p-sheet]");
    if (sheetBtn) {
      setSheet(sheetBtn.getAttribute("data-p-sheet"));
      return;
    }
    if (target.closest("[data-close-sheet]")) {
      setSheet(null);
      return;
    }
    if (target.closest("[data-dismiss-upnext]")) {
      upNextDismissed = true;
      syncUpNextTimer();
      return;
    }
    if (target.closest("[data-skip-seg]")) {
      if (payload.skip_offer) {
        act("skip_segment", { segment: payload.skip_offer });
        poke();
      }
      return;
    }

    const pAct = target.closest("[data-p-act]");
    if (pAct) {
      const kind = pAct.getAttribute("data-p-act");
      poke();
      switch (kind) {
        case "close":
          shell.cancelPlayback();
          break;
        case "toggle_pause":
          act("toggle_pause");
          break;
        case "rewind":
          act("seek_by", { seconds: -10 });
          break;
        case "forward":
          act("seek_by", { seconds: 10 });
          break;
        case "toggle_mute":
          act("toggle_mute");
          break;
        case "toggle_fs":
          fullscreen = !fullscreen;
          act("set_fullscreen", { on: fullscreen });
          break;
        case "toggle_rot":
          rotationLocked = !rotationLocked;
          act("android_rotation_lock", { locked: rotationLocked });
          say(rotationLocked ? "Rotation locked" : "Rotation unlocked");
          syncHud();
          break;
        case "pip": {
          shown = false;
          syncVisibility();
          const res = await invoke("player_action", { action: "android_pip", payload: {} }).catch(() => null);
          if (!res?.ok) {
            shown = true;
            syncVisibility();
            say("Picture-in-picture isn't available");
          }
          break;
        }
        case "next_episode":
          act("next_episode");
          break;
        case "another_source":
          act("another_source");
          break;
        case "retry":
          act("retry");
          break;
        default:
          break;
      }
      return;
    }

    // Sheet option clicks
    const stepBtn = target.closest("[data-step-act]");
    if (stepBtn) {
      if (stepBtn.disabled) return;
      const k = stepBtn.getAttribute("data-step-act");
      const raw = stepBtn.getAttribute("data-val");
      if (k === "audio_delay") {
        const v = parseFloat(raw);
        payload.state.audio_delay = v;
        renderSheet(true);
        act("set_audio_delay", { seconds: v });
      } else if (k === "sub_delay") {
        const v = parseFloat(raw);
        payload.state.sub_delay = v;
        renderSheet(true);
        act("set_sub_delay", { seconds: v });
      } else if (k === "secondary_sub_delay") {
        const v = parseFloat(raw);
        payload.state.secondary_sub_delay = v;
        renderSheet(true);
        act("set_secondary_sub_delay", { seconds: v });
      } else if (k === "sub_scale") {
        const v = Math.min(2.0, Math.max(0.6, parseFloat(raw)));
        payload.state.sub_scale = v;
        if (shell.settings) shell.settings.sub_scale = v;
        syncHud();
        renderSheet(true);
        act("set_sub_scale", { scale: v });
      } else if (k === "secondary_sub_scale") {
        const v = Math.min(2.0, Math.max(0.6, parseFloat(raw)));
        payload.state.secondary_sub_scale = v;
        if (shell.settings) shell.settings.secondary_sub_scale = v;
        syncHud();
        renderSheet(true);
        act("set_secondary_sub_scale", { scale: v });
      } else if (k === "sub_pos") {
        const v = Math.min(100, Math.max(70, parseInt(raw, 10)));
        payload.state.sub_pos = v;
        syncHud();
        renderSheet(true);
        act("set_sub_pos", { pos: v });
      } else if (k === "sub_bg") {
        const on = raw === "true";
        payload.state.sub_bg = on;
        syncHud();
        renderSheet(true);
        act("set_sub_bg", { on });
      } else if (k === "sub_stack") {
        const on = raw === "true";
        payload.state.sub_stack = on;
        if (shell.settings) shell.settings.sub_stack = on;
        syncHud();
        renderSheet(true);
        act("set_sub_stack", { on });
      } else if (k === "swap_subs") {
        invoke("player_action", { action: "swap_subs", payload: {} })
          .then((r) => {
            if (Array.isArray(r?.tracks)) payload.state.tracks = r.tracks;
            if (typeof r?.html_captions === "boolean") payload.state.html_captions = r.html_captions;
            if (typeof r?.subtitle === "string") payload.state.subtitle = r.subtitle;
            if (typeof r?.secondary_subtitle === "string") {
              payload.state.secondary_subtitle = r.secondary_subtitle;
            }
            if (typeof r?.sub_delay === "number") payload.state.sub_delay = r.sub_delay;
            if (typeof r?.secondary_sub_delay === "number") {
              payload.state.secondary_sub_delay = r.secondary_sub_delay;
            }
            syncHud();
            renderSheet(true);
            if (r?.label) say(`Subtitles: ${r.label}`);
          })
          .catch((e) => say(String(e)));
      }
      return;
    }

    const pickTrack = target.closest("[data-pick-track]");
    if (pickTrack) {
      const kind = pickTrack.getAttribute("data-pick-track");
      const rawId = pickTrack.getAttribute("data-track-id");
      const id = rawId === "" ? null : parseInt(rawId, 10);
      if (kind === "audio") {
        act("select_audio", { id });
        setSheet(null);
      } else {
        invoke("player_action", { action: "toggle_sub", payload: { id } })
          .then((r) => {
            if (Array.isArray(r?.tracks)) {
              payload.state.tracks = r.tracks;
              if (typeof r?.html_captions === "boolean") payload.state.html_captions = r.html_captions;
              if (typeof r?.subtitle === "string") payload.state.subtitle = r.subtitle;
              if (typeof r?.secondary_subtitle === "string") {
                payload.state.secondary_subtitle = r.secondary_subtitle;
              }
              syncHud();
              renderSheet(true);
            }
            if (r?.label) say(`Subtitles: ${r.label}`);
          })
          .catch((e) => say(String(e)));
      }
      return;
    }

    if (target.closest("[data-clear-sub-q]")) {
      subQuery = "";
      renderSheet(true);
      return;
    }

    const langChip = target.closest("[data-sub-lang-chip]");
    if (langChip) {
      const l = langChip.getAttribute("data-sub-lang-chip") || "";
      subQuery = subQuery.toLowerCase() === l.toLowerCase() ? "" : l;
      renderSheet(true);
      return;
    }

    const dlSubBtn = target.closest("[data-dl-online-sub]");
    if (dlSubBtn) {
      if (subBusyUrl) return;
      try {
        const sub = JSON.parse(dlSubBtn.getAttribute("data-dl-online-sub"));
        const knownId = subAddedByUrl.get(sub.url);
        if (
          knownId !== undefined &&
          (payload.state.tracks || []).some((t) => !t.audio && t.id === knownId)
        ) {
          const r = await invoke("player_action", { action: "toggle_sub", payload: { id: knownId } });
          if (Array.isArray(r?.tracks)) {
            payload.state.tracks = r.tracks;
            syncHud();
            renderSheet(true);
          }
          if (r?.label) say(`Subtitles: ${r.label}`);
          return;
        }
        subBusyUrl = sub.url;
        renderSheet(true);
        const trackId = await invoke("player_load_online_subtitle", {
          url: sub.url,
          language: sub.language,
          code: sub.code,
        });
        subBusyUrl = null;
        subAddedByUrl.set(sub.url, trackId);
        renderSheet(true);
        const activeNames = (payload.state.tracks || [])
          .filter((t) => !t.audio && t.selected && t.id !== trackId)
          .map((t) => t.label);
        say(`Subtitles: ${activeNames.length ? `${activeNames[0]} + ${sub.language}` : sub.language}`);
      } catch (_) {
        subBusyUrl = null;
        renderSheet(true);
        say("Those subtitles couldn’t be loaded");
      }
      return;
    }

    const seekCh = target.closest("[data-seek-chapter]");
    if (seekCh) {
      act("seek_to", { seconds: parseFloat(seekCh.getAttribute("data-seek-chapter")) });
      setSheet(null);
      return;
    }

    const pickSpd = target.closest("[data-pick-speed]");
    if (pickSpd) {
      act("set_speed", { speed: parseFloat(pickSpd.getAttribute("data-pick-speed")) });
      setSheet(null);
      return;
    }

    const pickFit = target.closest("[data-pick-fit]");
    if (pickFit) {
      const nextFit = pickFit.getAttribute("data-pick-fit");
      payload.state.fit = nextFit;
      renderSheet(true);
      act("set_fit", { fit: nextFit });
      return;
    }

    const pickDirect = target.closest("[data-pick-direct]");
    if (pickDirect) {
      const nextDirect = pickDirect.getAttribute("data-pick-direct") === "true";
      payload.state.direct = nextDirect;
      if (!nextDirect) {
        payload.state.hwdec = "no";
        payload.hardware = null;
      }
      if (shell.settings) shell.settings.android_direct = nextDirect;
      syncHud();
      renderSheet(true);
      act("set_direct", { direct: nextDirect });
      return;
    }

    const toggleSh = target.closest("[data-toggle-shader]");
    if (toggleSh) {
      const path = toggleSh.getAttribute("data-toggle-shader");
      const name = toggleSh.getAttribute("data-shader-name") || "Shader";
      try {
        const res = await invoke("player_action", {
          action: "toggle_shader",
          payload: { path },
        });
        if (Array.isArray(res?.active_shaders)) {
          payload.state.active_shaders = res.active_shaders;
        }
        renderSheet(true);
        say(`${name}: ${res?.enabled ? "on" : "off"}`);
      } catch (e) {
        say(String(e));
      }
      return;
    }

    const runCmd = target.closest("[data-run-mpv-cmd]");
    if (runCmd) {
      const cmd = runCmd.getAttribute("data-run-mpv-cmd");
      const lbl = runCmd.getAttribute("data-cmd-label") || cmd;
      if (isCycleFullscreen(cmd)) {
        if (!shell.isAndroid) {
          fullscreen = !fullscreen;
          act("set_fullscreen", { on: fullscreen });
        }
      } else {
        try {
          const res = await invoke("player_action", { action: "run_mpv_command", payload: { command: cmd } });
          if (Array.isArray(res?.active_shaders)) {
            payload.state.active_shaders = res.active_shaders;
          }
          say(lbl);
        } catch (e) {
          say(String(e));
        }
      }
      setSheet(null);
    }
  }

  host.addEventListener("click", (ev) => {
    if (sheetPress) sheetPress.clicked = true;
    const fromPoint =
      ev.detail > 0 && typeof ev.clientX === "number"
        ? document.elementFromPoint(ev.clientX, ev.clientY)
        : null;
    const hit =
      fromPoint && host.contains(fromPoint)
        ? fromPoint
        : ev.target && typeof ev.target.closest === "function"
        ? ev.target
        : null;
    handlePlayerTapTarget(hit);
  });

  loadMpvConfig();
  poke();
  syncHud();

  return {
    refreshStatus() {
      if (disposed) return;
      if (shell.playerStatus?.title) payload.title = shell.playerStatus.title;
      if (shell.playerStatus?.subtitle) payload.subtitle = shell.playerStatus.subtitle;
      if (shell.playerStatus?.has_next != null) payload.has_next = Boolean(shell.playerStatus.has_next);
      if (shell.playerStatus?.next_label !== undefined) payload.next_label = shell.playerStatus.next_label;
      syncHud();
    },
    updateState(nextPayload) {
      if (disposed || !nextPayload) return;
      const prevTitle = payload.title;
      payload = nextPayload;
      if (payload.title !== prevTitle) {
        upNextDismissed = false;
        subAddedByUrl.clear();
        onlineSubs = { status: "idle", list: [] };
      }
      syncHud();
      if (activeSheet && ["audio", "subtitles", "chapters", "speed", "picture", "shaders"].includes(activeSheet)) {
        // Defer re-rendering while a pointer press is in flight or while typing in subtitle search
        const focused = document.activeElement;
        if (sheetPointerDown) {
          sheetRenderPending = true;
        } else if (!(focused && focused.id === "p-sub-search-input")) {
          renderSheet();
        }
      }
    },
    handleKey(keySpec) {
      if (disposed) return;
      const s = payload.state;
      if (activeSheet === "keys" && !["h", "H", "?", "Escape", "Backspace"].includes(keySpec)) {
        return;
      }

      // 1. Custom `input.conf` bindings take precedence!
      const norm = normalizeKeyForMpv(keySpec);
      const matched = (mpvCfg.bindings || []).find(
        (b) =>
          b.bind &&
          b.bind.key === norm.key &&
          Boolean(b.bind.ctrl) === norm.ctrl &&
          Boolean(b.bind.alt) === norm.alt &&
          Boolean(b.bind.shift) === norm.shift &&
          Boolean(b.bind.meta) === norm.meta
      );
      if (matched) {
        if (isCycleFullscreen(matched.action.command)) {
          if (!shell.isAndroid) {
            fullscreen = !fullscreen;
            act("set_fullscreen", { on: fullscreen });
          }
        } else {
          invoke("player_action", {
            action: "run_mpv_command",
            payload: { command: matched.action.command },
          })
            .then(() => say(matched.action.label))
            .catch((e) => say(String(e)));
        }
        poke();
        return;
      }

      // 2. Built-in player shortcuts
      if (keySpec === "Enter" && payload.skip_offer) {
        act("skip_segment", { segment: payload.skip_offer });
        poke();
        return;
      }
      if ([" ", "k", "K", "Enter", "MediaPlayPause"].includes(keySpec)) {
        act("toggle_pause");
        poke();
      } else if (keySpec === "MediaPlay") {
        if (s.paused) act("toggle_pause");
        poke();
      } else if (keySpec === "MediaPause") {
        if (!s.paused) act("toggle_pause");
        poke();
      } else if (["ArrowLeft", "j", "J", "MediaRewind"].includes(keySpec)) {
        act("seek_by", { seconds: -10 });
        say("−10 s");
        poke();
      } else if (["ArrowRight", "l", "L", "MediaFastForward"].includes(keySpec)) {
        act("seek_by", { seconds: 10 });
        say("+10 s");
        poke();
      } else if (keySpec === "Home") {
        act("seek_to", { seconds: 0 });
        say("Start");
        poke();
      } else if (/^[0-9]$/.test(keySpec)) {
        const p = parseInt(keySpec, 10) * 10;
        act("seek_percent", { percent: p });
        say(`${p}%`);
        poke();
      } else if (keySpec === "ArrowUp" || keySpec === "AudioVolumeUp") {
        const v = Math.min(130, (Number(s.volume) || 100) + 5);
        act("set_volume", { volume: v });
        say(`Volume ${Math.round(v)}`);
        poke();
      } else if (keySpec === "ArrowDown" || keySpec === "AudioVolumeDown") {
        const v = Math.max(0, (Number(s.volume) || 100) - 5);
        act("set_volume", { volume: v });
        say(`Volume ${Math.round(v)}`);
        poke();
      } else if (["m", "M", "AudioVolumeMute"].includes(keySpec)) {
        act("toggle_mute");
        say(s.muted ? "Sound on" : "Muted");
        poke();
      } else if ((keySpec === "f" || keySpec === "F") && !shell.isAndroid) {
        fullscreen = !fullscreen;
        act("set_fullscreen", { on: fullscreen });
        poke();
      } else if (keySpec === "a" || keySpec === "A") {
        invoke("player_action", { action: "cycle_audio", payload: {} })
          .then((r) => say(`Audio: ${r?.label || ""}`))
          .catch(() => {});
        poke();
      } else if (keySpec === "c" || keySpec === "C") {
        invoke("player_action", { action: "cycle_sub", payload: {} })
          .then((r) => say(`Subtitles: ${r?.label || ""}`))
          .catch(() => {});
        poke();
      } else if (keySpec === "s" || keySpec === "S") {
        setSheet("subtitles");
      } else if (keySpec === ",") {
        const d = (Number(s.sub_delay) || 0) - 0.25;
        act("set_sub_delay", { seconds: d });
        say(`Subtitle delay ${d >= 0 ? "+" : ""}${d.toFixed(2)} s`);
        poke();
      } else if (keySpec === ".") {
        const d = (Number(s.sub_delay) || 0) + 0.25;
        act("set_sub_delay", { seconds: d });
        say(`Subtitle delay ${d >= 0 ? "+" : ""}${d.toFixed(2)} s`);
        poke();
      } else if ((keySpec === "b" || keySpec === "B") && (s.chapters || []).length > 0) {
        setSheet("chapters");
      } else if (keySpec === "z" || keySpec === "Z") {
        const idx = FITS.findIndex((f) => f.id === s.fit);
        const next = FITS[(idx + 1) % FITS.length];
        act("set_fit", { fit: next.id });
        say(next.name);
        poke();
      } else if (keySpec === "i" || keySpec === "I") {
        setSheet("info");
      } else if (keySpec === "h" || keySpec === "H" || keySpec === "?") {
        setSheet("keys");
      } else if (["n", "N", "MediaTrackNext"].includes(keySpec) && payload.has_next) {
        act("next_episode");
      } else if (keySpec === "[") {
        const v = Math.max(0.25, Math.round(((s.speed || 1) - 0.25) * 100) / 100);
        act("set_speed", { speed: v });
        say(v === 1 ? "Normal speed" : `Speed ${v}×`);
        poke();
      } else if (keySpec === "]") {
        const v = Math.min(3.0, Math.round(((s.speed || 1) + 0.25) * 100) / 100);
        act("set_speed", { speed: v });
        say(v === 1 ? "Normal speed" : `Speed ${v}×`);
        poke();
      } else if (keySpec === "\\") {
        act("set_speed", { speed: 1.0 });
        say("Normal speed");
        poke();
      } else if ((keySpec === "Escape" || keySpec === "Backspace") && activeSheet) {
        setSheet(null);
      } else if (keySpec === "Escape" && fullscreen) {
        fullscreen = false;
        act("set_fullscreen", { on: false });
        poke();
      } else if (["Escape", "Backspace", "q", "Q", "MediaStop"].includes(keySpec)) {
        shell.cancelPlayback();
      }
    },
    destroy() {
      disposed = true;
      window.removeEventListener("pointerup", clearSheetPointer, true);
      window.removeEventListener("pointercancel", clearSheetPointer, true);
      window.removeEventListener("blur", clearSheetPointer);
      if (hideTimer) clearTimeout(hideTimer);
      if (osdTimer) clearTimeout(osdTimer);
      if (upNextInterval) clearInterval(upNextInterval);
      if (longPressTimer) clearTimeout(longPressTimer);
      host.innerHTML = "";
    },
  };
}
