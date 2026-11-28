// Full-window Search overlay: 280ms debounced Stremio catalog search, promoted TopMatch card,
// side-by-side Films / Series columns, Anime group, and persisted search history tokens/strip.

import {
  invoke,
  esc,
  ambientUrl,
  fallbackImgHtml,
  groupLabel,
  mediaMetaLine,
  mediaKey,
} from "./api.js";
import { icons, iconBtn } from "./icons.js";

const DEBOUNCE_MS = 280;

function searchRank(query, name) {
  const q = (query || "").trim().toLowerCase();
  const n = (name || "").trim().toLowerCase();
  if (!q || !n) return 99;
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  if (n.split(/\W+/).includes(q)) return 2;
  if (n.includes(q)) return 3;
  return 10;
}

function posterButtonHtml(item) {
  const m = item.media || item;
  const posters = item.posters || [m.poster, m.background].filter(Boolean);
  const payload = esc(JSON.stringify(m));
  return `<button type="button" class="poster" data-pick-media="${payload}" aria-label="${esc(m.name)}">
    <div class="frame">
      ${fallbackImgHtml(posters, {
        lazy: true,
        fallbackHtml: `<span class="frame-name">${esc(m.name)}</span>`,
      })}
    </div>
    <span class="poster-meta">${esc(mediaMetaLine(m, false))}</span>
  </button>`;
}

function topMatchHtml(item, sourceAddon) {
  const m = item.media || item;
  const posters = item.posters || [m.poster, m.background].filter(Boolean);
  const metaParts = [mediaMetaLine(m, true), sourceAddon || ""].filter(Boolean).join(", ");
  const payload = esc(JSON.stringify(m));
  return `<button type="button" class="top-match glass" data-pick-media="${payload}" aria-label="Open ${esc(m.name)}">
    ${m.background ? `<div class="top-art">${fallbackImgHtml([m.background], { lazy: false })}</div>` : ""}
    <div class="frame top-poster">${fallbackImgHtml(posters, { lazy: false })}</div>
    <div class="top-copy">
      <span class="lamp best" title="Best match" aria-label="Best match">${icons.star}</span>
      <span class="display top-title">${esc(m.name)}</span>
      <span class="meta">${esc(metaParts)}</span>
      ${m.description ? `<span class="synopsis clamp-2">${esc(m.description)}</span>` : ""}
    </div>
  </button>`;
}

