// Full Title Page:
// - Two-slot crossfading textless hero frames (9s cycle) + smooth parallax + ambient room glow
// - Studio white idents, IMDb / Rotten Tomatoes / Metacritic review scores, TMDB daily chart rank
// - Play/Resume, Save, Like/Dislike, Already Watched, Trailer & Videos (in-app YouTube Theatre)
// - Season cards/chips, 24-episode range pagination, cascaded episode watched toggles
// - Manual Source Chooser bottom sheet (`list_sources` -> `play_source` / Save)
// - Unified Download Modal (Movie / Episode / Season / Full Show to Local or `rclone` / `crypt` remote
//   with live `StreamMatcherLock` + `bingeGroup` preview).

import {
  invoke,
  esc,
  fallbackImgHtml,
  mediaBackdrop,
  typeLabel,
  episodeLabel,
  formatDateLabel,
  isFilmKind,
} from "./api.js";
import { icons, iconBtn, ratingLogos } from "./icons.js";

const EPISODE_PAGE = 24;

function clipLabel(clip) {
  let k = clip.kind === "Behind the Scenes" ? "Behind the scenes" : clip.kind || "Video";
  if (clip.official && (clip.kind === "Trailer" || clip.kind === "Teaser")) {
    return `Official ${k.toLowerCase()}`;
  }
  return k;
}

function upNextEpisodeId(episodes, media, seenSet) {
  if (
    media.last_video_id &&
    !seenSet.has(media.last_video_id) &&
    media.position_ms > 0 &&
    !media.watched
  ) {
    return media.last_video_id;
  }
  let startIdx = 0;
  for (let i = episodes.length - 1; i >= 0; i -= 1) {
    if (episodes[i].season !== 0 && seenSet.has(episodes[i].id)) {
      startIdx = i + 1;
      break;
    }
  }
  for (let i = startIdx; i < episodes.length; i += 1) {
    if (episodes[i].season !== 0 && !seenSet.has(episodes[i].id)) {
      return episodes[i].id;
    }
  }
  return null;
}

