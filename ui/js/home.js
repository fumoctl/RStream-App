// Home screen: Continue watching, New for your shows, dynamic Stremio catalog shelves,
// zero-bundled-addon onboarding prompt, and legal CC-BY Sintel test player card.

import { invoke, esc, mediaBackdrop, posterCardHtml, isFilmKind } from "./api.js";
import { icons, iconBtn } from "./icons.js";

let homeCache = null;
const HOME_TTL_MS = 5 * 60 * 1000;

export function invalidateHomeCache() {
  homeCache = null;
}

function skeletonStripHtml() {
  let cards = "";
  for (let i = 0; i < 6; i += 1) {
    cards += `<div class="card"><div class="card-art tall skeleton-card"></div></div>`;
  }
  return `<div class="strip poster-strip" aria-hidden="true">${cards}</div>`;
}

function sectionHeaderHtml(title, meta = null) {
  return `<div class="section-header">
    <h2 class="display section">${esc(title)}</h2>
    ${meta ? `<p class="micro dim">${esc(meta)}</p>` : ""}
  </div>`;
}

export function mountHome(container, shell) {
  let disposed = false;
  const maxItems = shell.isTv ? 36 : 40;

  let state = {
    loading: !homeCache,
    continueWatching: homeCache ? homeCache.continueWatching : [],
    installedAddons: homeCache ? homeCache.installedAddons : null,
    rows: homeCache ? homeCache.rows.map((r) => ({ ...r })) : [],
    error: null,
  };

  function updateLamp() {
    const cwFirst = state.continueWatching[0]?.media;
    if (cwFirst && mediaBackdrop(cwFirst)) {
      shell.setLamp(mediaBackdrop(cwFirst));
      return;
    }
    for (const r of state.rows) {
      if (r.status === "ready" && r.items && r.items.length > 0) {
        const first = r.items[0]?.media || r.items[0];
        if (mediaBackdrop(first)) {
          shell.setLamp(mediaBackdrop(first));
          return;
        }
      }
    }
  }

  function render() {
    if (disposed) return;

    const trackedIds = new Set(
      state.continueWatching
        .map((x) => x.media)
        .filter((m) => m && !isFilmKind(m.kind))
        .map((m) => m.id)
    );
    const newEpRow = state.rows.find((r) => r.row.id === "new-episodes" && r.status === "ready");
    const newForYou =
      trackedIds.size > 0 && newEpRow
        ? (newEpRow.items || []).filter((it) => trackedIds.has((it.media || it).id))
        : [];

    let html = `<div class="home"><div class="bar-clearance"></div><div class="shelves">`;

    if (state.continueWatching.length > 0) {
      html += `<section class="shelf">
        ${sectionHeaderHtml("Continue watching")}
        <div class="strip poster-strip">
          ${state.continueWatching.map((it, idx) => posterCardHtml(it, `cw-${idx}`)).join("")}
        </div>
      </section>`;
    }

    if (newForYou.length > 0) {
      html += `<section class="shelf">
        ${sectionHeaderHtml("New for your shows", "Tracked series with newly aired episodes")}
        <div class="strip poster-strip">
          ${newForYou.map((it, idx) => posterCardHtml(it, `nfy-${idx}`)).join("")}
        </div>
      </section>`;
    }

    if (state.installedAddons === 0 && !state.loading) {
      html += `<section class="shelf">
        <div class="setting-row glass" style="padding:20px 22px; gap:16px; flex-wrap:wrap;">
          <div class="setting-copy">
            <span class="setting-name">No Stremio add-ons installed yet</span>
            <span class="dim setting-about">RStream ships with zero pre-bundled add-ons. Add any Stremio-compatible catalog, stream, or subtitle manifest URL in Settings → Add-ons, or play saved files from Library → Downloads.</span>
          </div>
          <button type="button" class="pill accent" data-go-addons="1">${icons.plus}<span>Add Stremio add-on</span></button>
        </div>
      </section>`;
    }

    if (state.loading && state.rows.length === 0) {
      html += `<section class="shelf">${skeletonStripHtml()}</section>`;
    }

    if (state.error && state.rows.length === 0) {
      html += `<section class="shelf">
        <div class="row-error"><span class="warn-icon">${icons.alert}</span><span>${esc(state.error)}</span></div>
      </section>`;
    }

    for (const entry of state.rows) {
      const { row, status, items, err } = entry;
      html += `<section class="shelf" data-shelf-key="${esc(row.key)}">
        ${sectionHeaderHtml(row.title, row.subtitle)}
        ${
          status === "loading"
            ? skeletonStripHtml()
            : status === "failed"
            ? `<div class="row-error">
                <span class="warn-icon">${icons.alert}</span>
                <span>${esc(err || "Unavailable")}</span>
                ${iconBtn({ label: "Try again", icon: icons.refresh, cls: "glass small", attrs: `data-retry-row="${esc(row.key)}"` })}
              </div>`
            : !items || items.length === 0
            ? `<p class="meta dim">Empty</p>`
            : `<div class="strip poster-strip">
                ${items
                  .slice(0, maxItems)
                  .map((it, i) => posterCardHtml(it, `${row.key}-${i}`))
                  .join("")}
              </div>`
        }
      </section>`;
    }

    html += `<div class="demo">
      <button type="button" class="demo-row glass" data-play-demo="1" aria-label="Test the player with the Sintel trailer">
        <span class="lamp">${icons.playCircle}</span>
        <span class="demo-copy">
          <span class="body-strong">Test player</span>
          <span class="credit dim">Sintel, CC BY 3.0 Blender Foundation</span>
        </span>
      </button>
    </div>`;

    html += `</div></div>`;
    container.innerHTML = html;
  }

  async function loadSingleRow(rowObj) {
    try {
      const items = await invoke("catalog_row", { row: rowObj });
      if (disposed) return;
      const target = state.rows.find((r) => r.row.key === rowObj.key);
      if (target) {
        target.status = "ready";
        target.items = items || [];
        target.err = null;
      }
    } catch (e) {
      if (disposed) return;
      const target = state.rows.find((r) => r.row.key === rowObj.key);
      if (target) {
        target.status = "failed";
        target.err = String(e);
      }
    }
    if (homeCache) {
      homeCache.rows = state.rows.map((r) => ({ ...r }));
      homeCache.at = Date.now();
    }
    updateLamp();
    render();
  }

  async function fetchHome(force = false) {
    const fresh =
      !force &&
      homeCache &&
      Date.now() - homeCache.at < HOME_TTL_MS &&
      homeCache.rows.every((r) => r.status === "ready");
    try {
      const data = await invoke("home_data");
      if (disposed) return;
      state.continueWatching = data.continue_watching || [];
      state.installedAddons = typeof data.installed_addons === "number" ? data.installed_addons : 0;
      if (typeof data.addon_updates === "number") {
        shell.setAddonUpdates(data.addon_updates);
      }
      if (!fresh) {
        const prevMap = new Map(state.rows.map((r) => [r.row.key, r]));
        const incoming = data.rows || [];
        state.rows = incoming.map((r) => {
          const prev = prevMap.get(r.key);
          return prev && prev.status === "ready"
            ? { row: r, status: "ready", items: prev.items, err: null }
            : { row: r, status: "loading", items: [], err: null };
        });
        homeCache = {
          continueWatching: state.continueWatching,
          installedAddons: state.installedAddons,
          rows: state.rows.map((r) => ({ ...r })),
          at: Date.now(),
        };
        state.loading = false;
        updateLamp();
        render();
        for (const r of state.rows) {
          if (r.status === "loading") {
            loadSingleRow(r.row);
          }
        }
      } else {
        state.loading = false;
        homeCache.continueWatching = state.continueWatching;
        homeCache.installedAddons = state.installedAddons;
        updateLamp();
        render();
      }
    } catch (e) {
      if (disposed) return;
      state.loading = false;
      state.error = String(e);
      render();
    }
  }

  function onClick(ev) {
    const demo = ev.target.closest("[data-play-demo]");
    if (demo) {
      invoke("play_demo").catch(() => {});
      return;
    }
    const goAddons = ev.target.closest("[data-go-addons]");
    if (goAddons) {
      shell.goTab("settings");
      return;
    }
    const retry = ev.target.closest("[data-retry-row]");
    if (retry) {
      const key = retry.getAttribute("data-retry-row");
      const entry = state.rows.find((r) => r.row.key === key);
      if (entry) {
        entry.status = "loading";
        entry.err = null;
        render();
        loadSingleRow(entry.row);
      }
      return;
    }
    const card = ev.target.closest("[data-open-media]");
    if (card) {
      try {
        const m = JSON.parse(card.getAttribute("data-open-media"));
        shell.openTitle(m);
      } catch (_) {}
    }
  }

  function onPointerDown(ev) {
    const card = ev.target.closest("[data-open-media]");
    if (card) {
      try {
        const m = JSON.parse(card.getAttribute("data-open-media"));
        invoke("prefetch_title", { media: m }).catch(() => {});
      } catch (_) {}
    }
  }

  container.addEventListener("click", onClick);
  container.addEventListener("pointerdown", onPointerDown);
  render();
  fetchHome();

  return {
    refreshHistory() {
      fetchHome(false);
    },
    destroy() {
      disposed = true;
      container.removeEventListener("click", onClick);
      container.removeEventListener("pointerdown", onPointerDown);
    },
  };
}
