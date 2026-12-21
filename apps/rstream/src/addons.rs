//! User-managed Stremio add-ons: ZERO bundled or auto-installed add-ons.
//! Every add-on is installed explicitly by the user via manifest URL (`https://` or `stremio://`),
//! every add-on is removable, and manifest URLs stay private inside `core.sqlite3` / `addons.json`
//! (never logged, never echoed in errors, and never sent to the frontend UI except as an opaque index/id).

use crate::backend::{self, exec, s};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};

/// Opened in the browser by "Get a TMDB key".
pub const TMDB_KEY_PAGE: &str = "https://www.themoviedb.org/settings/api";

// ---------------------------------------------------------------- languages

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Language {
    pub key: &'static str,
    pub label: &'static str,
    pub flag: &'static str,
    #[serde(skip)]
    tags: &'static [&'static str],
    pub codes: &'static [&'static str],
}

impl Language {
    pub fn matches(&self, label: &str) -> bool {
        label.lines().any(|line| {
            let audio = line.find("Subs").map_or(line, |i| &line[..i]);
            if audio.contains(self.flag) {
                return true;
            }
            let words: Vec<&str> = line
                .split(|c: char| !c.is_alphanumeric())
                .filter(|w| !w.is_empty())
                .collect();
            words.iter().enumerate().any(|(i, w)| {
                self.tags.iter().any(|t| w.eq_ignore_ascii_case(t))
                    && !(i > 0
                        && ["sub", "subs", "subbed", "subtitles"]
                            .iter()
                            .any(|s| words[i - 1].eq_ignore_ascii_case(s)))
            })
        })
    }
}

macro_rules! lang {
    ($key:expr, $label:expr, $flag:expr, [$($tag:expr),*], [$($code:expr),*]) => {
        Language { key: $key, label: $label, flag: $flag, tags: &[$($tag),*], codes: &[$($code),*] }
    };
}

pub const LANGUAGES: &[Language] = &[
    lang!("english", "English", "🇬🇧", ["ENG", "ENGLISH"], ["en", "eng"]),
    lang!("italian", "Italian", "🇮🇹", ["ITA", "ITALIAN", "ITALIANO"], ["it", "ita"]),
    lang!("spanish", "Spanish", "🇪🇸", ["SPA", "ESP", "SPANISH", "CASTELLANO", "ESPANOL"], ["es", "spa"]),
    lang!("latino", "Latino", "🇲🇽", ["LATINO", "LAT"], ["es-419", "es-mx", "es", "spa"]),
    lang!("french", "French", "🇫🇷", ["FRE", "FRA", "FRENCH", "VFF", "VF", "TRUEFRENCH"], ["fr", "fre", "fra"]),
    lang!("german", "German", "🇩🇪", ["GER", "DEU", "GERMAN"], ["de", "ger", "deu"]),
    lang!("portuguese", "Portuguese", "🇵🇹", ["POR", "PORTUGUESE", "DUBLADO"], ["pt", "por", "pt-br", "pob"]),
    lang!("dutch", "Dutch", "🇳🇱", ["DUT", "NLD", "DUTCH"], ["nl", "dut", "nld"]),
    lang!("polish", "Polish", "🇵🇱", ["POL", "POLISH", "PL"], ["pl", "pol"]),
    lang!("russian", "Russian", "🇷🇺", ["RUS", "RUSSIAN"], ["ru", "rus"]),
    lang!("ukrainian", "Ukrainian", "🇺🇦", ["UKR", "UKRAINIAN"], ["uk", "ukr"]),
    lang!("turkish", "Turkish", "🇹🇷", ["TUR", "TURKISH"], ["tr", "tur"]),
    lang!("greek", "Greek", "🇬🇷", ["GRE", "GREEK"], ["el", "gre", "ell"]),
    lang!("swedish", "Swedish", "🇸🇪", ["SWE", "SWEDISH"], ["sv", "swe"]),
    lang!("danish", "Danish", "🇩🇰", ["DAN", "DANISH"], ["da", "dan"]),
    lang!("norwegian", "Norwegian", "🇳🇴", ["NOR", "NORWEGIAN"], ["no", "nor", "nob", "nb"]),
    lang!("finnish", "Finnish", "🇫🇮", ["FIN", "FINNISH"], ["fi", "fin"]),
    lang!("czech", "Czech", "🇨🇿", ["CZE", "CES", "CZECH"], ["cs", "cze", "ces"]),
    lang!("hungarian", "Hungarian", "🇭🇺", ["HUN", "HUNGARIAN"], ["hu", "hun"]),
    lang!("romanian", "Romanian", "🇷🇴", ["ROM", "RON", "ROMANIAN"], ["ro", "rum", "ron"]),
    lang!("arabic", "Arabic", "🇸🇦", ["ARA", "ARABIC"], ["ar", "ara"]),
    lang!("hebrew", "Hebrew", "🇮🇱", ["HEB", "HEBREW"], ["he", "heb"]),
    lang!("hindi", "Hindi", "🇮🇳", ["HIN", "HINDI"], ["hi", "hin"]),
    lang!("japanese", "Japanese", "🇯🇵", ["JAP", "JPN", "JAPANESE"], ["ja", "jpn"]),
    lang!("korean", "Korean", "🇰🇷", ["KOR", "KOREAN"], ["ko", "kor"]),
    lang!("chinese", "Chinese", "🇨🇳", ["CHI", "CHN", "CHINESE", "MANDARIN"], ["zh", "chi", "zho"]),
];

