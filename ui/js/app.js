// Root Shell (`app.js`):
// - Bootstraps settings, insets, screen HDR summary, history, and Android TV D-pad navigation (`tv.js`)
// - Renders `.topbar` (sliding `.dock`, `LastPlayed` progress ring, `Shortcuts` & `Search` orbs)
// - Manages `.playing` transparent mode so `libmpv` renders directly underneath the WebView
// - Hosts in-app YouTube `Theatre` modal, `AppShortcuts` sheet (`?`), `StatusChip` toast,
//   reactive `player-state` / `player-status` / `history-updated` listeners, and Android Back routing.

import {
  invoke,
  listenEvent,
  esc,
  ambientUrl,
  openExternal,
  installFallbackImageHandler,
  mediaKey,
  isFilmKind,
} from "./api.js";
import { icons, iconBtn } from "./icons.js";
import { mountHome } from "./home.js";
import { mountLibrary } from "./library.js";
import { mountSettings } from "./settings.js";
import { mountTitle } from "./title.js";
import { mountSearch } from "./search.js";
import { mountPlayer, renderPendingPlayer } from "./player.js";

const TABS = [
  { id: "home", title: "Home", icon: icons.house },
  { id: "library", title: "Library", icon: icons.stack },
  { id: "settings", title: "Settings", icon: icons.sliders },
];

function clipLabel(clip) {
  let k = clip.kind === "Behind the Scenes" ? "Behind the scenes" : clip.kind || "Video";
  if (clip.official && (clip.kind === "Trailer" || clip.kind === "Teaser")) {
    return `Official ${k.toLowerCase()}`;
  }
  return k;
}

function installShellMotionObservers() {
  const savedScroll = Object.create(null);
  const screenOf = (p) => {
    if (!p) return null;
    for (const c of ["home", "library", "settings"]) {
      if (p.querySelector("." + c)) return c;
    }
    return null;
  };
  const sync = () => {
    const p = document.querySelector(".page");
    const y = p ? p.scrollTop : 0;
    document.documentElement.classList.toggle("scrolled", y > 4);
    const tp = p && p.querySelector(".title-page");
    if (tp) tp.style.setProperty("--hero-y", Math.min(320, Math.max(0, y)) + "px");
    const s = screenOf(p);
    const el = s && p && p.querySelector("." + s);
    if (s && p && (!el || !el.dataset.loading)) savedScroll[s] = y;
  };
  document.addEventListener(
    "scroll",
    (e) => {
      if (e.target.classList && e.target.classList.contains("page")) sync();
    },
    true
  );

  const restoreScroll = () => {
    const p = document.querySelector(".page");
    if (!p) return;
    const title = p.querySelector(".title-page");
    if (title) {
      if (!title.dataset.topDone) {
        title.dataset.topDone = "1";
        p.scrollTop = 0;
        sync();
      }
      return;
    }
    const s = screenOf(p);
    const el = s && p.querySelector("." + s);
    if (el && !el.dataset.restored && !el.dataset.loading) {
      el.dataset.restored = "1";
      if (savedScroll[s]) p.scrollTop = savedScroll[s];
      sync();
    }
  };

  const slide = () =>
    document.querySelectorAll(".dock, .segmented").forEach((g) => {
      const s = g.querySelector(".slider");
      const on = g.querySelector(".dock-tab.on, .seg.on");
      if (!s) return;
      if (!on) {
        s.style.opacity = "0";
        return;
      }
      const at = [on.offsetLeft, on.offsetTop, on.offsetWidth, on.offsetHeight];
      if (s.dataset.at === at.join()) return;
      const first = !s.dataset.at;
      s.dataset.at = at.join();
      if (first) s.style.transition = "none";
      Object.assign(s.style, {
        transform: `translate3d(${at[0]}px, ${at[1]}px, 0)`,
        width: at[2] + "px",
        height: at[3] + "px",
        opacity: "1",
      });
      g.dataset.sliding = "";
      if (first) {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            s.style.transition = "";
          })
        );
      }
    });

  window.addEventListener("resize", () => requestAnimationFrame(slide));

  // Mouse glare on `.card-art`
  let cachedArt = null;
  let cachedRect = null;
  let glareRaf = 0;
  let lastX = 0;
  let lastY = 0;
  let pendingArt = null;
  const dropRect = () => {
    cachedRect = null;
  };
  window.addEventListener("scroll", dropRect, true);
  window.addEventListener("resize", dropRect);
  document.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType !== "mouse") return;
      const art = e.target.closest && e.target.closest(".card-art");
      if (!art) return;
      pendingArt = art;
      lastX = e.clientX;
      lastY = e.clientY;
      if (glareRaf) return;
      glareRaf = requestAnimationFrame(() => {
        glareRaf = 0;
        const a = pendingArt;
        if (!a || !a.isConnected) return;
        if (a !== cachedArt || !cachedRect) {
          cachedArt = a;
          cachedRect = a.getBoundingClientRect();
        }
        if (!cachedRect.width || !cachedRect.height) return;
        a.style.setProperty(
          "--mx",
          (((lastX - cachedRect.left) / cachedRect.width) * 100).toFixed(1) + "%"
        );
        a.style.setProperty(
          "--my",
          (((lastY - cachedRect.top) / cachedRect.height) * 100).toFixed(1) + "%"
        );
      });
    },
    { passive: true }
  );

  let framed = false;
  new MutationObserver(() => {
    if (framed) return;
    framed = true;
    requestAnimationFrame(() => {
      framed = false;
      restoreScroll();
      sync();
      slide();
    });
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class"],
  });
}

