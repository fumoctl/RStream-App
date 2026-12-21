// Library screen: 7 filter tabs (All, Movies, Series, In progress, Watched, Saved, Downloads),
// live active download progress polling + Pause/Resume/Retry/Cancel, offline & cloud playback,
// Saved poster grid, "This week" wide cards, monthly viewing history grids, and two-step Forget.

import {
  invoke,
  esc,
  mediaKey,
  mediaBackdrop,
  fallbackImgHtml,
  posterCardHtml,
  formatBytes,
  isFilmKind,
} from "./api.js";
import { icons, iconBtn } from "./icons.js";

const FILTERS = [
  { id: "all", label: "All" },
  { id: "movies", label: "Movies" },
  { id: "series", label: "Series" },
  { id: "in_progress", label: "In progress" },
  { id: "watched", label: "Watched" },
  { id: "saved", label: "Saved" },
  { id: "downloads", label: "Downloads" },
];

let libSnapshot = null;
let savedLibFilter = "all";
let savedLibQuery = "";

function matchesFilter(filterId, item) {
  const m = item.media || item.seen?.media || item;
  const inProg = Boolean(item.in_progress);
  switch (filterId) {
    case "all":
      return true;
    case "movies":
      return isFilmKind(m.kind);
    case "series":
      return !isFilmKind(m.kind);
    case "in_progress":
      return inProg;
    case "watched":
      return Boolean(m.watched);
    case "saved":
      return Boolean(m.saved);
    default:
      return false;
  }
}

function downloadStatusText(job) {
  const st = job.state;
  const target = job.target || "Local";
  const dl = job.downloaded || 0;
  const tot = job.total || null;
  const pct = tot && tot > 0 ? Math.min(100, Math.max(0, (dl / tot) * 100)) : null;

  if (st === "Queued") return `Queued · ${target}`;
  if (st === "Running") {
    if (pct !== null && tot) {
      return `${pct.toFixed(0)}% · ${formatBytes(dl)} / ${formatBytes(tot)} · ${target}`;
    }
    return `Saving… ${formatBytes(dl)} · ${target}`;
  }
  if (st === "Paused") {
    if (pct !== null && tot) {
      return `Paused · ${pct.toFixed(0)}% · ${formatBytes(dl)} / ${formatBytes(tot)} · ${target}`;
    }
    if (dl > 0) return `Paused · ${formatBytes(dl)} · ${target}`;
    return `Paused · ${target}`;
  }
  if (st && typeof st === "object" && "Failed" in st) {
    return `Failed (${target}): ${st.Failed}`;
  }
  return target;
}

function jobStateKey(st) {
  if (typeof st === "string") return st;
  if (st && typeof st === "object" && "Failed" in st) return `Failed:${st.Failed}`;
  return "";
}

function activeStructureSignature(list) {
  return (list || []).map((j) => `${j.key}|${j.title || ""}|${jobStateKey(j.state)}`).join("\n");
}