function filterSourceList(list, query, addonFilter) {
  const words = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return (list || []).filter((src) => {
    if (addonFilter && src.addon !== addonFilter) return false;
    if (words.length === 0) return true;
    const hay = [
      src.label_line,
      src.name,
      src.description,
      src.filename,
      src.addon,
      src.quality,
      src.hdr,
      src.indexer,
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function sourceDetailLines(src) {
  const primary = String(src.label_line || "").trim();
  const primaryLow = primary.toLowerCase();
  const addonLow = String(src.addon || "").trim().toLowerCase();
  const qualLow = String(src.quality || "").trim().toLowerCase();
  const hdrLow = String(src.hdr || "").trim().toLowerCase();

  const extra = [];
  const seen = new Set([primaryLow]);

  for (const raw of String(src.name || "").split(/\r?\n/)) {
    const ln = raw.trim();
    const low = ln.toLowerCase();
    if (!ln || seen.has(low) || low === addonLow || low === qualLow || low === hdrLow) continue;
    seen.add(low);
    extra.push(ln);
  }
  for (const raw of String(src.description || "").split(/\r?\n/)) {
    const ln = raw.trim();
    const low = ln.toLowerCase();
    if (!ln || seen.has(low)) continue;
    seen.add(low);
    extra.push(ln);
  }
  const fn = String(src.filename || "").trim();
  if (fn && !seen.has(fn.toLowerCase()) && !extra.some((l) => l.includes(fn))) {
    extra.push(fn);
  }

  const sizeShownInExtra =
    src.size && extra.some((l) => l.includes("💾") || l.toLowerCase().includes(src.size.toLowerCase()));
  const metaLine = src.size && !sizeShownInExtra ? `${src.addon}, ${src.size}` : src.addon;
  return { primary, extra, metaLine };
}

export function mountTitle(container, mediaInput, shell) {
  let disposed = false;
  let media = { ...mediaInput };
  const isFilm = isFilmKind(media.kind);

  let metaStatus = "loading"; // loading | ready | failed
  let meta = null;
  let metaError = null;
  let artwork = null;
  let scores = { tomatometer: null, metascore: null };
  let rank = null;
  let seriesStatus = null;

  let liked = Number(media.liked) || 0;
  let saved = Boolean(media.saved);
  let watched = Boolean(media.watched);
  let touchedUserFlags = false;
  let seenSet = new Set();
  let seenReady = false;

  let activeSeason = null;
  let activeRangeBySeason = new Map();
  let seasonStills = new Map(); // season -> { epNum: url }
  let busyVideoId = null;
  let saveNote = null;

  // Crossfade hero state
  let failedFrames = new Set();
  let logoFailed = false;
  let allowFallback = false;
  let frameTick = 0;
  let heroTopUrl = "";
  let heroUnderUrl = "";
  let heroTopReady = false;
  let heroTimer = null;
  let fallbackTimer = null;

  // Sheets / Modals
  let chooser = null; // { videoId, label }
  let chooserSources = { status: "loading", sources: [], failed: [] };
  let chooserQuery = "";
  let chooserAddon = "";

  let dlPrompt = null; // { scope: "movie"|"episode"|"season"|"show", episode?, seasonName?, episodes?, preselectedIndex?, preloadedSources? }
  let dlQuery = "";
  let dlAddon = "";
  let dlState = {
    status: "loading",
    sources: [],
    selectedIdx: 0,
    target: shell.settings?.default_save_target || "",
    remotes: [],
    missingCount: 0,
    error: null,
  };

  function getFrames() {
    const prod = artwork || {};
    if (prod.backdrop) {
      const list = [prod.backdrop, ...(prod.stills || [])];
      const uniq = [];
      for (const u of list) {
        if (u && !failedFrames.has(u) && !uniq.includes(u)) uniq.push(u);
      }
      return uniq;
    }
    if (allowFallback && media.background && !failedFrames.has(media.background)) {
      return [media.background];
    }
    return [];
  }

  function syncHeroSlot() {
    if (disposed) return;
    const stackEl = container.querySelector("#title-hero-stack");
    if (!stackEl) return;
    const frames = getFrames();
    const desired = frames.length > 0 ? frames[frameTick % frames.length] : "";
    const preloadNext = frames.length > 1 ? frames[(frameTick + 1) % frames.length] : "";

    if (desired && desired !== heroTopUrl) {
      if (heroTopUrl && heroTopReady) {
        heroUnderUrl = heroTopUrl;
      }
      heroTopReady = false;
      heroTopUrl = desired;
    }

    const isInitial = !heroUnderUrl;
    stackEl.innerHTML = `
      ${heroUnderUrl ? `<img class="title-art under" src="${esc(heroUnderUrl)}" alt="" decoding="async" />` : ""}
      ${
        heroTopUrl
          ? `<img id="title-hero-top" class="title-art top${isInitial ? " initial" : ""}${heroTopReady ? " ready" : ""}" src="${esc(heroTopUrl)}" alt="" decoding="async" />`
          : ""
      }
      ${
        preloadNext && preloadNext !== heroTopUrl && preloadNext !== heroUnderUrl
          ? `<img class="title-art preload" src="${esc(preloadNext)}" alt="" aria-hidden="true" />`
          : ""
      }
    `;

    const topImg = stackEl.querySelector("#title-hero-top");
    if (topImg && !heroTopReady) {
      const targetSrc = heroTopUrl;
      topImg.addEventListener(
        "load",
        () => {
          if (disposed || heroTopUrl !== targetSrc) return;
          heroTopReady = true;
          topImg.classList.add("ready");
          if (heroUnderUrl) {
            setTimeout(() => {
              if (!disposed && heroTopUrl === targetSrc) {
                heroUnderUrl = "";
                const underEl = stackEl.querySelector(".title-art.under");
                if (underEl) underEl.remove();
              }
            }, 1050);
          }
        },
        { once: true }
      );
      topImg.addEventListener(
        "error",
        () => {
          if (disposed) return;
          failedFrames.add(targetSrc);
          syncHeroSlot();
        },
        { once: true }
      );
    }
  }

  function updateLamp() {
    const src = artwork?.backdrop || mediaBackdrop(media);
    if (src) shell.setLamp(src);
  }

  function buildTheatreAbout() {
    const prod = artwork || {};
    const facts = [
      media.year,
      meta?.runtime,
      prod.certificate,
      (media.genres || []).slice(0, 2).join(", "),
    ].filter((x) => x && String(x).trim());

    let director = null;
    if (Array.isArray(prod.crew)) {
      const found = prod.crew.find(
        ([role]) => role.startsWith("Directed") || role.startsWith("Created")
      );
      if (found) {
        director = [found[0], (found[1] || []).map((p) => p.name)];
      }
    }
    if (!director && meta?.directors?.length) {
      director = ["Directed by", meta.directors.slice(0, 2)];
    }

    const cast =
      prod.cast?.length > 0
        ? prod.cast.slice(0, 4).map((p) => p.name)
        : (meta?.cast || []).slice(0, 4);

    return {
      title: media.name,
      backdrop: prod.backdrop || mediaBackdrop(media),
      logo: prod.logo || meta?.logo || null,
      facts,
      rating: meta?.rating || null,
      tagline: prod.tagline || null,
      director,
      cast,
    };
  }

  function openTrailers(startYoutubeId = null) {
    const prod = artwork || {};
    const videos = [...(prod.videos || [])];
    const trailers = [...(meta?.trailers || [])];
    for (const k of prod.trailers || []) {
      if (!trailers.some((t) => t.youtube === k)) {
        trailers.push({ youtube: k, url: null });
      }
    }
    shell.openTheatre(buildTheatreAbout(), videos, trailers, startYoutubeId);
  }

  async function startAutoPlay(videoId, label = null) {
    if (busyVideoId) return;
    busyVideoId = videoId;
    renderContent();
    const episodes = meta?.episodes || [];
    try {
      const res = await invoke("play_auto", {
        media,
        videoId,
        label,
        episodes,
      });
      busyVideoId = null;
      if (disposed) return;
      renderContent();
      if (res && res.started === false) {
        openChooser(videoId, label);
      }
    } catch (_) {
      busyVideoId = null;
      if (!disposed) {
        renderContent();
        openChooser(videoId, label);
      }
    }
  }

  function openChooser(videoId, label = null) {
    chooser = { videoId, label };
    chooserQuery = "";
    chooserSources = { status: "loading", sources: [], failed: [] };
    renderModals();
    invoke("list_sources", { media, videoId, episodes: meta?.episodes || [] })
      .then((res) => {
        if (disposed || !chooser || chooser.videoId !== videoId) return;
        const loaded = res.sources || [];
        if (chooserAddon && !loaded.some((s) => s.addon === chooserAddon)) {
          chooserAddon = "";
        }
        chooserSources = {
          status: "ready",
          sources: loaded,
          failed: res.failed || [],
        };
        renderModals();
      })
      .catch((e) => {
        if (disposed || !chooser || chooser.videoId !== videoId) return;
        chooserSources = { status: "failed", sources: [], failed: [], error: String(e) };
        renderModals();
      });
  }

  async function openDownloadModal(prompt) {
    dlPrompt = prompt;
    dlQuery = "";
    dlAddon = "";
    const isBatch = prompt.scope === "season" || prompt.scope === "show";
    const batchEps = prompt.episodes || [];
    const defaultTarget = shell.settings?.default_save_target || "";

    dlState = {
      status: prompt.preloadedSources ? "ready" : "loading",
      sources: (prompt.preloadedSources || []).filter((s) => s.playable && !s.saved_kind),
      selectedIdx: 0,
      target: defaultTarget,
      remotes: [],
      missingCount: batchEps.length,
      error: null,
    };

    if (prompt.preselectedIndex != null && dlState.sources.length > 0) {
      const pos = dlState.sources.findIndex((s) => s.index === prompt.preselectedIndex);
      if (pos >= 0) dlState.selectedIdx = pos;
    }

    renderModals();

    invoke("rclone_remotes_list")
      .then((rems) => {
        if (disposed || !dlPrompt) return;
        dlState.remotes = rems || [];
        renderModals();
      })
      .catch(() => {});

    if (isBatch) {
      invoke("download_missing_count", {
        media,
        episodes: batchEps,
        target: dlState.target || null,
      })
        .then((cnt) => {
          if (disposed || !dlPrompt) return;
          dlState.missingCount = typeof cnt === "number" ? cnt : batchEps.length;
          renderModals();
        })
        .catch(() => {});
    }

    if (!prompt.preloadedSources) {
      const refVid =
        prompt.scope === "movie"
          ? media.id
          : prompt.scope === "episode"
          ? prompt.episode.id
          : (batchEps[0]?.id || media.id);
      try {
        const res = await invoke("list_sources", {
          media,
          videoId: refVid,
          episodes: meta?.episodes || [],
        });
        if (disposed || !dlPrompt) return;
        const playable = (res.sources || []).filter((s) => s.playable && !s.saved_kind);
        dlState.sources = playable;
        dlState.status = "ready";
        if (prompt.preselectedIndex != null) {
          const pos = playable.findIndex((s) => s.index === prompt.preselectedIndex);
          if (pos >= 0) dlState.selectedIdx = pos;
        }
        renderModals();
      } catch (e) {
        if (disposed || !dlPrompt) return;
        dlState.status = "failed";
        dlState.error = String(e);
        renderModals();
      }
    }
  }

  function ensureSeasonStills(seasonNum) {
    if (typeof seasonNum !== "number" || Number.isNaN(seasonNum) || seasonStills.has(seasonNum)) return;
    seasonStills.set(seasonNum, {});
    invoke("episode_stills", { media, season: seasonNum })
      .then((map) => {
        if (disposed) return;
        seasonStills.set(seasonNum, map || {});
        if (activeSeason === seasonNum) renderBodyOnly();
      })
      .catch(() => {});
  }

  function scoresHtml(imdbRating) {
    const said = [];
    if (imdbRating) said.push(`IMDb ${imdbRating}`);
    if (scores?.tomatometer != null) said.push(`Rotten Tomatoes ${scores.tomatometer}%`);
    if (scores?.metascore != null) said.push(`Metascore ${scores.metascore}`);
    if (said.length === 0) return "";
    const label = said.join(", ");
    return `<span class="fact scores" title="${esc(label)}" aria-label="${esc(label)}">
      ${imdbRating ? `<span class="score"><img class="score-logo imdb" src="${ratingLogos.imdb}" alt="" /><span class="tnum">${esc(imdbRating)}</span></span>` : ""}
      ${
        scores?.tomatometer != null
          ? `<span class="score"><img class="score-logo" src="${scores.tomatometer >= 60 ? ratingLogos.fresh : ratingLogos.rotten}" alt="" /><span class="tnum">${scores.tomatometer}%</span></span>`
          : ""
      }
      ${
        scores?.metascore != null
          ? `<span class="score"><img class="score-logo" src="${ratingLogos.metacritic}" alt="" /><span class="tnum">${scores.metascore}</span></span>`
          : ""
      }
    </span>`;
  }

  function renderHeroCopy() {
    const copyEl = container.querySelector("#title-hero-copy");
    if (!copyEl) return;

    const prod = artwork || {};
    const logo =
      !logoFailed &&
      (prod.logo || meta?.logo || (typeof media.raw?.logo === "string" ? media.raw.logo : ""));
    const logoPending = !artwork && metaStatus === "loading" && !allowFallback;
    const imdbRating = meta?.rating || (typeof media.raw?.imdbRating === "string" ? media.raw.imdbRating : "");
    const runtime = meta?.runtime || (typeof media.raw?.runtime === "string" ? media.raw.runtime : "");
    const episodes = meta?.episodes || [];

    const hasTrailers =
      (meta?.trailers && meta.trailers.length > 0) ||
      (prod.trailers && prod.trailers.length > 0) ||
      (prod.videos && prod.videos.length > 0);

    const nextEpId = !isFilm && seenReady ? upNextEpisodeId(episodes, media, seenSet) : null;
    const inProg = media.position_ms > 0 && !media.watched;

    let playBtnHtml = "";
    if (isFilm) {
      playBtnHtml = `<button type="button" class="pill accent play-big" data-title-play="${esc(media.id)}" ${busyVideoId ? "disabled" : ""}>
        ${
          busyVideoId
            ? `<span class="spinner" aria-hidden="true"></span><span>Finding source</span>`
            : `${icons.play}<span>${inProg ? "Resume" : "Play"}</span>`
        }
      </button>`;
    } else if (nextEpId) {
      const verb = media.last_video_id === nextEpId && inProg ? "Resume" : "Play";
      const nextEp = episodes.find((e) => e.id === nextEpId);
      const epLbl = episodeLabel(nextEp || nextEpId);
      playBtnHtml = `<button type="button" class="pill accent play-big" data-title-play="${esc(nextEpId)}" data-title-play-lbl="${esc(epLbl)}" ${busyVideoId ? "disabled" : ""}>
        ${
          busyVideoId
            ? `<span class="spinner" aria-hidden="true"></span><span>Finding source</span>`
            : `${icons.play}<span>${esc(epLbl ? `${verb} ${epLbl}` : verb)}</span>`
        }
      </button>`;
    }

    copyEl.innerHTML = `
      ${
        logo
          ? `<img class="title-logo" id="title-logo-img" src="${esc(logo)}" alt="${esc(media.name)}" />`
          : logoPending
          ? `<div class="title-logo" style="height:76px"></div>`
          : `<h1 class="display title-name">${esc(media.name)}</h1>`
      }
      ${prod.tagline ? `<p class="tagline">${esc(prod.tagline)}</p>` : ""}
      <div class="facts">
        ${rank ? `<span class="fact today" title="Most watched today on TMDB (BetterPosters)">${icons.trophy}<span class="tnum">#${rank} today</span></span>` : ""}
        ${scoresHtml(imdbRating)}
        ${runtime ? `<span class="fact" title="Runtime">${icons.clock}<span>${esc(runtime)}</span></span>` : ""}
        ${media.year ? `<span class="fact" title="Released">${icons.calendar}<span class="tnum">${esc(media.year)}</span></span>` : ""}
        ${
          seriesStatus
            ? `<span class="fact" title="Series (TVmaze)">${icons.tv}<span>${esc(seriesStatus)}</span></span>`
            : `<span class="fact" title="Type">${isFilm ? icons.film : media.kind === "series" ? icons.tv : icons.blossom}<span>${esc(typeLabel(media.kind))}</span></span>`
        }
        ${
          media.genres && media.genres.length > 0
            ? `<span class="fact genres" title="${esc(media.genres.slice(0, 3).join(", "))}">${icons.tag}<span>${esc(media.genres.slice(0, 3).join(", "))}</span></span>`
            : ""
        }
        ${prod.certificate ? `<span class="fact cert" title="Certificate">${esc(prod.certificate)}</span>` : ""}
      </div>
      <div class="title-actions">
        ${playBtnHtml}
        ${iconBtn({
          label: saved ? "Saved to Library (S)" : "Save to Library (S)",
          icon: icons.bookmark,
          cls: saved ? "glass on" : "glass",
          pressed: saved,
          attrs: 'data-toggle-save="1"',
        })}
        ${iconBtn({
          label: liked > 0 ? "Liked" : "Like",
          icon: icons.thumbUp,
          cls: liked > 0 ? "glass on" : "glass",
          pressed: liked > 0,
          attrs: 'data-rate="1"',
        })}
        ${iconBtn({
          label: "Not for me",
          icon: icons.thumbDown,
          cls: liked < 0 ? "glass on" : "glass",
          pressed: liked < 0,
          attrs: 'data-rate="-1"',
        })}
        ${
          isFilm
            ? `<button type="button" class="${watched ? "pill glass watched-switch on" : "pill glass watched-switch"}" role="switch" aria-checked="${watched ? "true" : "false"}" title="Already watched (W)" data-toggle-watched="1">
                ${watched ? icons.check : icons.eyeOff}<span>Already watched</span>
              </button>`
            : ""
        }
        ${
          hasTrailers
            ? iconBtn({ label: "Trailer and videos (T)", icon: icons.clapper, cls: "glass", attrs: 'data-open-trailer=""' })
            : ""
        }
        ${
          isFilm
            ? `<button type="button" class="pill glass" data-dl-movie="1">${icons.download}<span>Save</span></button>
               ${iconBtn({ label: "Choose a source", icon: icons.list, cls: "glass", attrs: `data-choose-src="${esc(media.id)}"` })}`
            : episodes.length > 0
            ? `<button type="button" class="pill glass" data-dl-show="1">${icons.download}<span>Save show</span></button>`
            : ""
        }
      </div>
      ${saveNote ? `<p class="check-note" role="status">${icons.check}<span>${esc(saveNote)}</span></p>` : ""}
    `;

    const logoImg = copyEl.querySelector("#title-logo-img");
    if (logoImg) {
      logoImg.addEventListener(
        "error",
        () => {
          logoFailed = true;
          renderHeroCopy();
        },
        { once: true }
      );
    }
  }

  function renderEpisodesHtml() {
    const list = meta?.episodes || [];
    if (isFilm || list.length === 0) return "";
    const posters = artwork?.season_posters || {};

    const seasonSet = [];
    for (const e of list) {
      if (!seasonSet.includes(e.season)) seasonSet.push(e.season);
    }
    seasonSet.sort((a, b) => (a === 0 ? 1e9 : a) - (b === 0 ? 1e9 : b));

    if (activeSeason == null || !seasonSet.includes(activeSeason)) {
      const fromLast = media.last_video_id
        ? list.find((e) => e.id === media.last_video_id)?.season
        : null;
      activeSeason =
        fromLast != null
          ? fromLast
          : list.find((e) => e.season > 0)?.season ?? seasonSet[0] ?? 1;
    }
    ensureSeasonStills(activeSeason);

    const shown = list.filter((e) => e.season === activeSeason);
    const seasonIds = shown.map((e) => e.id);
    const seasonDone = seasonIds.length > 0 && seasonIds.every((id) => seenSet.has(id));
    const seasonName = activeSeason === 0 ? "Extras" : `Season ${activeSeason}`;

    let nextIdx = null;
    if (media.last_video_id) {
      const at = shown.findIndex((e) => e.id === media.last_video_id);
      if (at >= 0) {
        if (!seenSet.has(shown[at].id)) nextIdx = at;
        else if (at + 1 < shown.length) nextIdx = at + 1;
      }
    }
    if (nextIdx === null) {
      const firstUnseen = shown.findIndex((e) => !seenSet.has(e.id));
      if (firstUnseen >= 0) nextIdx = firstUnseen;
    }
    const nextId = nextIdx !== null ? shown[nextIdx]?.id : null;

    const pages = Math.max(1, Math.ceil(shown.length / EPISODE_PAGE));
    const savedPage = activeRangeBySeason.get(activeSeason);
    const currentPage =
      savedPage != null && savedPage < pages
        ? savedPage
        : nextIdx !== null
        ? Math.floor(nextIdx / EPISODE_PAGE)
        : 0;

    const visible = shown.slice(currentPage * EPISODE_PAGE, (currentPage + 1) * EPISODE_PAGE);
    const stillsForSeason = seasonStills.get(activeSeason) || {};
    const anySeasonPoster = seasonSet.some((n) => posters[n] || posters[String(n)]);

    let selectorHtml = "";
    if (seasonSet.length > 1 && anySeasonPoster) {
      selectorHtml = `<div class="season-cards" role="radiogroup" aria-label="Season">
        ${seasonSet
          .map((n) => {
            const pUrl = posters[n] || posters[String(n)];
            const lbl = n === 0 ? "Extras" : `Season ${n}`;
            const numTxt = n === 0 ? "Extras" : String(n);
            return `<button type="button" class="${activeSeason === n ? "season-card on" : "season-card"}" role="radio" aria-checked="${activeSeason === n ? "true" : "false"}" data-pick-season="${n}">
              <div class="sp">
                ${
                  pUrl
                    ? fallbackImgHtml([pUrl], {
                        lazy: true,
                        fallbackHtml: `<span class="display">${esc(numTxt)}</span>`,
                      })
                    : `<span class="display">${esc(numTxt)}</span>`
                }
              </div>
              <span>${esc(lbl)}</span>
            </button>`;
          })
          .join("")}
      </div>`;
    } else if (seasonSet.length > 1) {
      selectorHtml = `<div class="season-chips" role="radiogroup" aria-label="Season">
        ${seasonSet
          .map(
            (n) =>
              `<button type="button" class="${activeSeason === n ? "chip-btn glass on small-chip" : "chip-btn glass small-chip"}" role="radio" aria-checked="${activeSeason === n ? "true" : "false"}" aria-label="${n === 0 ? "Extras" : `Season ${n}`}" data-pick-season="${n}">
                ${n === 0 ? icons.sparkles : `<span class="tnum">S${n}</span>`}
              </button>`
          )
          .join("")}
      </div>`;
    }

    let rangeHtml = "";
    if (pages > 1) {
      rangeHtml = `<div class="range-chips" role="radiogroup" aria-label="Episodes">
        ${Array.from({ length: pages }, (_, p) => {
          const chunk = shown.slice(p * EPISODE_PAGE, (p + 1) * EPISODE_PAGE);
          const first = chunk[0]?.number ?? 1;
          const last = chunk[chunk.length - 1]?.number ?? first;
          const here = nextIdx !== null && Math.floor(nextIdx / EPISODE_PAGE) === p;
          return `<button type="button" class="${p === currentPage ? "range on" : "range"}" role="radio" aria-checked="${p === currentPage ? "true" : "false"}" data-pick-range="${p}">
            <span class="tnum">${first}–${last}</span>
            ${here ? `<i class="range-dot" title="Up next is here"></i>` : ""}
          </button>`;
        }).join("")}
      </div>`;
    }

    return `<section class="episodes-block">
      ${selectorHtml}
      <div class="title-actions">
        <button type="button" class="${seasonDone ? "pill glass watched-switch on" : "pill glass watched-switch"}" role="switch" aria-checked="${seasonDone ? "true" : "false"}" data-mark-season="${!seasonDone}">
          ${seasonDone ? icons.check : icons.eyeOff}<span>${esc(seasonName)} watched</span>
        </button>
        <button type="button" class="pill glass" data-dl-season="1">${icons.download}<span>Save ${esc(seasonName)}</span></button>
      </div>
      ${rangeHtml}
      <div class="ep-grid">
        ${visible
          .map((e, idx) => {
            const done = seenSet.has(e.id);
            const isLast = media.last_video_id === e.id;
            const isNext = nextId === e.id;
            const stUrl = stillsForSeason[e.number] || stillsForSeason[String(e.number)];
            const ownThumb = e.thumbnail && !e.thumbnail.includes("metahub.space");
            const candidates = (ownThumb ? [e.thumbnail, stUrl] : [stUrl, e.thumbnail]).filter(Boolean);
            const lbl = episodeLabel(e);
            const epJson = esc(JSON.stringify(e));
            return `<div style="--i:${Math.min(8, idx)}" class="ep-tile${isNext ? " next" : ""}${done ? " seen" : ""}${isLast ? " last" : ""}">
              <button type="button" class="ep-main" ${busyVideoId ? "disabled" : ""} data-play-ep="${esc(e.id)}" data-play-ep-lbl="${esc(lbl)}" aria-label="Play episode ${e.number}: ${esc(e.title)}">
                <div class="ep-still">
                  ${fallbackImgHtml(candidates, { lazy: true })}
                  ${isNext ? `<span class="ep-next">Up next</span>` : ""}
                  <span class="ep-play">${busyVideoId === e.id ? `<span class="spinner"></span>` : icons.play}</span>
                </div>
                <div class="ep-copy">
                  <div class="ep-head">
                    <span class="tag q tnum">E${e.number}</span>
                    <span class="ep-name">${esc(e.title)}</span>
                    ${isLast ? `<span class="lamp" title="Last watched">${icons.history}</span>` : ""}
                  </div>
                  ${e.overview ? `<p class="ep-overview clamp-2">${esc(e.overview)}</p>` : ""}
                </div>
              </button>
              <div class="ep-foot">
                <span class="ep-date dim tnum">${e.released ? esc(formatDateLabel(e.released)) : ""}</span>
                ${iconBtn({
                  label: done
                    ? `Watched E${e.number}: unmark it and later episodes`
                    : `Watched up to E${e.number}`,
                  icon: icons.check,
                  cls: done ? "small ep-seen on" : "small ep-seen",
                  pressed: done,
                  attrs: `data-mark-ep="${e.number}" data-mark-on="${!done}"`,
                })}
                ${iconBtn({ label: "Save episode", icon: icons.download, cls: "small", attrs: `data-dl-ep="${epJson}"` })}
                ${iconBtn({ label: "Choose a source", icon: icons.list, cls: "small", attrs: `data-choose-src="${esc(e.id)}" data-choose-lbl="${esc(lbl)}"` })}
              </div>
            </div>`;
          })
          .join("")}
      </div>
    </section>`;
  }

  function renderVideosAndCreditsHtml() {
    if (!meta) return "";
    const prod = artwork || {};
    const videos = prod.videos || [];
    let html = "";

    if (videos.length > 0) {
      html += `<section class="videos">
        <div class="group-head"><span class="group-icon">${icons.clapper}</span><span class="group-name">Videos</span></div>
        <div class="video-row">
          ${videos
            .map(
              (v) => `<button type="button" class="video" data-open-trailer="${esc(v.youtube)}" aria-label="Play ${esc(v.name)}">
                <span class="video-thumb">
                  ${fallbackImgHtml(
                    [
                      `https://i.ytimg.com/vi/${v.youtube}/mqdefault.jpg`,
                      `https://i.ytimg.com/vi/${v.youtube}/hqdefault.jpg`,
                    ],
                    { lazy: true }
                  )}
                  <span class="ep-play">${icons.play}</span>
                </span>
                <span class="video-name">${esc(v.name)}</span>
                <span class="${v.official ? "video-kind official" : "video-kind dim"}">${esc(clipLabel(v))}</span>
              </button>`
            )
            .join("")}
        </div>
      </section>`;
    }

    const castList = [...(prod.cast || [])].slice(0, 15);
    const faces = castList.some((p) => p.photo);
    const makers = [];
    for (const [label, crewPeople] of prod.crew || []) {
      const role = label === "Directed by" ? "Director" : label === "Created by" ? "Creator" : null;
      if (!role) continue;
      for (const p of crewPeople || []) {
        if (!makers.some((m) => m.name === p.name)) makers.push({ ...p, role });
      }
    }
    const showCards = faces || makers.some((p) => p.photo);
    const peopleCards = [...(showCards ? makers : []), ...(faces ? castList : [])];

    if (showCards && peopleCards.length > 0) {
      html += `<section class="people-block">
        <div class="group-head"><span class="group-icon">${icons.users}</span><span class="group-name">${makers.length === 0 ? "Cast" : "Cast & crew"}</span></div>
        <div class="people">
          ${peopleCards
            .map((p) => {
              const initial = (p.name || " ").charAt(0);
              return `<button type="button" class="person" title="Search ${esc(p.name)}" data-search-person="${esc(p.name)}">
                <span class="face">
                  ${
                    p.photo
                      ? fallbackImgHtml([p.photo], {
                          lazy: true,
                          fallbackHtml: `<span class="display">${esc(initial)}</span>`,
                        })
                      : `<span class="display">${esc(initial)}</span>`
                  }
                </span>
                <span class="person-name">${esc(p.name)}</span>
                ${p.role ? `<span class="person-role dim">${esc(p.role)}</span>` : ""}
              </button>`;
            })
            .join("")}
        </div>
      </section>`;
    }

    const crewRows = (prod.crew || []).filter(
      ([l]) => !(showCards && (l === "Directed by" || l === "Created by"))
    );
    if (crewRows.length > 0) {
      html += `<dl class="crew">
        ${crewRows
          .map(
            ([lbl, list]) => `<div><dt>${esc(lbl)}</dt><dd>${(list || [])
              .map(
                (p, i) =>
                  `${i > 0 ? ", " : ""}<button type="button" class="crew-name" data-search-person="${esc(p.name)}">${esc(p.name)}</button>`
              )
              .join("")}</dd></div>`
          )
          .join("")}
      </dl>`;
    }

    const hasDirected = (prod.crew || []).some(([l]) => l === "Directed by" || l === "Created by");
    const hasWritten = (prod.crew || []).some(([l]) => l === "Written by");
    const chipRow = (lbl, icon, names) =>
      names && names.length > 0
        ? `<div class="credit-row"><span class="credit-icon" title="${esc(lbl)}">${icon}</span><div class="credit-chips">${names
            .slice(0, 12)
            .map(
              (n) =>
                `<button type="button" class="name-chip glass" data-search-person="${esc(n)}">${esc(n)}</button>`
            )
            .join("")}</div></div>`
        : "";
    const factRow = (lbl, icon, val) =>
      val
        ? `<div class="credit-row"><span class="credit-icon" title="${esc(lbl)}">${icon}</span><span class="credit-text">${esc(val)}</span></div>`
        : "";

    const language = prod.language || meta.language || "";
    html += `<section class="credits">
      ${!hasDirected ? chipRow("Director", icons.clapper, meta.directors) : ""}
      ${!faces ? chipRow("Cast", icons.users, meta.cast) : ""}
      ${!hasWritten ? chipRow("Writers", icons.pen, meta.writers) : ""}
      ${factRow("Released", icons.calendar, meta.released)}
      ${factRow("Country", icons.globe, meta.country)}
      ${factRow("Language", icons.speech, language)}
      ${factRow("Awards", icons.trophy, meta.awards)}
    </section>`;

    return html;
  }

  function renderBodyOnly() {
    const bodyEl = container.querySelector("#title-body");
    if (!bodyEl) return;
    const synopsis = media.description || meta?.description || "";
    const studios = (artwork?.studios || []).filter((s) => s.logo);

    let html = "";
    if (synopsis) {
      html += `<p class="title-synopsis">${esc(synopsis)}</p>`;
    }
    if (studios.length > 0) {
      html += `<div class="studios" aria-label="Made by">
        ${studios
          .slice(0, 6)
          .map(
            (st) =>
              `<img src="${esc(st.logo)}" alt="${esc(st.name)}" title="${esc(st.name)}" data-fallbacks="[]" />`
          )
          .join("")}
      </div>`;
    }

    if (metaStatus === "loading") {
      if (!isFilm) {
        html += `<div class="rows">
          <div class="row skeleton-row"></div>
          <div class="row skeleton-row"></div>
          <div class="row skeleton-row"></div>
        </div>`;
      }
    } else if (metaStatus === "failed") {
      html += `<div class="notice glass"><span class="warn-icon">${icons.alert}</span><span>${esc(metaError || "Metadata unavailable")}</span></div>`;
    } else {
      html += renderEpisodesHtml();
      html += renderVideosAndCreditsHtml();
    }

    bodyEl.innerHTML = html;
  }

  function renderChooserRowsHtml(filtered, totalCount) {
    if (totalCount === 0) {
      return `<p class="dim">No sources found from installed add-ons.</p>`;
    }
    if (filtered.length === 0) {
      return `<p class="dim">No sources match your filter.</p>`;
    }
    return `<div class="rows">
      ${filtered
        .map((src) => {
          const goIcon =
            src.kind === "direct" ? icons.play : src.kind === "torrent" ? icons.magnet : icons.link;
          const { primary, extra, metaLine } = sourceDetailLines(src);
          return `<div class="${src.playable ? "source glass" : "source glass muted"}">
            <button type="button" class="source-main" ${!src.playable ? "disabled" : ""} title="${esc(src.unplayable_reason || "")}" data-pick-source-idx="${src.index}">
              <div class="source-tags">
                <span class="tag q">${esc(src.quality || "?")}</span>
                ${src.saved_kind ? `<span class="tag hdr">${src.saved_kind === "cloud" ? "CLOUD" : "SAVED"}</span>` : ""}
                ${src.hdr ? `<span class="tag hdr">${esc(src.hdr)}</span>` : ""}
              </div>
              <div class="source-text">
                <span class="source-file">${esc(primary)}</span>
                ${extra.map((ln) => `<span class="source-sub">${esc(ln)}</span>`).join("")}
                <span class="source-meta dim">${esc(metaLine)}</span>
              </div>
              <span class="source-go">${goIcon}</span>
            </button>
            ${
              src.playable && !src.saved_kind
                ? iconBtn({
                    label: "Download for offline playback",
                    icon: icons.download,
                    cls: "small",
                    attrs: `data-save-from-chooser="${src.index}"`,
                  })
                : ""
            }
          </div>`;
        })
        .join("")}
    </div>`;
  }

  function chooserCountText(filteredLen, totalLen) {
    return filteredLen === totalLen ? `${totalLen}` : `${filteredLen} / ${totalLen}`;
  }

  function renderModals() {
    const modalSlot = container.querySelector("#title-modals");
    if (!modalSlot) return;

    let html = "";

    if (chooser) {
      const fullTitle = chooser.label ? `${media.name} ${chooser.label}` : media.name;
      const st = chooserSources.status;
      const list = chooserSources.sources || [];
      const failed = chooserSources.failed || [];
      const addons = [];
      const addonCounts = new Map();
      for (const s of list) {
        if (!s.addon) continue;
        if (!addonCounts.has(s.addon)) addons.push(s.addon);
        addonCounts.set(s.addon, (addonCounts.get(s.addon) || 0) + 1);
      }
      const filtered = filterSourceList(list, chooserQuery, chooserAddon);

      html += `<div class="scrim bottom" data-scrim-close="chooser">
        <section class="bottom-sheet glass" role="dialog" aria-modal="true" aria-label="Sources for ${esc(fullTitle)}" data-stop-prop="1">
          <div class="sheet-head">
            <span class="group-icon">${icons.list}</span>
            <span class="group-name">${esc(fullTitle)}</span>
            ${st === "ready" ? `<span class="tnum dim" id="chooser-count-slot">${chooserCountText(filtered.length, list.length)}</span>` : ""}
            ${iconBtn({ label: "Close", icon: icons.close, cls: "glass", attrs: 'data-close-chooser="1"' })}
          </div>
          ${
            st === "ready" && list.length > 0
              ? `<div class="source-filters">
                  <div class="source-filter-search">
                    <span class="sub-search-icon" aria-hidden="true">${icons.search}</span>
                    <input id="chooser-filter-input" type="search" placeholder="Filter words (e.g. 1080p, dual audio, flac, x265)…" aria-label="Filter sources by words" value="${esc(chooserQuery)}" autocomplete="off" spellcheck="false" />
                    <span id="chooser-clear-slot">${chooserQuery ? `<button type="button" class="bare sub-search-clear" aria-label="Clear filter" data-clear-chooser-q="1">${icons.close}</button>` : ""}</span>
                  </div>
                  <select id="chooser-addon-select" class="select-field source-addon-select" aria-label="Filter by add-on">
                    <option value="" ${!chooserAddon ? "selected" : ""}>All add-ons (${list.length})</option>
                    ${addons
                      .map(
                        (a) =>
                          `<option value="${esc(a)}" ${chooserAddon === a ? "selected" : ""}>${esc(a)} (${addonCounts.get(a)})</option>`
                      )
                      .join("")}
                  </select>
                </div>`
              : ""
          }
          <div class="sheet-scroll">
            ${
              st === "loading"
                ? `<div class="rows"><div class="row skeleton-row"></div><div class="row skeleton-row"></div><div class="row skeleton-row"></div><div class="row skeleton-row"></div></div>`
                : st === "failed"
                ? `<div class="notice glass"><span class="warn-icon">${icons.alert}</span><span>${esc(chooserSources.error || "Unavailable")}</span></div>`
                : `
                  ${failed.length > 0 ? `<div class="notice glass" role="alert"><span class="warn-icon">${icons.alert}</span><span>${esc(failed.join(", "))} offline</span></div>` : ""}
                  <div id="chooser-rows-slot">${renderChooserRowsHtml(filtered, list.length)}</div>
                `
            }
          </div>
        </section>
      </div>`;
    }

    if (dlPrompt) {
      const isBatch = dlPrompt.scope === "season" || dlPrompt.scope === "show";
      const refEp =
        dlPrompt.scope === "episode"
          ? dlPrompt.episode
          : isBatch
          ? (dlPrompt.episodes || [])[0]
          : null;
      const refCode = refEp ? episodeLabel(refEp) : "";
      const headerTitle =
        dlPrompt.scope === "show"
          ? `Download Full Show — ${media.name}`
          : dlPrompt.scope === "season"
          ? `Download ${dlPrompt.seasonName} — ${media.name}`
          : dlPrompt.scope === "episode"
          ? `Download ${refCode} — ${media.name}`
          : `Download — ${media.name}`;
      const headerSub = isBatch
        ? "Pick ONE reference release below to lock bingeGroup & fallback release tags across all missing episodes."
        : "Pick a stream and destination below to archive this video for offline playback.";

      const allList = dlState.sources || [];
      const dlAddons = [];
      const dlAddonCounts = new Map();
      for (const s of allList) {
        if (!s.addon) continue;
        if (!dlAddonCounts.has(s.addon)) dlAddons.push(s.addon);
        dlAddonCounts.set(s.addon, (dlAddonCounts.get(s.addon) || 0) + 1);
      }
      const list = filterSourceList(allList, dlQuery, dlAddon);
      const activeIdx = allList.length > 0 ? Math.min(dlState.selectedIdx, allList.length - 1) : 0;
      const sel = allList[activeIdx] || null;
      const destWord = dlState.target ? "Cloud" : "Local";
      const confirmLabel = isBatch
        ? `Queue ${dlState.missingCount} Episode(s) to ${destWord}`
        : `Save to ${destWord}`;
      const confirmDisabled = !sel || (isBatch && dlState.missingCount === 0);

      html += `<div class="scrim dl-modal-scrim" data-scrim-close="dl">
        <section class="dl-modal glass" role="dialog" aria-modal="true" aria-label="${esc(headerTitle)}" data-stop-prop="1">
          <div class="dl-modal-head">
            <span class="dl-head-icon">${icons.download}</span>
            <div class="dl-head-copy">
              <h2 class="dl-head-title">${esc(headerTitle)}</h2>
              <p class="dim dl-head-sub">${esc(headerSub)}</p>
            </div>
            <button type="button" class="bare dl-close-btn" aria-label="Close download modal" data-close-dl="1">${icons.close}</button>
          </div>
          <div class="dl-modal-body">
            <div class="dl-summary-card">
              <div class="dl-summary-copy">
                ${
                  isBatch
                    ? `<span class="dl-summary-title">Missing Episodes to Archive: ${dlState.missingCount}</span>
                       ${refEp ? `<span class="dl-ref-line">Reference streams loaded from ${esc(refCode)} — ${esc(refEp.title)}</span>` : ""}`
                    : refEp
                    ? `<span class="dl-summary-title">${esc(refCode)} — ${esc(refEp.title)}</span>
                       <span class="dl-ref-line">Single episode archive</span>`
                    : `<span class="dl-summary-title">${esc(media.name)}</span>
                       <span class="dl-ref-line">Feature film archive</span>`
                }
              </div>
              <div class="dl-target-wrap">
                <label class="dl-target-label">Target Remote:</label>
                <select class="dl-target-select" id="dl-target-select" aria-label="Target Remote">
                  <option value="" ${!dlState.target ? "selected" : ""}>Local Storage</option>
                  ${(dlState.remotes || [])
                    .map(
                      (r) =>
                        `<option value="${esc(r.name)}" ${dlState.target === r.name ? "selected" : ""}>${esc(r.name)} (${esc(r.kind)})</option>`
                    )
                    .join("")}
                </select>
              </div>
            </div>

            ${
              sel
                ? `<div class="dl-matcher-card">
                    <div class="dl-matcher-head">
                      <span class="dl-matcher-title">Episode Matcher Lock Preview</span>
                      ${sel.binge_group ? `<span class="dl-bg-pill green">bingeGroup: ${esc(sel.binge_group)}</span>` : ""}
                    </div>
                    <div class="dl-lock-tags">
                      <span class="dl-tag neutral">${sel.kind === "torrent" ? "Transport: P2P Torrent" : "Transport: Direct HTTP"}</span>
                      ${sel.quality ? `<span class="dl-tag indigo">Res: ${esc(sel.quality)}</span>` : ""}
                      ${sel.release_group ? `<span class="dl-tag purple">Group: ${esc(sel.release_group)}</span>` : ""}
                      ${sel.codec ? `<span class="dl-tag cyan">Codec: ${esc(sel.codec)}</span>` : ""}
                      ${sel.audio_tag ? `<span class="dl-tag emerald">${esc(sel.audio_tag)}</span>` : ""}
                    </div>
                  </div>`
                : ""
            }

            ${dlState.error ? `<div class="notice glass" role="alert"><span class="warn-icon">${icons.alert}</span><span>${esc(dlState.error)}</span></div>` : ""}

            ${
              dlState.status === "ready" && allList.length > 0
                ? `<div class="source-filters dl-source-filters">
                    <div class="source-filter-search">
                      <span class="sub-search-icon" aria-hidden="true">${icons.search}</span>
                      <input id="dl-filter-input" type="search" placeholder="Filter words…" aria-label="Filter streams by words" value="${esc(dlQuery)}" autocomplete="off" spellcheck="false" />
                      ${dlQuery ? `<button type="button" class="bare sub-search-clear" aria-label="Clear filter" data-clear-dl-q="1">${icons.close}</button>` : ""}
                    </div>
                    <select id="dl-addon-select" class="select-field source-addon-select" aria-label="Filter by add-on">
                      <option value="" ${!dlAddon ? "selected" : ""}>All add-ons (${allList.length})</option>
                      ${dlAddons
                        .map(
                          (a) =>
                            `<option value="${esc(a)}" ${dlAddon === a ? "selected" : ""}>${esc(a)} (${dlAddonCounts.get(a)})</option>`
                        )
                        .join("")}
                    </select>
                  </div>`
                : ""
            }

            ${
              dlState.status === "loading"
                ? `<div class="rows"><div class="row skeleton-row"></div><div class="row skeleton-row"></div><div class="row skeleton-row"></div></div>`
                : allList.length === 0
                ? `<p class="dim">No downloadable streams available for this title.</p>`
                : list.length === 0
                ? `<p class="dim">No streams match your filter.</p>`
                : `<div class="dl-stream-list" role="radiogroup" aria-label="Available streams">
                    ${list
                      .map((src) => {
                        const realIdx = allList.indexOf(src);
                        const isSel = realIdx === activeIdx;
                        const descLines = (src.description || "")
                          .split("\n")
                          .map((s) => s.trim())
                          .filter(Boolean);
                        const statParts = [];
                        if (!src.description?.includes("👤") && !src.description?.includes("💾")) {
                          if (src.seeders != null) statParts.push(`👤 ${src.seeders}`);
                          if (src.size) statParts.push(`💾 ${src.size}`);
                          if (src.indexer) statParts.push(`⚙ ${src.indexer}`);
                        }
                        return `<button type="button" class="${isSel ? "dl-stream-card on" : "dl-stream-card"}" role="radio" aria-checked="${isSel ? "true" : "false"}" data-dl-select-idx="${realIdx}">
                          <div class="dl-card-top">
                            <div class="dl-card-addon">
                              <span class="dl-addon-name">${esc(src.addon)}</span>
                              <span class="dl-addon-res">${esc(src.quality || "Stream")}</span>
                            </div>
                            <span class="dl-transport-badge">${src.kind === "torrent" ? "P2P Torrent" : "Direct HTTP"}</span>
                            ${src.binge_group ? `<span class="dl-bg-pill">${esc(src.binge_group)}</span>` : ""}
                            <span class="topbar-spacer"></span>
                            <span class="${isSel ? "dl-radio on" : "dl-radio"}" aria-hidden="true"></span>
                          </div>
                          <div class="dl-card-lines">
                            ${
                              descLines.length > 0
                                ? descLines.map((ln) => `<p class="dl-line">${esc(ln)}</p>`).join("")
                                : `<p class="dl-line">${esc(src.filename || src.name || src.label_line)}</p>`
                            }
                            ${statParts.length > 0 ? `<p class="dl-line dim tnum">${esc(statParts.join("   "))}</p>` : ""}
                          </div>
                        </button>`;
                      })
                      .join("")}
                  </div>`
            }
          </div>
          <div class="dl-modal-foot">
            <button type="button" class="pill glass" data-close-dl="1">Cancel</button>
            <button type="button" class="pill accent dl-confirm-btn" ${confirmDisabled ? "disabled" : ""} data-confirm-dl="1">
              ${icons.download}<span>${esc(confirmLabel)}</span>
            </button>
          </div>
        </section>
      </div>`;
    }

    modalSlot.innerHTML = html;

    const chooserFilterInput = modalSlot.querySelector("#chooser-filter-input");
    if (chooserFilterInput) {
      chooserFilterInput.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") e.stopPropagation();
      });
      chooserFilterInput.addEventListener("input", () => {
        chooserQuery = chooserFilterInput.value;
        const list = chooserSources.sources || [];
        const filtered = filterSourceList(list, chooserQuery, chooserAddon);
        const rowsSlot = modalSlot.querySelector("#chooser-rows-slot");
        const countSlot = modalSlot.querySelector("#chooser-count-slot");
        const clearSlot = modalSlot.querySelector("#chooser-clear-slot");
        if (rowsSlot) rowsSlot.innerHTML = renderChooserRowsHtml(filtered, list.length);
        if (countSlot) countSlot.textContent = chooserCountText(filtered.length, list.length);
        if (clearSlot) {
          clearSlot.innerHTML = chooserQuery
            ? `<button type="button" class="bare sub-search-clear" aria-label="Clear filter" data-clear-chooser-q="1">${icons.close}</button>`
            : "";
        }
      });
    }

    const chooserAddonSel = modalSlot.querySelector("#chooser-addon-select");
    if (chooserAddonSel) {
      chooserAddonSel.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") e.stopPropagation();
      });
      chooserAddonSel.addEventListener("change", () => {
        chooserAddon = chooserAddonSel.value;
        renderModals();
      });
    }

    const dlFilterInput = modalSlot.querySelector("#dl-filter-input");
    if (dlFilterInput) {
      dlFilterInput.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") e.stopPropagation();
      });
      dlFilterInput.addEventListener("input", () => {
        const pos = dlFilterInput.selectionStart;
        dlQuery = dlFilterInput.value;
        renderModals();
        const nextEl = modalSlot.querySelector("#dl-filter-input");
        if (nextEl) {
          nextEl.focus();
          if (typeof pos === "number") nextEl.setSelectionRange(pos, pos);
        }
      });
    }

    const dlAddonSel = modalSlot.querySelector("#dl-addon-select");
    if (dlAddonSel) {
      dlAddonSel.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") e.stopPropagation();
      });
      dlAddonSel.addEventListener("change", () => {
        dlAddon = dlAddonSel.value;
        renderModals();
      });
    }

    const targetSelect = modalSlot.querySelector("#dl-target-select");
    if (targetSelect) {
      targetSelect.addEventListener("change", () => {
        dlState.target = targetSelect.value;
        if (dlPrompt && (dlPrompt.scope === "season" || dlPrompt.scope === "show")) {
          invoke("download_missing_count", {
            media,
            episodes: dlPrompt.episodes || [],
            target: dlState.target || null,
          })
            .then((cnt) => {
              if (!disposed && dlPrompt) {
                dlState.missingCount = cnt;
                renderModals();
              }
            })
            .catch(() => {});
        } else {
          renderModals();
        }
      });
    }
  }

  function renderContent() {
    if (disposed) return;
    syncHeroSlot();
    renderHeroCopy();
    renderBodyOnly();
    renderModals();
  }

  // Initial mount layout
  container.innerHTML = `<article class="title-page" aria-label="${esc(media.name)}">
    <section class="title-hero">
      <div class="title-art-stack" id="title-hero-stack"></div>
      <div class="title-copy" id="title-hero-copy"></div>
    </section>
    <div class="title-body" id="title-body"></div>
    <div id="title-modals"></div>
  </article>`;

  updateLamp();
  renderContent();

  fallbackTimer = setTimeout(() => {
    if (!disposed) {
      allowFallback = true;
      syncHeroSlot();
      renderHeroCopy();
    }
  }, 600);

  heroTimer = setInterval(() => {
    if (!disposed && heroTopReady && getFrames().length > 1) {
      frameTick += 1;
      syncHeroSlot();
    }
  }, 9000);

  // Fetch details & artwork in parallel
  invoke("title_details", { media })
    .then((res) => {
      if (disposed) return;
      if (res.stored && !touchedUserFlags) {
        saved = Boolean(res.stored.saved);
        liked = Number(res.stored.liked) || 0;
        if (isFilm) watched = Boolean(res.stored.watched);
        media = { ...media, ...res.stored };
      }
      seenSet = new Set(res.watched_episodes || []);
      seenReady = true;
      rank = res.rank ?? null;
      seriesStatus = res.series_status ?? null;
      scores = res.scores || { tomatometer: null, metascore: null };
      if (res.meta) {
        meta = res.meta;
        metaStatus = "ready";
      } else {
        metaError = res.meta_error || "Metadata unavailable";
        metaStatus = "failed";
      }
      renderContent();
    })
    .catch((e) => {
      if (disposed) return;
      seenReady = true;
      metaStatus = "failed";
      metaError = String(e);
      renderContent();
    });

  invoke("title_artwork", { media })
    .then((art) => {
      if (disposed || !art) return;
      artwork = art;
      updateLamp();
      syncHeroSlot();
      renderHeroCopy();
      renderBodyOnly();
    })
    .catch(() => {});

  function modalSlotFocus(sel) {
    const el = container.querySelector(sel);
    if (el) el.focus();
  }

  // Delegated click handler
  async function onClick(ev) {
    // Scrim backdrop click
    if (ev.target.matches('[data-scrim-close="chooser"]')) {
      chooser = null;
      renderModals();
      return;
    }
    if (ev.target.matches('[data-scrim-close="dl"]')) {
      dlPrompt = null;
      renderModals();
      return;
    }
    if (ev.target.closest("[data-close-chooser]")) {
      chooser = null;
      renderModals();
      return;
    }
    if (ev.target.closest("[data-close-dl]")) {
      dlPrompt = null;
      renderModals();
      return;
    }

    const playMain = ev.target.closest("[data-title-play]");
    if (playMain) {
      startAutoPlay(
        playMain.getAttribute("data-title-play"),
        playMain.getAttribute("data-title-play-lbl") || null
      );
      return;
    }

    const playEp = ev.target.closest("[data-play-ep]");
    if (playEp) {
      startAutoPlay(
        playEp.getAttribute("data-play-ep"),
        playEp.getAttribute("data-play-ep-lbl") || null
      );
      return;
    }

    if (ev.target.closest("[data-toggle-save]")) {
      touchedUserFlags = true;
      saved = !saved;
      renderHeroCopy();
      invoke("set_title_saved", { media, saved }).catch(() => {
        saved = !saved;
        renderHeroCopy();
      });
      return;
    }

    const rateBtn = ev.target.closest("[data-rate]");
    if (rateBtn) {
      touchedUserFlags = true;
      const val = parseInt(rateBtn.getAttribute("data-rate"), 10);
      const prev = liked;
      liked = prev === val ? 0 : val;
      renderHeroCopy();
      invoke("rate_title", { media, value: liked }).catch(() => {
        liked = prev;
        renderHeroCopy();
      });
      return;
    }

    if (ev.target.closest("[data-toggle-watched]")) {
      touchedUserFlags = true;
      watched = !watched;
      renderHeroCopy();
      invoke("set_title_watched", { media, watched }).catch(() => {
        watched = !watched;
        renderHeroCopy();
      });
      return;
    }

    const trBtn = ev.target.closest("[data-open-trailer]");
    if (trBtn) {
      openTrailers(trBtn.getAttribute("data-open-trailer") || null);
      return;
    }

    const chooseBtn = ev.target.closest("[data-choose-src]");
    if (chooseBtn) {
      openChooser(
        chooseBtn.getAttribute("data-choose-src"),
        chooseBtn.getAttribute("data-choose-lbl") || null
      );
      return;
    }

    const pickSeason = ev.target.closest("[data-pick-season]");
    if (pickSeason) {
      const n = parseInt(pickSeason.getAttribute("data-pick-season"), 10);
      if (!Number.isNaN(n)) {
        activeSeason = n;
        renderBodyOnly();
      }
      return;
    }

    const pickRange = ev.target.closest("[data-pick-range]");
    if (pickRange) {
      activeRangeBySeason.set(activeSeason, parseInt(pickRange.getAttribute("data-pick-range"), 10));
      renderBodyOnly();
      return;
    }

    const markSeason = ev.target.closest("[data-mark-season]");
    if (markSeason) {
      const on = markSeason.getAttribute("data-mark-season") === "true";
      const ids = (meta?.episodes || []).filter((e) => e.season === activeSeason).map((e) => e.id);
      for (const id of ids) {
        if (on) seenSet.add(id);
        else seenSet.delete(id);
      }
      renderHeroCopy();
      renderBodyOnly();
      invoke("set_episodes_watched", { media, videoIds: ids, watched: on }).catch(() => {});
      return;
    }

    const markEp = ev.target.closest("[data-mark-ep]");
    if (markEp) {
      const epNum = parseInt(markEp.getAttribute("data-mark-ep"), 10);
      const on = markEp.getAttribute("data-mark-on") === "true";
      const shown = (meta?.episodes || []).filter((e) => e.season === activeSeason);
      const ids = shown
        .filter((x) => (on ? x.number <= epNum : x.number >= epNum))
        .map((x) => x.id);
      for (const id of ids) {
        if (on) seenSet.add(id);
        else seenSet.delete(id);
      }
      renderHeroCopy();
      renderBodyOnly();
      invoke("set_episodes_watched", { media, videoIds: ids, watched: on }).catch(() => {});
      return;
    }

    const searchPerson = ev.target.closest("[data-search-person]");
    if (searchPerson) {
      shell.openSearchWithQuery(searchPerson.getAttribute("data-search-person") || "");
      return;
    }

    // Download modal triggers
    if (ev.target.closest("[data-dl-movie]")) {
      openDownloadModal({ scope: "movie" });
      return;
    }
    if (ev.target.closest("[data-dl-show]")) {
      const all = meta?.episodes || [];
      const regular = all.filter((e) => e.season !== 0);
      openDownloadModal({ scope: "show", episodes: regular.length > 0 ? regular : all });
      return;
    }
    if (ev.target.closest("[data-dl-season]")) {
      const shown = (meta?.episodes || []).filter((e) => e.season === activeSeason);
      const sName = activeSeason === 0 ? "Extras" : `Season ${activeSeason}`;
      openDownloadModal({ scope: "season", seasonName: sName, episodes: shown });
      return;
    }
    const dlEpBtn = ev.target.closest("[data-dl-ep]");
    if (dlEpBtn) {
      try {
        const ep = JSON.parse(dlEpBtn.getAttribute("data-dl-ep"));
        openDownloadModal({ scope: "episode", episode: ep });
      } catch (_) {}
      return;
    }

    // Chooser & Download filter clear buttons
    if (ev.target.closest("[data-clear-chooser-q]")) {
      chooserQuery = "";
      renderModals();
      modalSlotFocus("#chooser-filter-input");
      return;
    }
    if (ev.target.closest("[data-clear-dl-q]")) {
      dlQuery = "";
      renderModals();
      modalSlotFocus("#dl-filter-input");
      return;
    }

    const pickSrcBtn = ev.target.closest("[data-pick-source-idx]");
    if (pickSrcBtn && chooser) {
      const sourceIndex = parseInt(pickSrcBtn.getAttribute("data-pick-source-idx"), 10);
      const { videoId, label } = chooser;
      chooser = null;
      renderModals();
      invoke("play_source", {
        media,
        videoId,
        label,
        sourceIndex,
        episodes: meta?.episodes || [],
      }).catch(() => {});
      return;
    }

    const saveChooserBtn = ev.target.closest("[data-save-from-chooser]");
    if (saveChooserBtn && chooser) {
      const sourceIndex = parseInt(saveChooserBtn.getAttribute("data-save-from-chooser"), 10);
      const { videoId, label } = chooser;
      const preloaded = chooserSources.sources;
      chooser = null;
      if (videoId === media.id) {
        openDownloadModal({
          scope: "movie",
          preselectedIndex: sourceIndex,
          preloadedSources: preloaded,
        });
      } else {
        const ep = (meta?.episodes || []).find((e) => e.id === videoId) || {
          id: videoId,
          season: 1,
          number: 1,
          title: label || videoId,
          thumbnail: "",
          overview: "",
          released: "",
        };
        openDownloadModal({
          scope: "episode",
          episode: ep,
          preselectedIndex: sourceIndex,
          preloadedSources: preloaded,
        });
      }
      return;
    }

    // Download modal stream selection & confirm
    const dlSelectBtn = ev.target.closest("[data-dl-select-idx]");
    if (dlSelectBtn && dlPrompt) {
      dlState.selectedIdx = parseInt(dlSelectBtn.getAttribute("data-dl-select-idx"), 10);
      renderModals();
      return;
    }

    if (ev.target.closest("[data-confirm-dl]") && dlPrompt) {
      const list = dlState.sources || [];
      const chosen = list[Math.min(dlState.selectedIdx, Math.max(0, list.length - 1))];
      if (!chosen) return;
      dlState.error = null;
      try {
        let msg = "";
        if (dlPrompt.scope === "movie") {
          msg = await invoke("download_save_single", {
            media,
            videoId: media.id,
            episode: null,
            sourceIndex: chosen.index,
            target: dlState.target || null,
          });
        } else if (dlPrompt.scope === "episode") {
          msg = await invoke("download_save_single", {
            media,
            videoId: dlPrompt.episode.id,
            episode: dlPrompt.episode,
            sourceIndex: chosen.index,
            target: dlState.target || null,
          });
        } else {
          const eps = dlPrompt.episodes || [];
          const refEp = eps[0];
          if (!refEp) return;
          msg = await invoke("download_save_batch", {
            media,
            scopeLabel: dlPrompt.scope === "season" ? dlPrompt.seasonName : media.name,
            referenceEp: refEp,
            episodes: eps,
            sourceIndex: chosen.index,
            target: dlState.target || null,
          });
        }
        saveNote = msg;
        dlPrompt = null;
        renderHeroCopy();
        renderModals();
      } catch (e) {
        dlState.error = String(e);
        renderModals();
      }
    }
  }

  container.addEventListener("click", onClick);

  return {
    isModalOpen() {
      return Boolean(chooser || dlPrompt);
    },
    closeTopModal() {
      if (dlPrompt) {
        dlPrompt = null;
        renderModals();
        return true;
      }
      if (chooser) {
        chooser = null;
        renderModals();
        return true;
      }
      return false;
    },
    handleShortcut(ch) {
      const episodes = meta?.episodes || [];
      if (ch === "p") {
        if (isFilm) startAutoPlay(media.id, null);
        else if (seenReady) {
          const next = upNextEpisodeId(episodes, media, seenSet);
          const nextEp = episodes.find((e) => e.id === next);
          if (next) startAutoPlay(next, episodeLabel(nextEp || next));
        }
      } else if (ch === "l") {
        const next = liked === 1 ? 0 : 1;
        liked = next;
        renderHeroCopy();
        invoke("rate_title", { media, value: next }).catch(() => {});
      } else if (ch === "d") {
        const next = liked === -1 ? 0 : -1;
        liked = next;
        renderHeroCopy();
        invoke("rate_title", { media, value: next }).catch(() => {});
      } else if (ch === "s") {
        saved = !saved;
        renderHeroCopy();
        invoke("set_title_saved", { media, saved }).catch(() => {});
      } else if (ch === "w" && isFilm) {
        watched = !watched;
        renderHeroCopy();
        invoke("set_title_watched", { media, watched }).catch(() => {});
      } else if (ch === "t") {
        openTrailers(null);
      } else if (ch === "o" && isFilm) {
        openChooser(media.id, null);
      }
    },
    destroy() {
      disposed = true;
      if (heroTimer) clearInterval(heroTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      container.removeEventListener("click", onClick);
    },
  };
}
