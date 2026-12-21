// Tauri v2 IPC wrapper, DOM/image fallback utilities, and shared formatting helpers.

export async function invoke(cmd, args = {}) {
  const t = window.__TAURI__;
  if (!t || !t.core || typeof t.core.invoke !== "function") {
    throw new Error("Tauri IPC bridge unavailable");
  }
  return t.core.invoke(cmd, args);
}

export async function listenEvent(event, handler) {
  const t = window.__TAURI__;
  if (!t || !t.event || typeof t.event.listen !== "function") {
    return () => {};
  }
  return t.event.listen(event, (ev) => handler(ev.payload));
}

export function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function mediaKey(m) {
  if (!m) return "";
  return `${m.addon_url || ""}|${m.kind || ""}|${m.id || ""}`;
}

export function mediaBackdrop(m) {
  if (!m) return "";
  return m.background || m.poster || "";
}

export function ambientUrl(url) {
  if (!url) return "";
  if (url.includes("image.tmdb.org/t/p/")) {
    return url.replace(/\/t\/p\/[^/]+\//, "/t/p/w300/");
  }
  return url;
}

export function isFilmKind(kind) {
  return kind === "movie" || String(kind || "").endsWith(".movie");
}

export function typeLabel(kind) {
  if (kind === "movie") return "Film";
  if (kind === "series") return "Series";
  if (kind === "anime") return "Anime";
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : "Title";
}

export function groupLabel(kind) {
  if (kind === "movie") return "Films";
  if (kind === "series") return "Series";
  if (kind === "anime") return "Anime";
  return typeLabel(kind);
}

export function mediaMetaLine(m, withType = false) {
  if (!m) return "";
  const parts = [];
  if (withType) parts.push(typeLabel(m.kind));
  if (m.year) parts.push(m.year);
  if (Array.isArray(m.genres) && m.genres.length > 0) {
    parts.push(m.genres.slice(0, 2).join(" · "));
  }
  return parts.join(" · ");
}

export function episodeLabel(ep) {
  if (!ep) return "";
  if (typeof ep === "string") {
    const parts = ep.split(":");
    if (parts.length >= 3) {
      const n = parseInt(parts[parts.length - 1], 10);
      if (
        parts.length === 3 &&
        ["kitsu", "mal", "anilist", "anidb"].includes(parts[0].toLowerCase())
      ) {
        return !Number.isNaN(n) ? `E${n}` : ep;
      }
      const s = parseInt(parts[parts.length - 2], 10);
      if (!Number.isNaN(s) && !Number.isNaN(n)) {
        return s === 0 ? `Extras E${n}` : `S${s} E${n}`;
      }
    }
    return ep;
  }
  if (ep.season === 0) return `Extras E${ep.number}`;
  return `S${ep.season} E${ep.number}`;
}

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${m}:${pad(rem)}`;
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatDateLabel(raw) {
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw).slice(0, 10);
  return d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

export async function readClipboard() {
  try {
    const native = await invoke("read_clipboard_text");
    if (native && native.trim()) return native.trim();
  } catch (_) {}
  try {
    if (navigator.clipboard && navigator.clipboard.readText) {
      const t = await navigator.clipboard.readText();
      if (t && t.trim()) return t.trim();
    }
  } catch (_) {}
  return "";
}

export async function writeClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(String(text ?? ""));
      return true;
    }
  } catch (_) {}
  return false;
}

export function openExternal(url) {
  if (!url || !url.startsWith("https://")) return;
  invoke("open_external_url", { url }).catch(() => {});
}

// Progressive fallback image renderer (`FallbackImg` parity): walks `sources` in order,
// advancing automatically on `error`, and reveals `.fb-fallback` only if all URLs fail.
export function fallbackImgHtml(sources, { lazy = true, fallbackHtml = "", cls = "", alt = "" } = {}) {
  const clean = (sources || []).filter((u) => typeof u === "string" && u.trim().length > 0);
  if (clean.length === 0) {
    return fallbackHtml || "";
  }
  const first = clean[0];
  const restJson = esc(JSON.stringify(clean.slice(1)));
  const fbAttr = fallbackHtml ? ` data-fb-html="${esc(fallbackHtml)}"` : "";
  const clsAttr = cls ? ` class="${esc(cls)}"` : "";
  return `<img${clsAttr} src="${esc(first)}" alt="${esc(alt)}" loading="${lazy ? "lazy" : "eager"}" decoding="async" data-fallbacks="${restJson}"${fbAttr} />`;
}

// Global capture listener for `<img data-fallbacks="...">` so we never need inline `onerror`.
let fallbackListenerInstalled = false;
export function installFallbackImageHandler() {
  if (fallbackListenerInstalled) return;
  fallbackListenerInstalled = true;
  document.addEventListener(
    "error",
    (ev) => {
      const img = ev.target;
      if (!img || img.tagName !== "IMG") return;
      const raw = img.getAttribute("data-fallbacks");
      if (raw === null) return;
      let rest = [];
      try {
        rest = JSON.parse(raw);
      } catch (_) {
        rest = [];
      }
      if (Array.isArray(rest) && rest.length > 0) {
        const next = rest.shift();
        img.setAttribute("data-fallbacks", JSON.stringify(rest));
        img.src = next;
      } else {
        const fbHtml = img.getAttribute("data-fb-html") || "";
        if (fbHtml) {
          const tpl = document.createElement("template");
          tpl.innerHTML = fbHtml;
          img.replaceWith(tpl.content);
        } else {
          img.remove();
        }
      }
    },
    true
  );
}

export function posterCardHtml(item, idxKey = "") {
  const m = item.media || item;
  const posters = item.posters || [m.poster, m.background].filter(Boolean);
  const fraction = typeof item.fraction === "number" ? item.fraction : 0;
  const done = Boolean(m.watched);
  const key = esc(idxKey || mediaKey(m));
  const payload = esc(JSON.stringify(m));
  return `<button type="button" class="card" data-open-media="${payload}" data-media-key="${key}" aria-label="Open ${esc(m.name)}">
    <div class="card-art tall">
      ${fallbackImgHtml(posters, {
        lazy: true,
        fallbackHtml: `<span class="initial display">${esc(m.name)}</span>`,
      })}
      ${done ? `<span class="watched" aria-label="Watched"><svg class="icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></span>` : ""}
      ${fraction > 0 && !done ? `<div class="card-progress"><div style="width:${(fraction * 100).toFixed(1)}%"></div></div>` : ""}
    </div>
  </button>`;
}