export function mountLibrary(container, shell) {
  let disposed = false;
  let filter = savedLibFilter;
  let query = savedLibQuery;
  let pageLimit = 100;
  let goneKeys = new Set();
  let armedForgetKey = null;
  let pollTimer = null;
  let pollBusy = false;

  let data = libSnapshot || {
    loaded: false,
    now: Math.floor(Date.now() / 1000),
    library: [],
    history: [],
    active_downloads: [],
    completed_downloads: [],
    total_completed: 0,
    downloads_epoch: null,
    error: null,
  };

  shell.setLamp("");

  function forgetWidgetHtml(m) {
    const key = mediaKey(m);
    const armed = armedForgetKey === key;
    const payload = esc(JSON.stringify(m));
    if (armed) {
      return `<div class="forget armed">
        <button type="button" class="pill forget-confirm" data-forget-confirm="${payload}" aria-label="Remove ${esc(m.name)} and its history">
          ${icons.trash}<span>Remove</span>
        </button>
        ${iconBtn({ label: "Keep", icon: icons.close, cls: "glass small", attrs: 'data-forget-cancel="1"' })}
      </div>`;
    }
    return `<div class="forget">
      ${iconBtn({ label: "Remove from Library", icon: icons.trash, cls: "glass small forget-btn", attrs: `data-forget-arm="${esc(key)}"` })}
    </div>`;
  }

  function weekCardHtml(entry) {
    const seen = entry.seen;
    const m = seen.media;
    const bgSources = [mediaBackdrop(m), m.poster, ...(entry.posters || [])].filter(Boolean);
    const fraction = typeof entry.fraction === "number" ? entry.fraction : 0;
    const done = Boolean(m.watched);
    let ctx = entry.context || "";
    if (seen.episode && ctx.startsWith(seen.episode)) {
      ctx = ctx.slice(seen.episode.length).replace(/^,\s*/, "");
    }
    const stateLabel = done ? "Watched" : entry.in_progress ? ctx || "In progress" : "Started";
    const payload = esc(JSON.stringify(m));

    return `<div class="week-card">
      <button type="button" class="week-open" data-open-media="${payload}" aria-label="Open ${esc(m.name)}">
        ${fallbackImgHtml(bgSources, { lazy: true })}
        <div class="week-copy">
          <span class="week-when">${esc(entry.when || "")}</span>
          <span class="display week-title">${esc(m.name)}</span>
          <span class="week-state">
            ${seen.episode ? `<span class="tag q tnum">${esc(seen.episode)}</span>` : ""}
            ${done ? `<span class="week-check">${icons.check}</span>` : ""}
            <span>${esc(stateLabel)}</span>
          </span>
        </div>
        ${fraction > 0 && !done ? `<div class="card-progress"><div style="width:${(fraction * 100).toFixed(1)}%"></div></div>` : ""}
      </button>
      ${forgetWidgetHtml(m)}
      ${!done ? iconBtn({ label: `Resume ${m.name}`, icon: icons.play, cls: "glass week-play", attrs: `data-resume-media="${payload}"` }) : ""}
    </div>`;
  }

  function syncTabs(tabsEl) {
    tabsEl.querySelectorAll("[data-lib-filter]").forEach((btn) => {
      const on = btn.getAttribute("data-lib-filter") === filter;
      btn.className = on ? "pill accent small" : "pill glass small";
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
  }

  function updateActiveProgressInPlace() {
    const body = container.querySelector("#lib-content");
    if (!body) return;
    const byKey = new Map(
      (data.active_downloads || []).map((j) => [j.key, downloadStatusText(j)])
    );
    body.querySelectorAll("[data-dl-status]").forEach((el) => {
      const nextText = byKey.get(el.getAttribute("data-dl-status"));
      if (typeof nextText === "string" && el.textContent !== nextText) {
        el.textContent = nextText;
      }
    });
  }

  function renderBody({ resetScroll = false } = {}) {
    if (disposed) return;
    const libRoot = container.querySelector(".library");
    const body = container.querySelector("#lib-content");
    const tabsEl = container.querySelector("#lib-tabs");
    const clearBtnSlot = container.querySelector("#lib-clear-slot");
    if (!body || !tabsEl) return;

    if (libRoot) {
      if (data.loaded) delete libRoot.dataset.loading;
      else libRoot.dataset.loading = "1";
    }

    const pageEl = container.closest(".page");
    const prevScroll = pageEl ? pageEl.scrollTop : 0;

    syncTabs(tabsEl);

    if (clearBtnSlot) {
      clearBtnSlot.innerHTML = query.trim()
        ? `<button type="button" class="bare sub-search-clear" aria-label="Clear filter" data-lib-clear="1">${icons.close}</button>`
        : "";
    }

    const q = query.trim().toLowerCase();
    const textMatch = (name) => !q || String(name || "").toLowerCase().includes(q);

    const activeList = (data.active_downloads || []).filter((d) => textMatch(d.title));
    const completedList = (data.completed_downloads || []).filter(
      (d) => textMatch(d.title) || textMatch(d.subtitle)
    );
    const totalDl = completedList.length;

    const showDownloads =
      filter === "downloads" ||
      (filter === "all" && (completedList.length > 0 || activeList.length > 0));
    const showSaved = ["all", "saved", "movies", "series"].includes(filter);
    const showHistory = filter !== "downloads" && filter !== "saved";

    let html = "";

    if (showDownloads) {
      html += `<section class="lib-section">
        <div class="group-head">
          <span class="group-icon">${icons.download}</span>
          <span class="group-name">Downloads</span>
          <span class="tnum dim">${totalDl}</span>
          ${
            activeList.length > 1
              ? `<span class="topbar-spacer"></span>
                 <button type="button" class="pill glass small" data-dl-ctrl="cancel_all">${icons.close}<span>Cancel all</span></button>`
              : ""
          }
        </div>
        ${
          completedList.length === 0 && activeList.length === 0
            ? `<p class="dim">No saved files yet. Open any title or Sources list and tap Save.</p>`
            : ""
        }
        <div class="addon-list">
          ${activeList
            .map((job) => {
              const st = job.state;
              const isRunningOrQueued = st === "Running" || st === "Queued";
              const isPaused = st === "Paused";
              const isFailed = st && typeof st === "object" && "Failed" in st;
              return `<div class="addon-row glass" data-dl-active-row="${esc(job.key)}">
                <span class="addon-name">${esc(job.title)}</span>
                <span class="dim tnum addon-offers" data-dl-status="${esc(job.key)}">${esc(downloadStatusText(job))}</span>
                <span class="topbar-spacer"></span>
                ${
                  isRunningOrQueued
                    ? `<button type="button" class="pill glass small" data-dl-ctrl="pause" data-dl-key="${esc(job.key)}">${icons.pause}<span>Pause</span></button>`
                    : isPaused
                    ? `<button type="button" class="pill accent small" data-dl-ctrl="resume" data-dl-key="${esc(job.key)}">${icons.play}<span>Resume</span></button>`
                    : isFailed
                    ? `<button type="button" class="pill glass small" data-dl-ctrl="resume" data-dl-key="${esc(job.key)}">${icons.refresh}<span>Retry</span></button>`
                    : ""
                }
                <button type="button" class="pill glass small" data-dl-ctrl="cancel" data-dl-key="${esc(job.key)}">${icons.close}<span>Cancel</span></button>
              </div>`;
            })
            .join("")}
          ${completedList
            .slice(0, pageLimit)
            .map((entry) => {
              const destLabel = entry.remote ? `Rclone (${entry.remote})` : "Local";
              return `<div class="addon-row glass">
                <span class="addon-name">${esc(entry.title)}</span>
                <span class="dim tnum addon-offers">${esc(entry.subtitle || "")} · ${formatBytes(entry.bytes)} · ${esc(destLabel)}</span>
                <span class="topbar-spacer"></span>
                <button type="button" class="pill accent small" data-play-offline="${esc(entry.id)}">${icons.play}<span>Play</span></button>
                <button type="button" class="pill glass small" aria-label="Delete download" data-dl-ctrl="remove_entry" data-dl-key="${esc(entry.id)}">${icons.trash}</button>
              </div>`;
            })
            .join("")}
          ${
            totalDl > pageLimit
              ? `<button type="button" class="pill glass small" style="align-self:center;margin-top:8px;" data-lib-more="1">
                  <span>Show more (${Math.min(pageLimit, totalDl)} of ${totalDl})</span>
                 </button>`
              : ""
          }
        </div>
      </section>`;
    }

    const savedItems = (data.library || []).filter(
      (it) =>
        it.media?.saved &&
        !goneKeys.has(mediaKey(it.media)) &&
        matchesFilter(filter, it) &&
        textMatch(it.media.name)
    );

    if (showSaved) {
      if (savedItems.length > 0) {
        html += `<section class="lib-section">
          <div class="group-head">
            <span class="group-icon">${icons.bookmark}</span>
            <span class="group-name">Saved</span>
            <span class="tnum dim">${savedItems.length}</span>
          </div>
          <div class="lib-grid">
            ${savedItems
              .map(
                (it, idx) =>
                  `<div class="lib-item">${posterCardHtml(it, `saved-${idx}`)}</div>`
              )
              .join("")}
          </div>
        </section>`;
      } else if (filter === "saved") {
        html += `<p class="dim">No saved titles match.</p>`;
      }
    }

    if (showHistory) {
      if (!data.loaded) {
        html += `<div class="week-strip">
          <div class="week-card skeleton-card"></div>
          <div class="week-card skeleton-card"></div>
          <div class="week-card skeleton-card"></div>
        </div>`;
      } else if (data.error) {
        html += `<div class="notice glass"><span class="warn-icon">${icons.alert}</span><span>${esc(data.error)}</span></div>`;
      } else {
        const rawHist = data.history || [];
        if (rawHist.length === 0 && savedItems.length === 0 && !showDownloads) {
          html += `<div class="center-note"><div class="glass panel"><span class="big-icon dim">${icons.stack}</span><p>Nothing watched yet</p></div></div>`;
        } else if (rawHist.length > 0) {
          const filtered = rawHist.filter(
            (h) =>
              !goneKeys.has(mediaKey(h.seen?.media)) &&
              matchesFilter(filter, h) &&
              textMatch(h.seen?.media?.name)
          );
          if (filtered.length === 0 && (!showSaved || savedItems.length === 0)) {
            html += `<p class="dim">No titles match this filter.</p>`;
          }
          const now = data.now || Math.floor(Date.now() / 1000);
          const week = filtered.filter((h) => now - (h.seen?.at || 0) < 7 * 86400);
          const older = filtered.filter((h) => now - (h.seen?.at || 0) >= 7 * 86400);

          if (week.length > 0) {
            html += `<section class="lib-section">
              <div class="group-head">
                <span class="group-icon">${icons.clock}</span>
                <span class="group-name">This week</span>
                <span class="tnum dim">${week.length}</span>
              </div>
              <div class="week-strip">
                ${week.map((w) => weekCardHtml(w)).join("")}
              </div>
            </section>`;
          }

          const months = [];
          for (const h of older) {
            const lbl = h.month_label || "Earlier";
            const last = months[months.length - 1];
            if (last && last.label === lbl) {
              last.items.push(h);
            } else {
              months.push({ label: lbl, items: [h] });
            }
          }

          for (const grp of months) {
            html += `<section class="lib-section">
              <div class="group-head">
                <span class="group-icon">${icons.calendar}</span>
                <span class="group-name">${esc(grp.label)}</span>
                <span class="tnum dim">${grp.items.length}</span>
              </div>
              <div class="lib-grid">
                ${grp.items
                  .map(
                    (it, idx) =>
                      `<div class="lib-item">${posterCardHtml(
                        {
                          media: it.seen.media,
                          posters: it.posters,
                          fraction: it.fraction,
                        },
                        `hist-${grp.label}-${idx}`
                      )}${forgetWidgetHtml(it.seen.media)}</div>`
                  )
                  .join("")}
              </div>
            </section>`;
          }
        }
      }
    }

    body.innerHTML = html;
    if (pageEl) {
      if (resetScroll) {
        pageEl.scrollTop = 0;
      } else if (prevScroll > 0) {
        pageEl.scrollTop = prevScroll;
      }
    }
  }

  async function refreshAll() {
    try {
      const res = await invoke("library_view");
      if (disposed) return;
      data = {
        loaded: true,
        now: res.now,
        library: res.library || [],
        history: res.history || [],
        active_downloads: res.active_downloads || [],
        completed_downloads: res.completed_downloads || [],
        total_completed: res.total_completed || 0,
        downloads_epoch: typeof res.downloads_epoch === "number" ? res.downloads_epoch : null,
        error: null,
      };
      libSnapshot = data;
      renderBody();
    } catch (e) {
      if (disposed) return;
      data.loaded = true;
      data.error = String(e);
      renderBody();
    }
  }

  container.innerHTML = `<div class="library"${data.loaded ? "" : ' data-loading="1"'}>
    <h1 class="display title">Library</h1>
    <div class="lib-toolbar">
      <div class="lib-filters" id="lib-tabs" role="tablist" aria-label="Filter library">${FILTERS.map(
        (opt) =>
          `<button type="button" class="${filter === opt.id ? "pill accent small" : "pill glass small"}" role="tab" aria-selected="${filter === opt.id ? "true" : "false"}" data-lib-filter="${opt.id}">${esc(opt.label)}</button>`
      ).join("")}</div>
      <div class="lib-search">
        <span class="sub-search-icon" aria-hidden="true">${icons.search}</span>
        <input id="lib-search-input" type="search" placeholder="Filter library…" aria-label="Filter library" value="${esc(query)}" />
        <span id="lib-clear-slot"></span>
      </div>
    </div>
    <div id="lib-content"></div>
  </div>`;

  const searchInput = container.querySelector("#lib-search-input");
  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    savedLibQuery = query;
    renderBody();
  });
  searchInput.addEventListener("keydown", (e) => e.stopPropagation());

  function onClick(ev) {
    const tabBtn = ev.target.closest("[data-lib-filter]");
    if (tabBtn) {
      const nextFilter = tabBtn.getAttribute("data-lib-filter");
      if (nextFilter === filter) return;
      filter = nextFilter;
      savedLibFilter = filter;
      renderBody({ resetScroll: true });
      return;
    }
    if (ev.target.closest("[data-lib-clear]")) {
      query = "";
      savedLibQuery = "";
      searchInput.value = "";
      renderBody();
      return;
    }
    if (ev.target.closest("[data-lib-more]")) {
      pageLimit += 100;
      renderBody();
      return;
    }
    const dlCtrl = ev.target.closest("[data-dl-ctrl]");
    if (dlCtrl) {
      const action = dlCtrl.getAttribute("data-dl-ctrl");
      const key = dlCtrl.getAttribute("data-dl-key") || null;
      invoke("download_control", { action, key })
        .then((res) => {
          if (disposed) return;
          data.active_downloads = res.active || [];
          data.completed_downloads = res.completed || [];
          data.total_completed = res.total || 0;
          if (typeof res.epoch === "number") data.downloads_epoch = res.epoch;
          renderBody();
        })
        .catch(() => {});
      return;
    }
    const playOff = ev.target.closest("[data-play-offline]");
    if (playOff) {
      const entryId = playOff.getAttribute("data-play-offline");
      invoke("play_offline_entry", { entryId }).catch(() => {});
      return;
    }
    const armBtn = ev.target.closest("[data-forget-arm]");
    if (armBtn) {
      ev.stopPropagation();
      armedForgetKey = armBtn.getAttribute("data-forget-arm");
      renderBody();
      return;
    }
    if (ev.target.closest("[data-forget-cancel]")) {
      ev.stopPropagation();
      armedForgetKey = null;
      renderBody();
      return;
    }
    const confirmBtn = ev.target.closest("[data-forget-confirm]");
    if (confirmBtn) {
      ev.stopPropagation();
      try {
        const m = JSON.parse(confirmBtn.getAttribute("data-forget-confirm"));
        const k = mediaKey(m);
        invoke("forget_title", { media: m })
          .then(() => {
            goneKeys.add(k);
            armedForgetKey = null;
            renderBody();
          })
          .catch(() => {});
      } catch (_) {}
      return;
    }
    const resumeBtn = ev.target.closest("[data-resume-media]");
    if (resumeBtn) {
      ev.stopPropagation();
      try {
        const m = JSON.parse(resumeBtn.getAttribute("data-resume-media"));
        invoke("resume_media", { media: m })
          .then((res) => {
            if (res?.action === "open_title") shell.openTitle(m);
          })
          .catch(() => {});
      } catch (_) {}
      return;
    }
    const openBtn = ev.target.closest("[data-open-media]");
    if (openBtn) {
      try {
        const m = JSON.parse(openBtn.getAttribute("data-open-media"));
        shell.openTitle(m);
      } catch (_) {}
    }
  }

  function onPointerDown(ev) {
    const openBtn = ev.target.closest("[data-open-media]");
    if (openBtn) {
      try {
        const m = JSON.parse(openBtn.getAttribute("data-open-media"));
        invoke("prefetch_title", { media: m }).catch(() => {});
      } catch (_) {}
    }
  }

  container.addEventListener("click", onClick);
  container.addEventListener("pointerdown", onPointerDown);

  renderBody();
  refreshAll();

  pollTimer = setInterval(async () => {
    if (disposed || pollBusy) return;
    pollBusy = true;
    try {
      const res = await invoke("downloads_poll", {
        knownEpoch: data.downloads_epoch ?? null,
      });
      if (disposed) return;
      const nextActive = res.active || [];
      const nextEpoch =
        typeof res.epoch === "number" ? res.epoch : data.downloads_epoch;
      const completedChanged =
        !res.unchanged_completed &&
        (nextEpoch !== data.downloads_epoch ||
          (res.total || 0) !== data.total_completed);
      const prevActiveJson = JSON.stringify(data.active_downloads);
      const nextActiveJson = JSON.stringify(nextActive);
      if (!completedChanged && prevActiveJson === nextActiveJson) {
        return;
      }
      const sameStructure =
        !completedChanged &&
        activeStructureSignature(data.active_downloads) ===
          activeStructureSignature(nextActive);
      data.active_downloads = nextActive;
      if (!res.unchanged_completed) {
        data.completed_downloads = res.completed || [];
        data.total_completed = res.total || 0;
        data.downloads_epoch = nextEpoch;
      }
      if (sameStructure) {
        updateActiveProgressInPlace();
      } else {
        renderBody();
      }
    } catch (_) {
    } finally {
      pollBusy = false;
    }
  }, 1000);

  return {
    refreshHistory() {
      refreshAll();
    },
    destroy() {
      disposed = true;
      if (pollTimer) clearInterval(pollTimer);
      container.removeEventListener("click", onClick);
      container.removeEventListener("pointerdown", onPointerDown);
    },
  };
}
