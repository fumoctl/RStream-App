// Full-window Search overlay: 280ms debounced Stremio catalog search, native add-on catalog
// category filters & add-on selector, native catalog section headings (e.g. "Movies Search – Movie",
// "Anime Series Search – Anime.series"), persisted search history, and snapshot/restore for Back.

import {
  invoke,
  esc,
  ambientUrl,
  fallbackImgHtml,
  mediaMetaLine,
} from "./api.js";
import { icons, iconBtn } from "./icons.js";

const DEBOUNCE_MS = 280;

function posterButtonHtml(item) {
  const m = item.media || item;
  const posters = item.posters || [m.poster, m.background].filter(Boolean);
  const payload = esc(JSON.stringify(m));
  const meta = mediaMetaLine(m, false);
  return `<button type="button" class="poster" data-pick-media="${payload}" aria-label="${esc(m.name)}">
    <div class="frame">
      ${fallbackImgHtml(posters, {
        lazy: true,
        fallbackHtml: `<span class="frame-name">${esc(m.name)}</span>`,
      })}
    </div>
    <span class="poster-title">${esc(m.name)}</span>
    ${meta ? `<span class="poster-meta">${esc(meta)}</span>` : ""}
  </button>`;
}

function categoryIcon(catalogType) {
  const t = String(catalogType || "").toLowerCase();
  if (t === "movie") return icons.film;
  if (t.includes("anime")) return icons.blossom;
  if (t === "series") return icons.tv;
  return icons.grid;
}