function setupYoutubeTheatreBridge() {
  if (window.__rstreamYtListening) return;
  window.__rstreamYtListening = true;
  window.__rstreamYt = {};
  window.addEventListener("message", (e) => {
    if (e.origin !== "https://www.youtube-nocookie.com" && e.origin !== "https://www.youtube.com")
      return;
    let d;
    try {
      d = typeof e.data === "string" ? JSON.parse(e.data) : e.data;
    } catch (_) {
      return;
    }
    const s = window.__rstreamYt;
    if (d && d.event === "onStateChange") s.state = d.info;
    if (d && d.event === "infoDelivery" && d.info) {
      if ("playerState" in d.info) s.state = d.info.playerState;
      if ("currentTime" in d.info) s.time = d.info.currentTime;
      if ("muted" in d.info) s.muted = d.info.muted;
    }
  });
}

function sendTheatreCommand(command) {
  const f = document.querySelector(".theatre iframe");
  if (!f || !f.contentWindow) return;
  const s = window.__rstreamYt || (window.__rstreamYt = {});
  const post = (func, args = []) =>
    f.contentWindow.postMessage(
      JSON.stringify({ event: "command", func, args }),
      "https://www.youtube-nocookie.com"
    );
  switch (command) {
    case "toggle":
      post(s.state === 1 ? "pauseVideo" : "playVideo");
      s.state = s.state === 1 ? 2 : 1;
      break;
    case "back":
      s.time = Math.max(0, (s.time || 0) - 10);
      post("seekTo", [s.time, true]);
      break;
    case "forward":
      s.time = (s.time || 0) + 10;
      post("seekTo", [s.time, true]);
      break;
    case "mute":
      post(s.muted ? "unMute" : "mute");
      s.muted = !s.muted;
      break;
    case "full": {
      const go = f.requestFullscreen || f.webkitRequestFullscreen;
      if (go) go.call(f);
      break;
    }
    default:
      break;
  }
}