export function mountSearch(host, shell, initialQuery = "") {
  let disposed = false;
  let query = initialQuery || shell.searchDraft || "";
  let searching = false;
  let outcome = null;
  let error = null;
  let generation = 0;
  let timer = null;

  shell.searchDraft = query;

  host.innerHTML = `<div class="search" role="dialog" aria-modal="true" aria-label="Search">
    <div class="search-ambient" aria-hidden="true">
      ${shell.lampSource ? `<img src="${esc(ambientUrl(shell.lampSource))}" alt="" decoding="async" />` : ""}
    </div>
    <div class="search-head">
      <div class="search-field glass" id="search-field-box">
        <span class="search-glyph">${icons.search}</span>
        <input id="search-input" class="query display" type="search" placeholder="Search" aria-label="Search films, series and anime" autocomplete="off" spellcheck="false" value="${esc(query)}" />
        <span id="search-clear-slot"></span>
      </div>
      ${iconBtn({ label: "Page shortcuts (?)", icon: icons.keyboard, cls: "glass", attrs: 'data-open-shortcuts="1"' })}
      ${iconBtn({ label: "Close (Esc)", icon: icons.close, cls: "glass", attrs: 'data-close-search="1"' })}
    </div>
    <p id="search-live-status" class="visually-hidden" aria-live="polite"></p>
    <div class="search-body" id="search-body"></div>
  </div>`;

  const inputEl = host.querySelector("#search-input");
  const fieldBox = host.querySelector("#search-field-box");
  const clearSlot = host.querySelector("#search-clear-slot");
  const liveStatus = host.querySelector("#search-live-status");
  const bodyEl = host.querySelector("#search-body");

  function syncHeaderControls() {
    fieldBox.classList.toggle("busy", searching);
    clearSlot.innerHTML = query
      ? iconBtn({ label: "Clear", icon: icons.backspace, cls: "small", attrs: 'data-clear-query="1"' })
      : "";
    if (searching) {
      liveStatus.textContent = "Searching";
    } else if (outcome) {
      const n = (outcome.results || []).length;
      liveStatus.textContent = n === 0 ? "" : n === 1 ? "1 title" : `${n} titles`;
    } else {
      liveStatus.textContent = "";
    }
  }

  function renderBody() {
    if (disposed) return;
    syncHeaderControls();
    const q = query.trim();
    const history = shell.history || { queries: [], items: [] };

    if (!q) {
      let html = "";
      if (Array.isArray(history.queries) && history.queries.length > 0) {
        html += `<div class="tokens">
          ${history.queries
            .slice(0, 8)
            .map(
              (past) =>
                `<button type="button" class="token glass" data-past-query="${esc(past)}">${icons.history}<span>${esc(past)}</span></button>`
            )
            .join("")}
          ${iconBtn({ label: "Clear history", icon: icons.trash, cls: "small", attrs: 'data-clear-history="1"' })}
        </div>`;
      }
      if (Array.isArray(history.items) && history.items.length > 0) {
        html += `<div class="group-head" title="Opened from search"><span class="group-icon">${icons.history}</span></div>
        <div class="strip">
          ${history.items
            .slice(0, 10)
            .map((m) => posterButtonHtml({ media: m, posters: [m.poster, m.background].filter(Boolean) }))
            .join("")}
        </div>`;
      }
      bodyEl.innerHTML = html;
      return;
    }

    const results = outcome?.results || [];
    const failed = outcome?.failed || [];
    const catalogs = outcome?.catalogs ?? 1;
    const severalAddons =
      results.length > 1 && results.some((r) => r.addon !== results[0].addon);

    const first = results[0];
    const top =
      first && searchRank(q, first.media?.name) <= 3 ? first : null;
    const topKey = top ? mediaKey(top.media) : null;

    const groupMap = new Map();
    for (const r of results) {
      if (topKey && mediaKey(r.media) === topKey) continue;
      const k = r.media?.kind || "other";
      if (!groupMap.has(k)) groupMap.set(k, []);
      groupMap.get(k).push(r);
    }
    const orderKey = (k) => (k === "movie" ? 0 : k === "series" ? 1 : k === "anime" ? 2 : 3);
    const groups = [...groupMap.entries()].sort((a, b) => orderKey(a[0]) - orderKey(b[0]));
    const sideBySide = groupMap.has("movie") && groupMap.has("series");

    let html = "";
    if (top) {
      html += topMatchHtml(top, severalAddons ? top.addon : null);
    }

    if (groups.length > 0) {
      html += `<div class="search-columns">`;
      for (const [kind, list] of groups) {
        const wide = !(sideBySide && (kind === "movie" || kind === "series"));
        const gIcon =
          kind === "movie"
            ? icons.film
            : kind === "series"
            ? icons.tv
            : kind === "anime"
            ? icons.blossom
            : icons.grid;
        html += `<section class="${wide ? "search-group wide" : "search-group"}">
          <div class="group-head" title="${esc(groupLabel(kind))}">
            <span class="group-icon">${gIcon}</span>
            <span class="group-name">${esc(groupLabel(kind))}</span>
            <span class="tnum dim">${list.length}</span>
          </div>
          <div class="grid">
            ${list.map((it) => posterButtonHtml(it)).join("")}
          </div>
        </section>`;
      }
      html += `</div>`;
    }

    if (failed.length > 0 || error) {
      html += `<div class="notice glass" role="alert">
        <span class="warn-icon">${icons.alert}</span>
        <span>${error ? "Search unavailable" : `${esc(failed.join(", "))} offline`}</span>
        ${iconBtn({ label: "Try again", icon: icons.refresh, cls: "small", attrs: 'data-retry-search="1"' })}
      </div>`;
    }

    if (!searching && outcome && results.length === 0 && failed.length === 0 && !error) {
      html += `<div class="center-note">
        <div class="glass panel">
          <span class="dim big-icon">${icons.search}</span>
          <p>${catalogs === 0 ? "No installed add-on provides searchable catalogs. Add one in Settings → Add-ons." : "No results"}</p>
        </div>
      </div>`;
    }

    bodyEl.innerHTML = html;
  }

  function runSearch(q, delayMs) {
    generation += 1;
    const myGen = generation;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const exec = async () => {
      if (disposed || myGen !== generation) return;
      if (!q.trim()) {
        outcome = null;
        searching = false;
        error = null;
        renderBody();
        return;
      }
      searching = true;
      syncHeaderControls();
      try {
        const res = await invoke("search_titles", { query: q });
        if (disposed || myGen !== generation) return;
        searching = false;
        error = null;
        outcome = res;
        renderBody();
      } catch (e) {
        if (disposed || myGen !== generation) return;
        searching = false;
        outcome = null;
        error = String(e);
        renderBody();
      }
    };
    if (delayMs > 0) {
      timer = setTimeout(exec, delayMs);
    } else {
      exec();
    }
  }

  function setQuery(nextQ, delayMs) {
    query = nextQ;
    shell.searchDraft = nextQ;
    if (inputEl.value !== nextQ) inputEl.value = nextQ;
    runSearch(nextQ, delayMs);
    if (!nextQ.trim()) renderBody();
    else syncHeaderControls();
  }

  inputEl.addEventListener("input", () => {
    setQuery(inputEl.value, DEBOUNCE_MS);
  });

  inputEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      if (query.trim().length >= 2) {
        invoke("search_history_remember_query", { query })
          .then((h) => {
            shell.history = h;
          })
          .catch(() => {});
      }
      runSearch(query, 0);
    }
  });

  host.addEventListener("pointerdown", (ev) => {
    const pick = ev.target.closest("[data-pick-media]");
    if (pick) {
      try {
        const m = JSON.parse(pick.getAttribute("data-pick-media"));
        invoke("prefetch_title", { media: m }).catch(() => {});
      } catch (_) {}
    }
  });

  host.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-close-search]")) {
      shell.closeSearch();
      return;
    }
    if (ev.target.closest("[data-open-shortcuts]")) {
      shell.setShortcutsOpen(true);
      return;
    }
    if (ev.target.closest("[data-clear-query]")) {
      setQuery("", 0);
      inputEl.focus();
      return;
    }
    if (ev.target.closest("[data-retry-search]")) {
      runSearch(query, 0);
      return;
    }
    if (ev.target.closest("[data-clear-history]")) {
      invoke("search_history_clear")
        .then((h) => {
          shell.history = h;
          renderBody();
        })
        .catch(() => {});
      return;
    }
    const past = ev.target.closest("[data-past-query]");
    if (past) {
      setQuery(past.getAttribute("data-past-query") || "", 0);
      return;
    }
    const pick = ev.target.closest("[data-pick-media]");
    if (pick) {
      try {
        const m = JSON.parse(pick.getAttribute("data-pick-media"));
        invoke("search_history_remember_item", { media: m })
          .then((h) => {
            shell.history = h;
          })
          .catch(() => {});
        shell.openTitle(m);
        shell.closeSearch();
      } catch (_) {}
    }
  });

  renderBody();
  if (query.trim()) {
    runSearch(query, 0);
  }
  requestAnimationFrame(() => inputEl.focus());

  return {
    setQuery(q) {
      setQuery(q, 0);
    },
    destroy() {
      disposed = true;
      if (timer) clearTimeout(timer);
      host.innerHTML = "";
    },
  };
}