pub fn language(key: &str) -> Option<&'static Language> {
    LANGUAGES.iter().find(|l| l.key == key)
}

fn host_of(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .unwrap_or_default()
}

fn opaque_handle(url: &str) -> String {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    url.hash(&mut h);
    format!("addon-{:016x}", h.finish())
}

// ---------------------------------------------------------------- local seen-version store

#[derive(Default)]
struct Store {
    seen: HashMap<String, String>,
}

fn store_path() -> std::path::PathBuf {
    backend::backend_data_dir().join("addons.json")
}

fn load_from(path: &std::path::Path) -> Store {
    let v: Value = std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let seen = v["seen"]
        .as_object()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(k, v)| v.as_str().map(|v| (k, v.to_owned())))
        .collect();
    Store { seen }
}

fn save_to(path: &std::path::Path, store: &Store) {
    let v = json!({ "seen": store.seen });
    let _ = backend::write_private_file(path, v.to_string().as_bytes());
}

fn load() -> Store {
    load_from(&store_path())
}

fn save(store: &Store) {
    save_to(&store_path(), store)
}

async fn installed() -> Vec<Value> {
    exec(json!({ "op": "addons" }))
        .await
        .ok()
        .and_then(|v| v["addons"].as_array().cloned())
        .unwrap_or_default()
}

// ---------------------------------------------------------------- status for Settings

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Row {
    /// Opaque handle so manifest URLs never need to be displayed or echoed in the DOM.
    pub handle: String,
    pub name: String,
    pub version: String,
    pub update: Option<String>,
    pub offers: String,
    pub removable: bool,
    #[serde(skip)]
    url: String,
}

impl Row {
    pub fn removable(&self) -> bool {
        true
    }
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
pub struct Overview {
    pub others: Vec<Row>,
    pub updates: usize,
}

fn parse_ver(version: &str) -> Vec<u64> {
    let v = version.trim().trim_start_matches('v');
    let end = v
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(v.len());
    v[..end].split('.').map_while(|p| p.parse().ok()).collect()
}

pub fn newer(latest: &str, current: &str) -> bool {
    let (a, b) = (parse_ver(latest), parse_ver(current));
    !a.is_empty() && a > b
}

fn seen_key(addon: &Value) -> String {
    format!("{}@{}", s(addon, "id"), host_of(&s(addon, "manifest_url")))
}

pub async fn overview() -> Overview {
    let addons = installed().await;
    let mut store = load();
    let mut changed = false;
    let mut rows = Vec::new();
    for a in &addons {
        let version = s(a, "version");
        let key = seen_key(a);
        let update = match store.seen.get(&key) {
            Some(seen) if newer(&version, seen) => Some(version.clone()),
            Some(_) => None,
            None => {
                store.seen.insert(key, version.clone());
                changed = true;
                None
            }
        };
        let url = s(a, "manifest_url");
        let offers = a["resources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|r| {
                r.as_str()
                    .map(str::to_owned)
                    .or_else(|| r["name"].as_str().map(str::to_owned))
            })
            .collect::<Vec<_>>()
            .join(", ");
        rows.push(Row {
            handle: opaque_handle(&url),
            name: s(a, "name"),
            version,
            update,
            offers,
            removable: true,
            url,
        });
    }
    if changed {
        save(&store);
    }
    let updates = rows.iter().filter(|r| r.update.is_some()).count();
    Overview {
        others: rows,
        updates,
    }
}

pub async fn check_updates() -> usize {
    check().await.0
}

pub async fn check() -> (usize, String) {
    let refreshed = exec(json!({ "op": "refresh_addons" })).await.ok();
    let unreachable: Vec<String> = refreshed
        .iter()
        .flat_map(|v| v["results"].as_array().cloned().unwrap_or_default())
        .filter(|r| r.get("error").is_some())
        .map(|r| s(&r["addon"], "name"))
        .collect();
    let ov = overview().await;
    let total = ov.others.len();
    if total == 0 {
        return (0, "No add-ons installed yet.".to_owned());
    }
    let mut note = match ov.updates {
        0 => format!("All {total} add-on(s) are on their latest version."),
        1 => "1 update available: tap Update on it.".to_owned(),
        n => format!("{n} updates available: tap Update on each."),
    };
    if !unreachable.is_empty() {
        note.push_str(&format!(" Couldn't reach {}.", unreachable.join(", ")));
    }
    (ov.updates, note)
}

fn mark_seen(store: &mut Store, addon: &Value) {
    store.seen.insert(seen_key(addon), s(addon, "version"));
}