async function main() {
  installFallbackImageHandler();
  setupYoutubeTheatreBridge();

  const root = document.getElementById("root");
  let boot;
  try {
    boot = await invoke("app_bootstrap");
  } catch (e) {
    root.innerHTML = `<div class="center-note"><div class="glass panel"><p>RStream couldn’t start</p><p class="dim">${esc(String(e))}</p></div></div>`;
    return;
  }

  if (boot.is_android) {
    const s = document.createElement("script");
    s.src = "js/tv.js";
    document.head.appendChild(s);
  }

  const shell = {
    isAndroid: Boolean(boot.is_android),
    isWindows: Boolean(boot.is_windows),
    isLinux: Boolean(boot.is_linux),
    isTv: Boolean(boot.is_tv),
    insets: boot.insets || [0, 0],
    settings: boot.settings || {},
    languages: boot.languages || [],
    addonsOverview: boot.addons || { updates: 0, others: [] },
    addonUpdates: boot.addons?.updates || 0,
    history: boot.history || { queries: [], items: [] },
    screenSummary: boot.screen_summary || { title: "", about: "" },
    tmdbKeyUrl: boot.tmdb_key_url || "https://www.themoviedb.org/settings/api",

    tab: "home",
    openedMedia: null,
    searchOpen: false,
    searchDraft: "",
    shortcutsOpen: false,
    theatre: null, // { about, clips, at }
    playerStatus: null,
    lastPlayed: null,

    lampSource: "",
    lampCss: "#f2efea",
    lampLayers: [],
  };

  let activeScreen = null;
  let activeSearch = null;
  let activePlayer = null;
  let failureToastTimer = null;
  let ytHandshakeTimer = null;
  let accentSeq = 0;
  const navStack = [];

  root.innerHTML = `<div class="app${shell.isAndroid ? " android" : ""}${shell.isLinux ? " linux" : ""}" id="app-shell" tabindex="-1" style="--lamp:#f2efea;--top-inset:${shell.insets[0]}px;--bottom-inset:${shell.insets[1]}px">
    <div class="ambient" id="ambient-slot" aria-hidden="true"></div>
    <div class="status-guard" aria-hidden="true"></div>
    <header class="topbar" id="topbar-slot"></header>
    <main class="page" id="page-slot"></main>
    <div id="status-toast-slot"></div>
    <div id="player-slot"></div>
    <div id="search-slot"></div>
    <div id="shortcuts-slot"></div>
    <div id="theatre-slot"></div>
  </div>`;

  const appEl = root.querySelector("#app-shell");
  const ambientSlot = root.querySelector("#ambient-slot");
  const topbarSlot = root.querySelector("#topbar-slot");
  const pageSlot = root.querySelector("#page-slot");
  const toastSlot = root.querySelector("#status-toast-slot");
  const playerSlot = root.querySelector("#player-slot");
  const searchSlot = root.querySelector("#search-slot");
  const shortcutsSlot = root.querySelector("#shortcuts-slot");
  const theatreSlot = root.querySelector("#theatre-slot");

  installShellMotionObservers();

  function syncAndroidBack() {
    if (!shell.isAndroid) return;
    const enabled = Boolean(
      shell.isTv ||
        shell.shortcutsOpen ||
        shell.searchOpen ||
        shell.openedMedia ||
        shell.theatre ||
        shell.playerStatus?.active
    );
    invoke("set_android_back_enabled", { enabled }).catch(() => {});
  }

  function syncShellClassesAndInert() {
    const isPlayingSession = shell.playerStatus?.kind === "playing" && shell.playerStatus?.active;
    appEl.classList.toggle("playing", Boolean(isPlayingSession));
    if (shell.shortcutsOpen) topbarSlot.setAttribute("inert", "");
    else topbarSlot.removeAttribute("inert");
    if (shell.searchOpen || shell.shortcutsOpen) pageSlot.setAttribute("inert", "");
    else pageSlot.removeAttribute("inert");
    syncAndroidBack();
  }

  shell.setLamp = (rawUrl) => {
    const clean = String(rawUrl || "").trim();
    if (clean === shell.lampSource) return;
    shell.lampSource = clean;
    if (!clean) {
      shell.lampCss = "#f2efea";
      appEl.style.setProperty("--lamp", shell.lampCss);
      return;
    }
    const amb = ambientUrl(clean);
    if (shell.lampLayers[shell.lampLayers.length - 1] !== amb) {
      shell.lampLayers = [...shell.lampLayers.filter((x) => x !== amb), amb].slice(-2);
      ambientSlot.innerHTML = shell.lampLayers
        .map((u) => `<img src="${esc(u)}" alt="" />`)
        .join("");
      if (shell.lampLayers.length > 1) {
        setTimeout(() => {
          if (shell.lampLayers[shell.lampLayers.length - 1] === amb) {
            shell.lampLayers = [amb];
            ambientSlot.innerHTML = `<img src="${esc(amb)}" alt="" />`;
          }
        }, 1100);
      }
    }
    const mySeq = ++accentSeq;
    invoke("accent_for", { url: clean })
      .then((hex) => {
        if (mySeq === accentSeq) {
          shell.lampCss = hex || "#f2efea";
          appEl.style.setProperty("--lamp", shell.lampCss);
        }
      })
      .catch(() => {});
  };

  shell.setAddonUpdates = (n) => {
    shell.addonUpdates = n;
    renderTopBar();
  };

  async function refreshLastPlayed() {
    try {
      shell.lastPlayed = await invoke("last_played_item");
      renderTopBar();
    } catch (_) {}
  }

  function lastPlayedHtml() {
    const lp = shell.lastPlayed;
    if (!lp || !lp.media) return "";
    const m = lp.media;
    const around = 141.37;
    const done = lp.resumes ? Math.min(around, Math.max(0, (lp.fraction || 0) * around)) : 0;
    const line = lp.line || "Carry on";
    const label = `${line}: ${m.name}`;
    return `<button type="button" class="last-played glass" title="${esc(label)}" aria-label="${esc(label)}" data-resume-last="1">
      <span class="lp-orb">
        <svg class="lp-ring" viewBox="0 0 48 48" aria-hidden="true">
          <circle class="lp-track" cx="24" cy="24" r="22.5"></circle>
          ${done > 0 ? `<circle class="lp-done" cx="24" cy="24" r="22.5" style="stroke-dasharray:${done.toFixed(1)} 200"></circle>` : ""}
        </svg>
        ${icons.play}
      </span>
      <span class="lp-text">
        <span class="lp-name">${esc(m.name)}</span>
        <span class="lp-line">${esc(line)}</span>
      </span>
    </button>`;
  }

  function renderTopBar() {
    let leftHtml = "";
    if (shell.openedMedia) {
      leftHtml = iconBtn({
        label: "Back",
        icon: icons.arrowLeft,
        cls: "glass",
        attrs: 'data-top-back="1"',
      });
    } else {
      leftHtml = `<span class="wordmark display">RStream</span>
      <nav class="dock glass" role="tablist" aria-label="Destinations">
        <i class="slider" aria-hidden="true"></i>
        ${TABS.map(
          (t) => `<button type="button" class="${shell.tab === t.id ? "dock-tab on" : "dock-tab"}" role="tab" aria-selected="${shell.tab === t.id ? "true" : "false"}" aria-label="${t.title}" title="${t.title}" data-dock-tab="${t.id}">
            ${t.icon}
            ${shell.tab === t.id ? `<span>${t.title}</span>` : ""}
            ${t.id === "settings" && shell.addonUpdates > 0 ? `<i class="tab-dot" aria-label="Add-on updates"></i>` : ""}
          </button>`
        ).join("")}
      </nav>`;
    }

    topbarSlot.innerHTML = `${leftHtml}
      <span class="topbar-spacer"></span>
      ${lastPlayedHtml()}
      ${iconBtn({ label: "Page shortcuts (?)", icon: icons.keyboard, cls: "glass", attrs: 'data-top-shortcuts="1"' })}
      ${iconBtn({ label: "Search (Ctrl+K)", icon: icons.search, cls: "glass", attrs: 'data-top-search="1"' })}`;
  }

  function mountCurrentPage() {
    if (activeScreen) {
      activeScreen.destroy();
      activeScreen = null;
    }
    pageSlot.innerHTML = "";
    if (shell.openedMedia) {
      activeScreen = mountTitle(pageSlot, shell.openedMedia, shell);
    } else if (shell.tab === "library") {
      activeScreen = mountLibrary(pageSlot, shell);
    } else if (shell.tab === "settings") {
      activeScreen = mountSettings(pageSlot, shell);
    } else {
      activeScreen = mountHome(pageSlot, shell);
    }
    renderTopBar();
    syncShellClassesAndInert();
  }

  shell.goTab = (tabId) => {
    const fromIdx = TABS.findIndex((t) => t.id === shell.tab);
    const toIdx = TABS.findIndex((t) => t.id === tabId);
    document.documentElement.style.setProperty("--dir", toIdx < fromIdx ? "-1" : "1");
    navStack.length = 0;
    shell.closeSearch();
    shell.openedMedia = null;
    shell.tab = tabId;
    mountCurrentPage();
  };

  function hideSearchForNavigation() {
    if (!shell.searchOpen) return;
    shell.searchOpen = false;
    if (activeSearch) {
      activeSearch.destroy();
      activeSearch = null;
    }
    syncShellClassesAndInert();
  }

  shell.openTitle = (media) => {
    if (!media) return;
    const prevKey = shell.openedMedia ? mediaKey(shell.openedMedia) : "";
    const nextKey = mediaKey(media);
    if (shell.searchOpen) {
      const snap = activeSearch ? activeSearch.getSnapshot() : { query: shell.searchDraft };
      navStack.push({
        from: "search",
        search: snap,
        prevMedia: shell.openedMedia,
        tab: shell.tab,
      });
      hideSearchForNavigation();
    } else if (shell.openedMedia && prevKey !== nextKey) {
      navStack.push({
        from: "title",
        prevMedia: shell.openedMedia,
        tab: shell.tab,
      });
    } else if (!shell.openedMedia) {
      navStack.push({
        from: "tab",
        tab: shell.tab,
      });
    }
    shell.openedMedia = media;
    if (prevKey !== nextKey) {
      mountCurrentPage();
    }
  };

  shell.navigateBack = () => {
    const entry = navStack.pop();
    if (entry?.from === "search") {
      shell.openedMedia = entry.prevMedia || null;
      if (entry.tab) shell.tab = entry.tab;
      mountCurrentPage();
      shell.restoreSearch(entry.search);
      return;
    }
    if (entry?.from === "title" && entry.prevMedia) {
      shell.openedMedia = entry.prevMedia;
      if (entry.tab) shell.tab = entry.tab;
      mountCurrentPage();
      return;
    }
    shell.openedMedia = null;
    if (entry?.tab && entry.tab !== shell.tab) {
      shell.tab = entry.tab;
    }
    mountCurrentPage();
  };

  shell.restoreSearch = (snapshot) => {
    shell.searchDraft = snapshot?.query || "";
    shell.searchOpen = true;
    if (activeSearch) {
      activeSearch.destroy();
      activeSearch = null;
    }
    activeSearch = mountSearch(searchSlot, shell, snapshot || "");
    syncShellClassesAndInert();
  };

  shell.openSearchWithQuery = (q) => {
    shell.searchDraft = q || "";
    shell.searchOpen = true;
    if (activeSearch) {
      activeSearch.setQuery(shell.searchDraft);
    } else {
      activeSearch = mountSearch(searchSlot, shell, shell.searchDraft);
    }
    syncShellClassesAndInert();
  };

  shell.closeSearch = () => {
    if (shell.searchDraft.trim().length >= 2) {
      invoke("search_history_remember_query", { query: shell.searchDraft })
        .then((h) => {
          shell.history = h;
        })
        .catch(() => {});
    }
    shell.searchDraft = "";
    if (shell.searchOpen) {
      shell.searchOpen = false;
      if (activeSearch) {
        activeSearch.destroy();
        activeSearch = null;
      }
      syncShellClassesAndInert();
    }
  };

  shell.setShortcutsOpen = (on) => {
    shell.shortcutsOpen = Boolean(on);
    renderShortcutsSheet();
    syncShellClassesAndInert();
  };

  shell.openTheatre = (about, videos, trailers, startYoutubeId = null) => {
    const clips = (videos || []).map((v) => ({
      youtube: v.youtube,
      name: v.name,
      kind: v.kind,
      official: Boolean(v.official),
    }));
    for (const tr of trailers || []) {
      if (tr.youtube && !clips.some((c) => c.youtube === tr.youtube)) {
        const n = clips.filter((c) => c.kind === "Trailer").length;
        clips.push({
          youtube: tr.youtube,
          name: n === 0 ? "Trailer" : `Trailer ${n + 1}`,
          kind: "Trailer",
          official: false,
        });
      }
    }
    if (clips.length === 0) return;
    const pos = startYoutubeId ? clips.findIndex((c) => c.youtube === startYoutubeId) : 0;
    shell.theatre = { about, clips, at: pos >= 0 ? pos : 0 };
    renderTheatre();
    syncShellClassesAndInert();
  };

  shell.closeTheatre = () => {
    shell.theatre = null;
    if (ytHandshakeTimer) {
      clearInterval(ytHandshakeTimer);
      ytHandshakeTimer = null;
    }
    theatreSlot.innerHTML = "";
    syncShellClassesAndInert();
  };

  shell.cancelPlayback = () => {
    invoke("cancel_playback").catch(() => {});
  };

  function isPendingPlayer() {
    const k = shell.playerStatus?.kind;
    return shell.playerStatus?.active && (k === "finding" || k === "connecting" || k === "opening");
  }

  function renderShortcutsSheet() {
    if (!shell.shortcutsOpen) {
      shortcutsSlot.innerHTML = "";
      return;
    }
    const rows = [];
    let context = "App";
    if (isPendingPlayer()) {
      rows.push([["Esc"], "Cancel opening"]);
      context = "Opening";
    } else if (shell.theatre) {
      rows.push(
        [["Space", "K"], "Play or pause"],
        [["J", "L"], "10 seconds back or on"],
        [["M"], "Mute or unmute"],
        [["F"], "Full screen"]
      );
      if (shell.theatre.clips.length > 1) {
        rows.push([["←", "→"], "Previous or next video"], [["1–9"], "Jump to a video"]);
      }
      rows.push([["Y"], "Open on YouTube"], [["Esc"], "Close the videos"]);
      context = "Videos";
    } else if (shell.searchOpen) {
      rows.push([["Enter"], "Search"], [["Esc"], "Close search"]);
      context = "Search";
    } else if (shell.openedMedia) {
      rows.push([["P"], "Play or resume"], [["S"], "Save"], [["T"], "Trailer"]);
      if (isFilmKind(shell.openedMedia.kind)) {
        rows.push([["W"], "Watched"], [["O"], "Choose source"]);
      }
      rows.push([["Esc"], "Back"]);
      context = "Title";
    } else {
      context = TABS.find((t) => t.id === shell.tab)?.title || "Home";
    }

    if (!isPendingPlayer()) {
      rows.push([["Ctrl", "K"], "Search"], [["Ctrl", "1–3"], "Home / Library / Settings"]);
      if (!shell.searchOpen) rows.push([["/"], "Search"]);
    }
    rows.push(
      [["Tab"], "Next control; Shift+Tab goes back"],
      [["Enter", "Space"], "Activate a focused button"],
      [["?"], "Show or hide shortcuts"]
    );

    shortcutsSlot.innerHTML = `<div class="scrim shortcuts-scrim" data-close-shortcuts="1">
      <section class="shortcuts glass" role="dialog" aria-modal="true" aria-label="${esc(context)} shortcuts" tabindex="-1" data-stop-shortcuts="1">
        <div class="sheet-head">
          <span class="group-icon">${icons.keyboard}</span>
          <span class="group-name">${esc(context)} shortcuts</span>
          ${iconBtn({ label: "Close (Esc)", icon: icons.close, cls: "glass", attrs: 'data-close-shortcuts="1"' })}
        </div>
        <div class="shortcut-list">
          ${rows
            .map(
              ([keys, what]) =>
                `<div class="shortcut"><span class="caps">${keys
                  .map((k) => `<kbd class="keycap">${esc(k)}</kbd>`)
                  .join("")}</span><span>${esc(what)}</span></div>`
            )
            .join("")}
        </div>
      </section>
    </div>`;
  }

  function renderTheatre() {
    if (!shell.theatre) {
      theatreSlot.innerHTML = "";
      return;
    }
    const { about, clips, at } = shell.theatre;
    const n = clips.length;
    const clip = clips[Math.min(at, n - 1)];
    if (!clip) return;
    const ytLink = `https://www.youtube.com/watch?v=${clip.youtube}`;

    theatreSlot.innerHTML = `<div class="scrim theatre-scrim" data-close-theatre="1">
      ${about.backdrop ? `<img class="theatre-glow" src="${esc(ambientUrl(about.backdrop))}" alt="" decoding="async" />` : ""}
      <section class="theatre glass" role="dialog" aria-modal="true" aria-label="Videos: ${esc(about.title)}" data-stop-theatre="1">
        <div class="theatre-stage">
          <div class="trailer-frame">
            <iframe src="https://www.youtube-nocookie.com/embed/${esc(clip.youtube)}?autoplay=1&playsinline=1&rel=0&modestbranding=1&enablejsapi=1" title="${esc(clip.name)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen="true" referrerpolicy="strict-origin-when-cross-origin"></iframe>
          </div>
        </div>
        <aside class="theatre-side">
          <div class="theatre-tools">
            ${
              n > 1
                ? `${iconBtn({ label: "Previous video (←)", icon: icons.arrowLeft, cls: "glass small", attrs: `data-th-go="${(at + n - 1) % n}"` })}
                   <span class="theatre-count tnum">${at + 1} / ${n}</span>
                   ${iconBtn({ label: "Next video (→)", icon: icons.arrowRight, cls: "glass small", attrs: `data-th-go="${(at + 1) % n}"` })}`
                : ""
            }
            <span class="theatre-spacer"></span>
            ${iconBtn({ label: "Open on YouTube", icon: icons.link, cls: "glass small", attrs: `data-th-yt="${esc(ytLink)}"` })}
            ${iconBtn({ label: "Close (Esc)", icon: icons.close, cls: "glass small", attrs: 'data-close-theatre="1"' })}
          </div>
          <div class="theatre-titles">
            ${
              about.logo
                ? `<img class="theatre-logo" src="${esc(about.logo)}" alt="${esc(about.title)}" data-fallbacks="[]" data-fb-html="${esc(`<h2 class="display theatre-title">${esc(about.title)}</h2>`)}" />`
                : `<h2 class="display theatre-title">${esc(about.title)}</h2>`
            }
            <div class="theatre-facts">
              ${about.rating ? `<span class="theatre-rating">${icons.star}<span class="tnum">${esc(about.rating)}</span></span>` : ""}
              ${(about.facts || []).map((f) => `<span>${esc(f)}</span>`).join("")}
            </div>
          </div>
          <div class="theatre-now">
            <span class="${clip.official ? "theatre-kind official" : "theatre-kind"}">${clip.official ? icons.check : icons.clapper}<span>${esc(clipLabel(clip))}</span></span>
            ${clip.name && clip.name !== clipLabel(clip) ? `<span class="theatre-name">${esc(clip.name)}</span>` : ""}
          </div>
          ${about.tagline ? `<p class="theatre-tagline">“${esc(about.tagline)}”</p>` : ""}
          ${
            about.director || (about.cast && about.cast.length > 0)
              ? `<div class="theatre-credits">
                  ${about.director ? `<p><span class="dim">${esc(about.director[0])} </span>${esc(about.director[1].join(", "))}</p>` : ""}
                  ${about.cast?.length ? `<p><span class="dim">With </span>${esc(about.cast.join(", "))}</p>` : ""}
                </div>`
              : ""
          }
          ${
            n > 1
              ? `<div class="theatre-list" role="list" aria-label="All videos">
                  ${clips
                    .map(
                      (c, i) => `<button type="button" class="${i === at ? "theatre-clip on" : "theatre-clip"}" role="listitem" aria-current="${i === at ? "true" : "false"}" data-th-go="${i}">
                        <span class="theatre-thumb">
                          <img src="https://i.ytimg.com/vi/${esc(c.youtube)}/mqdefault.jpg" alt="" loading="lazy" />
                          ${i === at ? `<span class="now-playing">${icons.play}</span>` : ""}
                          ${i < 9 ? `<kbd class="keycap clip-key" aria-hidden="true">${i + 1}</kbd>` : ""}
                        </span>
                        <span class="theatre-clip-text">
                          <span class="theatre-clip-name">${esc(c.name)}</span>
                          <span class="${c.official ? "theatre-clip-kind official" : "theatre-clip-kind"}">${esc(clipLabel(c))}</span>
                        </span>
                      </button>`
                    )
                    .join("")}
                </div>`
              : ""
          }
          <div class="theatre-keys" aria-hidden="true">
            <span><kbd class="keycap">Space</kbd>Play</span>
            <span><kbd class="keycap">J</kbd><kbd class="keycap">L</kbd>10 s</span>
            <span><kbd class="keycap">M</kbd>Mute</span>
            <span><kbd class="keycap">F</kbd>Full</span>
            ${n > 1 ? `<span><kbd class="keycap">←</kbd><kbd class="keycap">→</kbd>Videos</span>` : ""}
          </div>
        </aside>
      </section>
    </div>`;

    if (ytHandshakeTimer) clearInterval(ytHandshakeTimer);
    ytHandshakeTimer = setInterval(() => {
      const f = theatreSlot.querySelector("iframe");
      if (!f || !f.contentWindow) return;
      f.contentWindow.postMessage(
        JSON.stringify({ event: "listening", id: "rstream" }),
        "https://www.youtube-nocookie.com"
      );
    }, 1000);
  }

  function handlePlayerStatus(st) {
    shell.playerStatus = st;
    if (failureToastTimer) {
      clearTimeout(failureToastTimer);
      failureToastTimer = null;
    }

    const kind = st?.kind || "idle";
    if (kind === "playing" && st?.active) {
      toastSlot.innerHTML = "";
      if (shell.shortcutsOpen) shell.setShortcutsOpen(false);
      if (!activePlayer) {
        activePlayer = mountPlayer(playerSlot, shell);
      } else {
        activePlayer.refreshStatus();
      }
    } else {
      if (activePlayer) {
        activePlayer.destroy();
        activePlayer = null;
      }
      if (kind === "finding" || kind === "connecting" || kind === "opening") {
        toastSlot.innerHTML = "";
        const step =
          kind === "finding"
            ? "Finding a source"
            : kind === "connecting"
            ? "Connecting to peers"
            : "Opening";
        renderPendingPlayer(playerSlot, st.title || "Loading", step, shell);
      } else {
        playerSlot.innerHTML = "";
        if (kind === "failed" && st?.error) {
          toastSlot.innerHTML = `<div class="toast glass" role="status">
            <span class="warn-icon">${icons.alert}</span>
            <span>${esc(st.error)}</span>
            ${iconBtn({ label: "Dismiss", icon: icons.close, cls: "small", attrs: 'data-dismiss-toast="1"' })}
          </div>`;
          const errMsg = st.error;
          failureToastTimer = setTimeout(() => {
            if (shell.playerStatus?.kind === "failed" && shell.playerStatus?.error === errMsg) {
              shell.playerStatus = null;
              toastSlot.innerHTML = "";
            }
          }, 8000);
        } else {
          toastSlot.innerHTML = "";
        }
      }
    }
    syncShellClassesAndInert();
  }

  // Subscribe to backend events
  await listenEvent("player-status", handlePlayerStatus);
  await listenEvent("player-state", (payload) => {
    if (!activePlayer && shell.playerStatus?.active) {
      shell.playerStatus = { ...shell.playerStatus, kind: "playing", active: true };
      syncShellClassesAndInert();
      activePlayer = mountPlayer(playerSlot, shell);
    }
    if (activePlayer) activePlayer.updateState(payload);
  });
  await listenEvent("history-updated", () => {
    refreshLastPlayed();
    if (activeScreen && typeof activeScreen.refreshHistory === "function") {
      activeScreen.refreshHistory();
    }
  });

  // Topbar / toast / shortcuts / theatre delegated clicks
  topbarSlot.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-top-back]")) {
      shell.navigateBack();
      return;
    }
    const dockBtn = ev.target.closest("[data-dock-tab]");
    if (dockBtn) {
      shell.goTab(dockBtn.getAttribute("data-dock-tab"));
      return;
    }
    if (ev.target.closest("[data-top-shortcuts]")) {
      shell.setShortcutsOpen(true);
      return;
    }
    if (ev.target.closest("[data-top-search]")) {
      shell.openSearchWithQuery("");
      return;
    }
    if (ev.target.closest("[data-resume-last]")) {
      const m = shell.lastPlayed?.media;
      if (m) {
        invoke("resume_media", { media: m })
          .then((res) => {
            if (res?.action === "open_title") shell.openTitle(m);
          })
          .catch(() => {});
      }
    }
  });

  toastSlot.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-dismiss-toast]")) {
      shell.playerStatus = null;
      toastSlot.innerHTML = "";
    }
  });

  shortcutsSlot.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-close-shortcuts]") && !ev.target.closest("[data-stop-shortcuts]")) {
      shell.setShortcutsOpen(false);
      return;
    }
    if (ev.target.closest("button[data-close-shortcuts]")) {
      shell.setShortcutsOpen(false);
    }
  });

  theatreSlot.addEventListener("click", (ev) => {
    const ytBtn = ev.target.closest("[data-th-yt]");
    if (ytBtn) {
      openExternal(ytBtn.getAttribute("data-th-yt"));
      return;
    }
    const goBtn = ev.target.closest("[data-th-go]");
    if (goBtn && shell.theatre) {
      shell.theatre.at = parseInt(goBtn.getAttribute("data-th-go"), 10);
      renderTheatre();
      return;
    }
    if (ev.target.matches("[data-close-theatre]") || ev.target.closest("button[data-close-theatre]")) {
      shell.closeTheatre();
    }
  });

  // Global keyboard & Android Back (`Escape`) handler
  window.addEventListener("keydown", (ev) => {
    const tag = ev.target?.tagName;
    const isInput =
      tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || ev.target?.isContentEditable;

    if (shell.shortcutsOpen) {
      if (ev.key === "Escape" || ev.key === "Backspace" || ev.key === "?") {
        ev.preventDefault();
        shell.setShortcutsOpen(false);
      }
      return;
    }

    if (activePlayer) {
      if (ev.key === "Tab" || isInput) return;
      ev.preventDefault();
      let prefix = "";
      if (ev.ctrlKey) prefix += "Ctrl+";
      if (ev.altKey) prefix += "Alt+";
      if (ev.metaKey) prefix += "Meta+";
      if (ev.shiftKey && ev.key.length > 1) prefix += "Shift+";
      activePlayer.handleKey(`${prefix}${ev.key}`);
      return;
    }

    if (isPendingPlayer()) {
      if (ev.key === "Tab") return;
      ev.preventDefault();
      if (ev.key === "Escape" || ev.key === "Backspace") shell.cancelPlayback();
      else if (ev.key === "?") shell.setShortcutsOpen(true);
      return;
    }

    const ctrl = ev.ctrlKey || ev.metaKey;
    if (ctrl && (ev.key === "k" || ev.key === "K")) {
      ev.preventDefault();
      shell.openSearchWithQuery(shell.searchDraft);
      return;
    }
    if (ctrl && ["1", "2", "3"].includes(ev.key)) {
      ev.preventDefault();
      shell.goTab(TABS[parseInt(ev.key, 10) - 1].id);
      return;
    }

    if (shell.theatre) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        shell.closeTheatre();
        return;
      }
      if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        ev.preventDefault();
        const n = Math.max(1, shell.theatre.clips.length);
        shell.theatre.at =
          ev.key === "ArrowLeft" ? (shell.theatre.at + n - 1) % n : (shell.theatre.at + 1) % n;
        renderTheatre();
        return;
      }
      if (!ctrl && !ev.altKey && !isInput) {
        const k = ev.key.toLowerCase();
        if (k === " " || k === "k") {
          ev.preventDefault();
          sendTheatreCommand("toggle");
        } else if (k === "j") sendTheatreCommand("back");
        else if (k === "l") sendTheatreCommand("forward");
        else if (k === "m") sendTheatreCommand("mute");
        else if (k === "f") sendTheatreCommand("full");
        else if (k === "y") {
          const clip = shell.theatre.clips[shell.theatre.at];
          if (clip) openExternal(`https://www.youtube.com/watch?v=${clip.youtube}`);
        } else if (k === "?") shell.setShortcutsOpen(true);
        else if (/^[1-9]$/.test(k)) {
          const idx = parseInt(k, 10) - 1;
          if (idx < shell.theatre.clips.length) {
            shell.theatre.at = idx;
            renderTheatre();
          }
        }
      }
      return;
    }

    if (shell.searchOpen) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        shell.closeSearch();
      }
      return;
    }

    if (isInput || ctrl || ev.altKey) return;

    if (ev.key === "Escape" || ev.key === "Backspace") {
      if (activeScreen && typeof activeScreen.closeTopModal === "function" && activeScreen.closeTopModal()) {
        ev.preventDefault();
        return;
      }
      if (shell.openedMedia) {
        ev.preventDefault();
        shell.navigateBack();
        return;
      }
      if (shell.isTv && shell.tab !== "home") {
        ev.preventDefault();
        shell.goTab("home");
      }
      return;
    }

    if (ev.key === "?") {
      shell.setShortcutsOpen(!shell.shortcutsOpen);
    } else if (ev.key === "/") {
      ev.preventDefault();
      shell.openSearchWithQuery("");
    } else if (shell.openedMedia && activeScreen && typeof activeScreen.handleShortcut === "function") {
      activeScreen.handleShortcut(ev.key.toLowerCase());
    }
  });

  // Initial mount
  await refreshLastPlayed();
  mountCurrentPage();
  if (boot.player_status && boot.player_status.active) {
    handlePlayerStatus(boot.player_status);
  }
  appEl.focus();
}

main();