export function mountSearch(host, shell, initial = "") {
  const isSnapshot = initial && typeof initial === "object";
  let disposed = false;
  let query = isSnapshot ? String(initial.query || "") : String(initial || shell.searchDraft || "");
  let selectedCategory = isSnapshot ? String(initial.category || "") : "";
  let selectedAddon = isSnapshot ? String(initial.addon || "") : "";
  let searching = false;
  let outcome = isSnapshot ? initial.outcome || null : null;
  let catalogDefs = Array.isArray(initial?.catalogDefs) ? initial.catalogDefs : [];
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
    <div class="search-filters" id="search-filters"></div>
    <p id="search-live-status" class="visually-hidden" aria-live="polite"></p>
    <div class="search-body" id="search-body"></div>
  </div>`;

  const inputEl = host.querySelector("#search-input");
  const fieldBox = host.querySelector("#search-field-box");
  const clearSlot = host.querySelector("#search-clear-slot");
  const filtersEl = host.querySelector("#search-filters");
  const liveStatus = host.querySelector("#search-live-status");
  const bodyEl = host.querySelector("#search-body");

  function computeAvailableFilters() {
    const groups = outcome?.groups || [];
    // Merge declared searchable catalogs with returned result groups so native categories
    // are selectable both before and after typing.
    const merged = [];
    const byKey = new Map();
    for (const d of catalogDefs) {
      const entry = {
        key: d.key,
        addon: d.addon,
        label: d.label,
        catalog_type: d.catalog_type,
        count: 0,
      };
      merged.push(entry);
      byKey.set(d.key, entry);
    }
    for (const g of groups) {
      const count = (g.items || []).length;
      const existing = byKey.get(g.key);
      if (existing) {
        existing.count = count;
      } else {
        const entry = {
          key: g.key,
          addon: g.addon,
          label: g.label,
          catalog_type: g.catalog_type,
          count,
        };
        merged.push(entry);
        byKey.set(g.key, entry);
      }
    }

    const addons = [];
    for (const m of merged) {
      if (m.addon && !addons.includes(m.addon)) addons.push(m.addon);
    }

    // Group categories by native label (within the active add-on filter if chosen).
    const addonScoped = selectedAddon ? merged.filter((m) => m.addon === selectedAddon) : merged;
    const labelMap = new Map();
    for (const m of addonScoped) {
      const prev = labelMap.get(m.label);
      if (prev) {
        prev.count += m.count;
      } else {
        labelMap.set(m.label, {
          label: m.label,
          catalog_type: m.catalog_type,
          count: m.count,
        });
      }
    }
    return {
      addons,
      categories: [...labelMap.values()],
    };
  }

  function renderFilters() {
    if (disposed) return;
    const { addons, categories } = computeAvailableFilters();
    if (selectedAddon && !addons.includes(selectedAddon)) {
      selectedAddon = "";
    }
    if (selectedCategory && !categories.some((c) => c.label === selectedCategory)) {
      selectedCategory = "";
    }
    if (categories.length === 0 && addons.length <= 1) {
      filtersEl.innerHTML = "";
      return;
    }

    const hasResults = Boolean(query.trim() && outcome);
    const totalCount = (outcome?.groups || [])
      .filter((g) => !selectedAddon || g.addon === selectedAddon)
      .reduce((acc, g) => acc + (g.items || []).length, 0);

    const pillsHtml =
      categories.length > 0
        ? `<div class="search-cat-pills" role="tablist" aria-label="Native categories">
            <button type="button" class="${!selectedCategory ? "pill accent small" : "pill glass small"}" role="tab" aria-selected="${!selectedCategory ? "true" : "false"}" data-search-cat="">
              <span>All</span>${hasResults ? `<span class="tnum dim">${totalCount}</span>` : ""}
            </button>
            ${categories
              .map((cat) => {
                const on = selectedCategory === cat.label;
                return `<button type="button" class="${on ? "pill accent small" : "pill glass small"}" role="tab" aria-selected="${on ? "true" : "false"}" data-search-cat="${esc(cat.label)}">
                  <span>${esc(cat.label)}</span>${hasResults ? `<span class="tnum ${on ? "" : "dim"}">${cat.count}</span>` : ""}
                </button>`;
              })
              .join("")}
          </div>`
        : "";

    const addonSelectHtml =
      addons.length > 1
        ? `<select id="search-addon-select" class="select-field search-addon-select" aria-label="Filter by add-on">
            <option value="" ${!selectedAddon ? "selected" : ""}>All add-ons</option>
            ${addons
              .map(
                (a) =>
                  `<option value="${esc(a)}" ${selectedAddon === a ? "selected" : ""}>${esc(a)}</option>`
              )
              .join("")}
          </select>`
        : "";

    filtersEl.innerHTML = `${pillsHtml}${addonSelectHtml}`;

    const addonSel = filtersEl.querySelector("#search-addon-select");
    if (addonSel) {
      addonSel.addEventListener("keydown", (e) => e.stopPropagation());
      addonSel.addEventListener("change", () => {
        selectedAddon = addonSel.value;
        renderBody();
      });
    }
  }

  function filteredGroups() {
    const groups = outcome?.groups || [];
    return groups.filter(
      (g) =>
        (!selectedAddon || g.addon === selectedAddon) &&
        (!selectedCategory || g.label === selectedCategory)
    );
  }

  function syncHeaderControls() {
    fieldBox.classList.toggle("busy", searching);
    clearSlot.innerHTML = query
      ? iconBtn({ label: "Clear", icon: icons.backspace, cls: "small", attrs: 'data-clear-query="1"' })
      : "";
    if (searching) {
      liveStatus.textContent = "Searching";
    } else if (outcome) {
      const n = filteredGroups().reduce((acc, g) => acc + (g.items || []).length, 0);
      liveStatus.textContent = n === 0 ? "" : n === 1 ? "1 title" : `${n} titles`;
    } else {
      liveStatus.textContent = "";
    }
  }

  function renderBody() {
    if (disposed) return;
    renderFilters();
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

    const allGroups = outcome?.groups || [];
    const shownGroups = filteredGroups();
    const failed = outcome?.failed || [];
    const catalogs = outcome?.catalogs ?? 1;
    const multiAddonSameLabel = new Set();
    for (let i = 0; i < allGroups.length; i += 1) {
      for (let j = i + 1; j < allGroups.length; j += 1) {
        if (allGroups[i].label === allGroups[j].label && allGroups[i].addon !== allGroups[j].addon) {
          multiAddonSameLabel.add(allGroups[i].label);
        }
      }
    }

    let html = "";
    if (shownGroups.length > 0) {
      html += `<div class="search-native-groups">`;
      for (const grp of shownGroups) {
        const gIcon = categoryIcon(grp.catalog_type);
        const heading =
          multiAddonSameLabel.has(grp.label) && !selectedAddon
            ? `${grp.label} · ${grp.addon}`
            : grp.label;
        html += `<section class="search-group wide">
          <div class="group-head" title="${esc(heading)}">
            <span class="group-icon">${gIcon}</span>
            <span class="group-name">${esc(heading)}</span>
            <span class="tnum dim">${(grp.items || []).length}</span>
          </div>
          <div class="grid">
            ${(grp.items || []).map((it) => posterButtonHtml(it)).join("")}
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

    if (!searching && outcome && shownGroups.length === 0 && failed.length === 0 && !error) {
      const msg =
        catalogs === 0
          ? "No installed add-on provides searchable catalogs. Add one in Settings → Add-ons."
          : allGroups.length > 0
          ? "No results in this category."
          : "No results";
      html += `<div class="center-note">
        <div class="glass panel">
          <span class="dim big-icon">${icons.search}</span>
          <p>${esc(msg)}</p>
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
    const catBtn = ev.target.closest("[data-search-cat]");
    if (catBtn) {
      selectedCategory = catBtn.getAttribute("data-search-cat") || "";
      renderBody();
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
        if (query.trim().length >= 2) {
          invoke("search_history_remember_query", { query })
            .then((h) => {
              shell.history = h;
            })
            .catch(() => {});
        }
        invoke("search_history_remember_item", { media: m })
          .then((h) => {
            shell.history = h;
          })
          .catch(() => {});
        shell.openTitle(m);
      } catch (_) {}
    }
  });

  invoke("search_catalogs")
    .then((defs) => {
      if (disposed || !Array.isArray(defs)) return;
      catalogDefs = defs;
      renderFilters();
    })
    .catch(() => {});

  renderBody();
  if (isSnapshot && outcome && query.trim()) {
    const savedScroll = Number(initial.scrollTop) || 0;
    if (savedScroll > 0) {
      requestAnimationFrame(() => {
        if (!disposed) bodyEl.scrollTop = savedScroll;
      });
    }
  } else if (query.trim()) {
    runSearch(query, 0);
  } else {
    requestAnimationFrame(() => {
      if (!disposed) inputEl.focus();
    });
  }

  return {
    setQuery(q) {
      setQuery(q, 0);
    },
    getSnapshot() {
      return {
        query,
        category: selectedCategory,
        addon: selectedAddon,
        outcome,
        catalogDefs,
        scrollTop: bodyEl ? bodyEl.scrollTop : 0,
      };
    },
    destroy() {
      disposed = true;
      if (timer) clearTimeout(timer);
      host.innerHTML = "";
    },
  };
}