static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn normalize_custom_addon_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "Paste a Stremio add-on manifest URL.");
    let normalized = if trimmed
        .as_bytes()
        .get(..10)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"stremio://"))
    {
        format!("https://{}", &trimmed[10..])
    } else {
        trimmed.to_owned()
    };
    let mut parsed = url::Url::parse(&normalized)
        .map_err(|_| anyhow::anyhow!("That doesn't look like a valid add-on URL."))?;
    let host = parsed.host_str().unwrap_or_default();
    let is_local = matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]");
    ensure!(
        parsed.scheme() == "https" || (parsed.scheme() == "http" && is_local),
        "Add-on links must start with https:// (or stremio://)."
    );
    if !parsed.path().ends_with("/manifest.json") {
        let base = parsed.path().trim_end_matches('/');
        parsed.set_path(&format!("{base}/manifest.json"));
    }
    Ok(parsed.into())
}

pub async fn install_custom(raw: String) -> Result<String> {
    let url = normalize_custom_addon_url(&raw)?;
    let _one = CHANGING.lock().await;
    let addon = exec(json!({ "op": "install_addon", "url": url }))
        .await
        .map_err(|_| {
            anyhow::anyhow!("That add-on couldn't be installed. Check the link and your connection.")
        })?;
    let mut store = load();
    mark_seen(&mut store, &addon);
    save(&store);
    backend::forget_sources();
    let name = s(&addon, "name");
    Ok(if name.is_empty() {
        "Custom add-on".into()
    } else {
        name
    })
}

pub async fn remove_by_handle(handle: &str) -> Result<()> {
    let ov = overview().await;
    let row = ov
        .others
        .into_iter()
        .find(|r| r.handle == handle)
        .ok_or_else(|| anyhow::anyhow!("Add-on is not installed."))?;
    let _one = CHANGING.lock().await;
    exec(json!({ "op": "remove_addon", "url": row.url })).await?;
    backend::forget_sources();
    Ok(())
}

pub async fn update_by_handle(handle: &str) -> Result<()> {
    let ov = overview().await;
    let row = ov
        .others
        .into_iter()
        .find(|r| r.handle == handle)
        .ok_or_else(|| anyhow::anyhow!("Add-on is not installed."))?;
    let _one = CHANGING.lock().await;
    let addon = exec(json!({ "op": "install_addon", "url": row.url })).await?;
    let mut store = load();
    mark_seen(&mut store, &addon);
    save(&store);
    backend::forget_sources();
    Ok(())
}

/// At start: never auto-installs any bundled add-ons; only checks updates for user-installed add-ons.
pub async fn startup() -> usize {
    let addons = installed().await;
    if addons.is_empty() {
        return 0;
    }
    check_updates().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_installed_rows_are_removable() {
        let row = Row {
            handle: opaque_handle("https://example.com/manifest.json"),
            name: "Example".into(),
            version: "1.0.0".into(),
            update: None,
            offers: "catalog, meta, stream".into(),
            removable: true,
            url: "https://example.com/manifest.json".into(),
        };
        assert!(row.removable());
    }

    #[test]
    fn languages_match_flags_and_release_tags() {
        let it = language("italian").unwrap();
        assert!(it.matches("Sample Film 2010 2160p\n🇬🇧 / 🇮🇹"));
        assert!(it.matches("Sample.Film.2010.BDRemux.Ita.Eng.x265"));
        assert!(!it.matches("Sample.Film.2010.2160p.WEB-DL.Italic.Subs"));
        assert!(!it.matches("Sample Film 2010 2160p 🇬🇧"));
        assert!(!it.matches("Film.2160p\n💾 79 GiB\n🇬🇧 / 🇯🇵 Subs / 🇬🇧 / 🇮🇹"));
        assert!(!it.matches("Film 2010 AC3 5.1 ENG 2160p sub ITA"));
        assert!(it.matches("Film (2010) AC3 5.1 ITA.ENG 2160p H265 sub NUita.eng"));
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(newer("0.0.16", "0.0.15"));
        assert!(newer("2.40.0", "2.38.1"));
        assert!(!newer("2.38.1", "2.38.1"));
        assert!(!newer("1.9", "1.10"));
    }

    #[test]
    fn normalizes_and_validates_custom_addon_urls() {
        assert_eq!(
            normalize_custom_addon_url("stremio://example.com/cfg").unwrap(),
            "https://example.com/cfg/manifest.json"
        );
        assert_eq!(
            normalize_custom_addon_url("STREMIO://example.com/cfg?token=abc&lang=en").unwrap(),
            "https://example.com/cfg/manifest.json?token=abc&lang=en"
        );
        assert_eq!(
            normalize_custom_addon_url("https://example.com/?key=1").unwrap(),
            "https://example.com/manifest.json?key=1"
        );
        assert_eq!(
            normalize_custom_addon_url("http://127.0.0.1:7000/").unwrap(),
            "http://127.0.0.1:7000/manifest.json"
        );
        assert!(normalize_custom_addon_url("http://remote.example.com/manifest.json").is_err());
        assert!(normalize_custom_addon_url("not-a-url").is_err());
    }
}
