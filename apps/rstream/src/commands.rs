//! Tauri v2 IPC command layer and reactive playback / download / settings orchestrator.
//! Streams live `libmpv` state and playback lifecycle events (`player-state`, `player-status`,
//! `history-updated`) to the vanilla JS frontend while keeping all Stremio manifest URLs,
//! stream URLs, request headers, and Rclone credentials inside Rust memory.

use crate::{
    addons, backend, display,
    engine::{Finish, Fit, Live, Segment, State},
    player::{self, Facts, PlayRequest, PlayerEvent},
    player_rules,
};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tauri::Emitter;

static PLAY_TICKET: AtomicU64 = AtomicU64::new(1);
static ACTIVE_LIVE: Mutex<Option<Arc<Live>>> = Mutex::new(None);
static LAST_PLAYER_STATUS: Mutex<Option<PlayerStatusEvent>> = Mutex::new(None);
static SOURCES_CACHE: OnceLock<Mutex<HashMap<String, Vec<backend::Source>>>> = OnceLock::new();

fn sources_map() -> &'static Mutex<HashMap<String, Vec<backend::Source>>> {
    SOURCES_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_sources(kind: &str, video_id: &str, list: Vec<backend::Source>) {
    if let Ok(mut map) = sources_map().lock() {
        if map.len() > 32 {
            map.clear();
        }
        map.insert(format!("{kind}|{video_id}"), list);
    }
}

fn get_cached_source(kind: &str, video_id: &str, index: usize) -> Option<backend::Source> {
    sources_map()
        .lock()
        .ok()?
        .get(&format!("{kind}|{video_id}"))?
        .get(index)
        .cloned()
}

fn bump_ticket() -> u64 {
    PLAY_TICKET.fetch_add(1, Ordering::SeqCst) + 1
}

fn still_wanted(ticket: u64) -> bool {
    PLAY_TICKET.load(Ordering::SeqCst) == ticket
}

#[derive(Clone, Debug, Serialize)]
pub struct PlayerStatusEvent {
    pub kind: String, // "idle" | "finding" | "connecting" | "opening" | "playing" | "failed"
    pub active: bool, // true when player screen should be mounted
    pub title: String,
    pub subtitle: String,
    pub has_next: bool,
    pub next_label: Option<String>,
    pub codec: String,
    pub hardware: Option<String>,
    pub facts: Facts,
    pub error: Option<String>,
    pub media_key: Option<String>,
    pub video_id: Option<String>,
}

impl Default for PlayerStatusEvent {
    fn default() -> Self {
        Self {
            kind: "idle".into(),
            active: false,
            title: String::new(),
            subtitle: String::new(),
            has_next: false,
            next_label: None,
            codec: String::new(),
            hardware: None,
            facts: Facts::default(),
            error: None,
            media_key: None,
            video_id: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct PlayerStatePayload {
    pub state: State,
    pub hardware: Option<String>,
    pub facts: Facts,
    pub skip_offer: Option<Segment>,
    pub up_next_due: bool,
    pub title: String,
    pub subtitle: String,
    pub has_next: bool,
    pub next_label: Option<String>,
}

fn emit_status(ev: PlayerStatusEvent) {
    if let Ok(mut g) = LAST_PLAYER_STATUS.lock() {
        *g = Some(ev.clone());
    }
    if let Some(app) = crate::video::app_handle() {
        let _ = app.emit("player-status", ev);
    }
}

fn emit_history_updated() {
    if let Some(app) = crate::video::app_handle() {
        let _ = app.emit("history-updated", json!({ "ts": backend::now_secs() }));
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SourceDto {
    pub index: usize,
    pub addon: String,
    pub name: String,
    pub description: String,
    pub filename: String,
    pub label_line: String,
    pub size: Option<String>,
    pub size_bytes: Option<u64>,
    pub pack: bool,
    pub quality: Option<String>,
    pub hdr: Option<String>,
    pub kind: String, // "direct" | "torrent" | "external"
    pub playable: bool,
    pub unplayable_reason: Option<String>,
    pub seeders: Option<u32>,
    pub binge_group: Option<String>,
    pub indexer: Option<String>,
    pub release_group: Option<String>,
    pub codec: Option<String>,
    pub audio_tag: Option<String>,
    pub off_title: bool,
    pub saved_kind: Option<String>, // None | Some("local") | Some("cloud")
    pub saved_remote: Option<String>,
}

fn to_source_dto(index: usize, s: &backend::Source) -> SourceDto {
    let (kind_str, playable, why) = match s.kind {
        backend::SourceKind::Direct => ("direct".to_owned(), true, None),
        backend::SourceKind::Torrent if s.info_hash.is_some() => ("torrent".to_owned(), true, None),
        backend::SourceKind::Torrent => (
            "torrent".to_owned(),
            false,
            Some("Torrent source has no infoHash".to_owned()),
        ),
        backend::SourceKind::External => (
            "external".to_owned(),
            false,
            Some("External browser links cannot play inside RStream".to_owned()),
        ),
    };
    let label_line = if !s.filename.is_empty() {
        s.filename.clone()
    } else {
        s.description.lines().next().unwrap_or(&s.name).to_owned()
    };
    let (saved_kind, saved_remote) = match &s.saved {
        Some(sv) => match &sv.remote {
            Some(r) => (Some("cloud".to_owned()), Some(r.clone())),
            None => (Some("local".to_owned()), None),
        },
        None => (None, None),
    };
    SourceDto {
        index,
        addon: s.addon.clone(),
        name: s.name.clone(),
        description: s.description.clone(),
        filename: s.filename.clone(),
        label_line,
        size: s.size.clone(),
        size_bytes: s.size_bytes,
        pack: s.pack,
        quality: s.quality.map(str::to_owned),
        hdr: s.hdr.map(str::to_owned),
        kind: kind_str,
        playable,
        unplayable_reason: why,
        seeders: s.seeders,
        binge_group: s.binge_group.clone(),
        indexer: s.indexer.clone(),
        release_group: backend::release_group_of(s),
        codec: backend::codec_label(&s.label).map(str::to_owned),
        audio_tag: backend::audio_tag_of(s),
        off_title: s.off_title,
        saved_kind,
        saved_remote,
    }
}

fn next_episode_in_list(list: &[backend::Episode], current_video_id: &str) -> Option<backend::Episode> {
    let pos = list.iter().position(|e| e.id == current_video_id)?;
    list.iter()
        .skip(pos + 1)
        .find(|e| e.season > 0 && e.number > 0)
        .cloned()
}

fn partition_fallback_sources(
    rest: Vec<backend::Source>,
    language: bool,
) -> ((Vec<backend::Source>, Vec<backend::Source>), Vec<backend::Source>) {
    let (direct, torrents): (Vec<backend::Source>, Vec<backend::Source>) = rest
        .into_iter()
        .filter(|s| {
            s.kind == backend::SourceKind::Direct
                || (s.kind == backend::SourceKind::Torrent && s.info_hash.is_some())
        })
        .partition(|s| s.kind == backend::SourceKind::Direct);
    let direct_groups = direct
        .into_iter()
        .partition(|s| language && backend::claims_language(s));
    let (mut claimed_torrents, other_torrents): (Vec<backend::Source>, Vec<backend::Source>) =
        torrents
            .into_iter()
            .partition(|s| language && backend::claims_language(s));
    claimed_torrents.extend(other_torrents);
    (direct_groups, claimed_torrents)
}

type NextCallback = Arc<dyn Fn() + Send + Sync>;
type AnotherCallback = Arc<dyn Fn(i64, bool) + Send + Sync>;

fn launch_play_request(
    req: PlayRequest,
    on_next: Option<NextCallback>,
    on_another: Option<AnotherCallback>,
) {
    let title = req.title.clone();
    let subtitle = req.subtitle.clone();
    let has_next = req.has_next;
    let next_label = req.next_label.clone();
    let media_key = req.record.as_ref().map(|(m, _)| m.key());
    let video_id = req
        .record
        .as_ref()
        .map(|(m, v)| v.clone().unwrap_or_else(|| m.id.clone()));
    let episode_id_for_skips = req.record.as_ref().and_then(|(_, v)| v.clone());
    let next_prefetch = req.next_video.clone();
    let language_check = req.language_check;
    let mut torrent_lease = req.torrent_lease.clone();

    emit_status(PlayerStatusEvent {
        kind: "opening".into(),
        active: true,
        title: title.clone(),
        subtitle: subtitle.clone(),
        has_next,
        next_label: next_label.clone(),
        media_key: media_key.clone(),
        video_id: video_id.clone(),
        ..Default::default()
    });

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<PlayerEvent>();
    let _handle = player::play(req, tx);

    backend::spawn_bg(async move {
        let mut session_id: Option<usize> = None;
        let mut owned_live: Option<Arc<Live>> = None;

        while let Some(ev) = rx.recv().await {
            match ev {
                PlayerEvent::Attached(live_ref) => {
                    let live = live_ref.0;
                    let sid = Arc::as_ptr(&live) as usize;
                    session_id = Some(sid);
                    owned_live = Some(live.clone());
                    if let Ok(mut g) = ACTIVE_LIVE.lock() {
                        *g = Some(live.clone());
                    }
                    crate::video::attach(&live, sid);

                    // Spawn state follower task for this live session.
                    let state_live = live.clone();
                    let st_title = title.clone();
                    let st_sub = subtitle.clone();
                    let st_next_lbl = next_label.clone();
                    let ep_skip = episode_id_for_skips.clone();
                    let next_pf = next_prefetch.clone();
                    let mkey_pref = media_key.clone();
                    let vid_sub = video_id.clone();
                    let kind_sub = state_live.request.record.as_ref().map(|(m, _)| m.kind.clone());

                    tokio::spawn(async move {
                        let mut watch_rx = state_live.subscribe();
                        let mut looked_up_skips = false;
                        let mut prefetched_next = false;
                        let mut fallback_applied = false;
                        let dev_pause = matches!(
                            std::env::var("RSTREAM_DEV_PLAYER_PAUSED").ok().as_deref(),
                            Some("1" | "true" | "yes")
                        );
                        let mut dev_paused = false;

                        loop {
                            let s = watch_rx.borrow_and_update().clone();
                            let skips = s.skips();
                            let skip_offer = player_rules::offer(&skips, s.position, has_next);
                            let up_next_due = player_rules::up_next_due(
                                s.position,
                                s.duration,
                                s.ended,
                                &skips,
                                has_next,
                                false,
                            );

                            if let Some(app) = crate::video::app_handle() {
                                let hardware = crate::engine::hardware(&s);
                                let facts = crate::engine::facts(&state_live, &s);
                                let _ = app.emit(
                                    "player-state",
                                    PlayerStatePayload {
                                        state: s.clone(),
                                        hardware,
                                        facts,
                                        skip_offer,
                                        up_next_due,
                                        title: st_title.clone(),
                                        subtitle: st_sub.clone(),
                                        has_next,
                                        next_label: st_next_lbl.clone(),
                                    },
                                );
                            }

                            if dev_pause && !dev_paused && s.loaded && s.width > 0 {
                                dev_paused = true;
                                let l = state_live.clone();
                                tokio::spawn(async move {
                                    tokio::time::sleep(std::time::Duration::from_millis(180)).await;
                                    l.set_paused(true);
                                });
                            }

                            if !looked_up_skips && s.duration > 0.0 {
                                if let Some(ep_vid) = ep_skip.clone() {
                                    looked_up_skips = true;
                                    let l = state_live.clone();
                                    let dur = s.duration;
                                    tokio::spawn(async move {
                                        let segs = backend::online_segments(&ep_vid, dur).await;
                                        l.set_online_segments(segs);
                                    });
                                }
                            }

                            if !prefetched_next && s.duration > 60.0 && (s.position >= s.duration * 0.75 || s.duration - s.position <= 180.0) {
                                if let Some((nk, nid)) = next_pf.as_ref() {
                                    prefetched_next = true;
                                    backend::prefetch_sources(nk, nid);
                                }
                            }

                            if s.loaded && !fallback_applied {
                                fallback_applied = true;
                                let pref = mkey_pref.as_deref().and_then(backend::load_track_pref);
                                let global_lang = backend::stream_language();
                                let (audio_id, sub_fb) = player_rules::fallback_with_pref(
                                    &s.tracks,
                                    global_lang.as_deref(),
                                    pref.as_ref(),
                                );
                                if let Some(aid) = audio_id {
                                    state_live.select(true, Some(aid));
                                }
                                let mut chosen_primary_sid = s.tracks.iter().find(|t| !t.audio && t.selected && !t.secondary).map(|t| t.id);
                                match sub_fb {
                                    player_rules::Fallback::Nothing => {}
                                    player_rules::Fallback::Off(_) => {
                                        chosen_primary_sid = None;
                                        state_live.select(false, None);
                                    }
                                    player_rules::Fallback::Embedded(sid) => {
                                        if language_check && pref.is_none() {
                                            state_live.finish(Finish::OtherLanguage);
                                        } else {
                                            chosen_primary_sid = Some(sid);
                                            state_live.select(false, Some(sid));
                                        }
                                    }
                                    player_rules::Fallback::Download => {
                                        if language_check && pref.is_none() {
                                            state_live.finish(Finish::OtherLanguage);
                                        } else if let (Some(k), Some(v), Some(want)) = (
                                            kind_sub.clone(),
                                            vid_sub.clone(),
                                            pref.as_ref()
                                                .and_then(|p| p.sub_lang.clone())
                                                .or(global_lang.clone()),
                                        ) {
                                            let want2 = pref.as_ref().and_then(|p| p.secondary_sub_lang.clone());
                                            let l = state_live.clone();
                                            tokio::spawn(async move {
                                                if let Ok(list) = backend::online_subtitles(&k, &v).await {
                                                    let ranked = backend::rank_subtitles(list.clone(), Some(&want));
                                                    if let Some(first) = ranked.first() {
                                                        if backend::track_in_language(&first.code, &want) || first.code.eq_ignore_ascii_case(&want) {
                                                            let path = backend::fetch_subtitle(&first.url).await;
                                                            if !path.is_empty() {
                                                                let (ul, lbl, cd) = (l.clone(), first.language.clone(), first.code.clone());
                                                                let _ = tokio::task::spawn_blocking(move || {
                                                                    let _ = ul.add_subtitle(&path, &lbl, &cd);
                                                                }).await;
                                                            }
                                                        }
                                                    }
                                                    if let Some(w2) = want2 {
                                                        let ranked2 = backend::rank_subtitles(list, Some(&w2));
                                                        if let Some(sec) = ranked2.first() {
                                                            if backend::track_in_language(&sec.code, &w2) || sec.code.eq_ignore_ascii_case(&w2) {
                                                                let path2 = backend::fetch_subtitle(&sec.url).await;
                                                                if !path2.is_empty() {
                                                                    let (ul, lbl, cd) = (l.clone(), sec.language.clone(), sec.code.clone());
                                                                    let _ = tokio::task::spawn_blocking(move || {
                                                                        let _ = ul.add_subtitle(&path2, &lbl, &cd);
                                                                    }).await;
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            });
                                        }
                                    }
                                }
                                if !matches!(sub_fb, player_rules::Fallback::Download) {
                                    match player_rules::secondary_fallback(&s.tracks, chosen_primary_sid, pref.as_ref()) {
                                        Some(player_rules::Fallback::Embedded(sid2)) => {
                                            state_live.select_secondary_subtitle(Some(sid2));
                                        }
                                        Some(player_rules::Fallback::Download) => {
                                            if let (Some(k), Some(v), Some(w2)) = (
                                                kind_sub.clone(),
                                                vid_sub.clone(),
                                                pref.as_ref().and_then(|p| p.secondary_sub_lang.clone()),
                                            ) {
                                                let l = state_live.clone();
                                                tokio::spawn(async move {
                                                    if let Ok(list) = backend::online_subtitles(&k, &v).await {
                                                        let ranked = backend::rank_subtitles(list, Some(&w2));
                                                        if let Some(sec) = ranked.first() {
                                                            if backend::track_in_language(&sec.code, &w2) || sec.code.eq_ignore_ascii_case(&w2) {
                                                                let path = backend::fetch_subtitle(&sec.url).await;
                                                                if !path.is_empty() {
                                                                    let (ul, lbl, cd) = (l.clone(), sec.language.clone(), sec.code.clone());
                                                                    let _ = tokio::task::spawn_blocking(move || {
                                                                        let _ = ul.add_subtitle(&path, &lbl, &cd);
                                                                    }).await;
                                                                }
                                                            }
                                                        }
                                                    }
                                                });
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                            }

                            if watch_rx.changed().await.is_err() {
                                break;
                            }
                        }
                    });
                }
                PlayerEvent::Started {
                    decoder,
                    codec,
                    facts,
                } => {
                    emit_status(PlayerStatusEvent {
                        kind: "playing".into(),
                        active: true,
                        title: title.clone(),
                        subtitle: subtitle.clone(),
                        has_next,
                        next_label: next_label.clone(),
                        codec,
                        hardware: decoder,
                        facts,
                        error: None,
                        media_key: media_key.clone(),
                        video_id: video_id.clone(),
                    });
                }
                PlayerEvent::Failed(error) => {
                    if let Some(sid) = session_id.take() {
                        crate::video::detach(sid);
                    }
                    if let Some(ref mine) = owned_live {
                        if let Ok(mut g) = ACTIVE_LIVE.lock() {
                            if g.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, mine)) {
                                *g = None;
                            }
                        }
                    }
                    if let Some(lid) = torrent_lease.take() {
                        backend::stop_torrent_lease_wait(lid).await;
                    }
                    emit_status(PlayerStatusEvent {
                        kind: "failed".into(),
                        active: false,
                        title: title.clone(),
                        error: Some(error),
                        ..Default::default()
                    });
                    break;
                }
                PlayerEvent::Finished {
                    next,
                    another,
                    language,
                    position_ms,
                    ..
                } => {
                    if let Some(sid) = session_id.take() {
                        crate::video::detach(sid);
                    }
                    if let Some(ref mine) = owned_live {
                        if let Ok(mut g) = ACTIVE_LIVE.lock() {
                            if g.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, mine)) {
                                *g = None;
                            }
                        }
                    }
                    if let Some(lid) = torrent_lease.take() {
                        backend::stop_torrent_lease_wait(lid).await;
                    }
                    backend::flush_progress().await;
                    emit_history_updated();

                    if next {
                        if let Some(cb) = &on_next {
                            cb();
                            break;
                        }
                    }
                    if another {
                        if let Some(cb) = &on_another {
                            cb(position_ms, language);
                            break;
                        }
                    }
                    emit_status(PlayerStatusEvent::default());
                    break;
                }
            }
        }
    });
}

fn episode_target_for(
    media: &backend::Media,
    video_id: &str,
    episodes: &[backend::Episode],
) -> Option<backend::EpisodeTarget> {
    if backend::is_film_kind(&media.kind) {
        return None;
    }
    if !episodes.is_empty() {
        if let Some(t) = backend::EpisodeTarget::from_episodes(video_id, episodes) {
            return Some(t);
        }
    }
    if let Some(cached) = backend::cached_title_meta(media) {
        if let Some(t) = backend::EpisodeTarget::from_episodes(video_id, &cached.episodes) {
            return Some(t);
        }
    }
    backend::EpisodeTarget::from_video(video_id, None)
}

#[allow(clippy::too_many_arguments)]
fn start_source_chain(
    ticket: u64,
    media: backend::Media,
    video_id: String,
    ep_label: Option<String>,
    ep_target: Option<backend::EpisodeTarget>,
    full_title: String,
    src: backend::Source,
    pack: Option<usize>,
    next: Option<(String, Option<String>)>,
    mut rest: Vec<backend::Source>,
    at_ms: Option<i64>,
    checks: usize,
) {
    if !still_wanted(ticket) {
        return;
    }
    if src.kind == backend::SourceKind::External {
        emit_status(PlayerStatusEvent {
            kind: "failed".into(),
            active: false,
            title: full_title,
            error: Some("External browser links cannot play inside RStream.".into()),
            ..Default::default()
        });
        return;
    }

    let is_film = backend::is_film_kind(&media.kind);
    let next_lock = if !is_film {
        let lock = backend::StreamMatcherLock::from_source_for_episode(
            &src,
            pack,
            ep_target.and_then(|t| t.season),
        );
        backend::save_binge_lock(&media, &lock);
        Some(lock)
    } else {
        None
    };

    let resume = at_ms.unwrap_or_else(|| {
        if backend::in_progress(&media)
            && (media.last_video_id.as_deref() == Some(video_id.as_str()) || is_film)
        {
            media.position_ms
        } else {
            0
        }
    });

    let sub_parts: Vec<String> = [
        (video_id != media.id)
            .then(|| ep_label.clone().or_else(|| backend::episode_label(&video_id)))
            .flatten(),
        src.quality.map(str::to_owned),
        src.hdr.map(str::to_owned),
    ]
    .into_iter()
    .flatten()
    .collect();
    let subtitle = sub_parts.join(" · ");
    let next_label = next.as_ref().and_then(|(_, l)| l.clone());
    let next_video = next.as_ref().map(|(id, _)| (media.kind.clone(), id.clone()));
    let language_check = checks > 0 && !rest.is_empty();

    let (m_fb, v_fb, el_fb, t_fb, n_fb, r_fb) = (
        media.clone(),
        video_id.clone(),
        ep_label.clone(),
        full_title.clone(),
        next.clone(),
        rest.clone(),
    );
    let another_cb: AnotherCallback = Arc::new(move |pos_ms: i64, lang_mismatch: bool| {
        let left = if lang_mismatch {
            checks.saturating_sub(1)
        } else {
            checks
        };
        let ((claimed_direct, other_direct), torrents) =
            partition_fallback_sources(r_fb.clone(), lang_mismatch);
        let mut pool = claimed_direct;
        pool.extend(other_direct);
        let m2 = m_fb.clone();
        let v2 = v_fb.clone();
        let el2 = el_fb.clone();
        let t2 = t_fb.clone();
        let n2 = n_fb.clone();
        let tk = bump_ticket();
        backend::spawn_bg(async move {
            let mut pick = backend::pick_source(pool, pack).await;
            let mut remaining = pick.rest;
            remaining.extend(torrents);
            if pick.best.is_none() && !remaining.is_empty() {
                pick.best = Some(remaining.remove(0));
            }
            if !still_wanted(tk) {
                return;
            }
            match pick.best {
                Some(chosen) => start_source_chain(
                    tk,
                    m2,
                    v2,
                    el2,
                    ep_target,
                    t2,
                    chosen,
                    pack,
                    n2,
                    remaining,
                    Some(pos_ms.max(resume)),
                    left,
                ),
                None => emit_status(PlayerStatusEvent {
                    kind: "failed".into(),
                    active: false,
                    title: t2,
                    error: Some("Every source for this video failed to open.".into()),
                    ..Default::default()
                }),
            }
        });
    });

    let next_cb: Option<NextCallback> = next.clone().map(|(nid, nlbl)| {
        let m_next = media.clone();
        let lk = next_lock.clone();
        Arc::new(move || {
            spawn_play_next_with_lock(m_next.clone(), nid.clone(), nlbl.clone(), lk.clone());
        }) as NextCallback
    });

    if let Some(saved) = src.saved.clone() {
        let record_video = (video_id != media.id).then(|| video_id.clone());
        let size = src.size.clone();
        let hdr = src.hdr.map(str::to_owned);
        let quality = src.quality.map(str::to_owned);
        if saved.remote.is_none() {
            launch_play_request(
                PlayRequest {
                    title: media.name.clone(),
                    subtitle,
                    url: saved.path.to_string_lossy().into_owned(),
                    start_ms: resume,
                    size,
                    hdr,
                    quality,
                    record: Some((media, record_video)),
                    has_next: next.is_some(),
                    next_label,
                    next_video,
                    language_check: false,
                    ..Default::default()
                },
                next_cb,
                Some(another_cb),
            );
            return;
        }
        let m_saved = media.clone();
        backend::spawn_bg(async move {
            match backend::saved_source_stream_url(&saved).await {
                Ok(url) => {
                    if !still_wanted(ticket) {
                        return;
                    }
                    launch_play_request(
                        PlayRequest {
                            title: m_saved.name.clone(),
                            subtitle,
                            url,
                            start_ms: resume,
                            size,
                            hdr,
                            quality,
                            record: Some((m_saved, record_video)),
                            has_next: next.is_some(),
                            next_label,
                            next_video,
                            language_check: false,
                            ..Default::default()
                        },
                        next_cb,
                        Some(another_cb),
                    );
                }
                Err(e) => {
                    if !still_wanted(ticket) {
                        return;
                    }
                    if !rest.is_empty() {
                        let nxt = rest.remove(0);
                        start_source_chain(
                            ticket,
                            m_saved,
                            video_id,
                            ep_label,
                            ep_target,
                            full_title,
                            nxt,
                            pack,
                            next,
                            rest,
                            Some(resume),
                            checks,
                        );
                    } else {
                        emit_status(PlayerStatusEvent {
                            kind: "failed".into(),
                            active: false,
                            title: full_title,
                            error: Some(format!("{e:#}")),
                            ..Default::default()
                        });
                    }
                }
            }
        });
        return;
    }

    if src.kind == backend::SourceKind::Torrent {
        let Some(hash) = src.info_hash.clone() else {
            emit_status(PlayerStatusEvent {
                kind: "failed".into(),
                active: false,
                title: full_title,
                error: Some("Torrent source has no infoHash".into()),
                ..Default::default()
            });
            return;
        };
        emit_status(PlayerStatusEvent {
            kind: "connecting".into(),
            active: true,
            title: full_title.clone(),
            subtitle: subtitle.clone(),
            has_next: next.is_some(),
            next_label: next_label.clone(),
            ..Default::default()
        });
        let file_idx = src.file_idx;
        let trackers = src.tracker_sources.clone();
        let headers = src.headers.clone();
        let size = src.size.clone();
        let hdr = src.hdr.map(str::to_owned);
        let quality = src.quality.map(str::to_owned);
        let record_video = (video_id != media.id).then(|| video_id.clone());
        let ep_hint = ep_target
            .and_then(|t| {
                t.season
                    .map(|s| backend::episode_code_hint_with_abs(s as i64, t.episode as i64, t.abs_episode))
            })
            .filter(|h| !h.is_empty())
            .or_else(|| record_video.clone());
        let m_tor = media.clone();

        backend::spawn_bg(async move {
            match backend::prepare_torrent(&hash, file_idx, &trackers, ep_hint.as_deref()).await {
                Ok((url, lease_id)) => {
                    if !still_wanted(ticket) {
                        if let Some(lid) = lease_id {
                            backend::stop_torrent_lease(lid);
                        }
                        return;
                    }
                    launch_play_request(
                        PlayRequest {
                            title: m_tor.name.clone(),
                            subtitle,
                            url,
                            start_ms: resume,
                            headers,
                            size,
                            hdr,
                            quality,
                            record: Some((m_tor, record_video)),
                            has_next: next.is_some(),
                            next_label,
                            next_video,
                            language_check,
                            is_torrent: true,
                            torrent_lease: lease_id,
                        },
                        next_cb,
                        Some(another_cb),
                    );
                }
                Err(e) => {
                    if !still_wanted(ticket) {
                        return;
                    }
                    if !rest.is_empty() {
                        let nxt = rest.remove(0);
                        start_source_chain(
                            ticket,
                            m_tor,
                            video_id,
                            ep_label,
                            ep_target,
                            full_title,
                            nxt,
                            pack,
                            next,
                            rest,
                            Some(resume),
                            checks.saturating_sub(1),
                        );
                    } else {
                        emit_status(PlayerStatusEvent {
                            kind: "failed".into(),
                            active: false,
                            title: full_title,
                            error: Some(format!("{e:#}")),
                            ..Default::default()
                        });
                    }
                }
            }
        });
        return;
    }

    launch_play_request(
        PlayRequest {
            title: media.name.clone(),
            subtitle,
            url: src.url,
            start_ms: resume,
            headers: src.headers,
            size: src.size.clone(),
            hdr: src.hdr.map(str::to_owned),
            quality: src.quality.map(str::to_owned),
            record: Some((
                media.clone(),
                (video_id != media.id).then(|| video_id.clone()),
            )),
            has_next: next.is_some(),
            next_label,
            next_video,
            language_check,
            ..Default::default()
        },
        next_cb,
        Some(another_cb),
    );
}

fn spawn_play_next_with_lock(
    media: backend::Media,
    video_id: String,
    label: Option<String>,
    lock: Option<backend::StreamMatcherLock>,
) {
    let init_title = label
        .as_ref()
        .map(|l| format!("{} {l}", media.name))
        .unwrap_or_else(|| media.name.clone());
    let ticket = bump_ticket();
    emit_status(PlayerStatusEvent {
        kind: "finding".into(),
        active: true,
        title: init_title,
        ..Default::default()
    });

    backend::spawn_bg(async move {
        let is_film = backend::is_film_kind(&media.kind);
        let list = if is_film {
            Vec::new()
        } else {
            backend::title_meta(&media)
                .await
                .map(|m| m.episodes)
                .unwrap_or_default()
        };
        let resolved_label = label.or_else(|| {
            list.iter()
                .find(|e| e.id == video_id)
                .map(backend::Episode::label)
        });
        let ep_target = episode_target_for(&media, &video_id, &list);
        let full_title = resolved_label
            .as_ref()
            .map(|l| format!("{} {l}", media.name))
            .unwrap_or_else(|| media.name.clone());
        let after = next_episode_in_list(&list, &video_id).map(|e| (e.id.clone(), Some(e.label())));
        let pack = list
            .iter()
            .find(|e| e.id == video_id)
            .map(|e| list.iter().filter(|x| x.season == e.season).count());
        let active_lock = lock.or_else(|| backend::load_binge_lock(&media));
        let pick = backend::autoplay_episode_with_lock(
            &media.kind,
            &video_id,
            pack,
            &media.name,
            is_film.then(|| media.first_year()).flatten(),
            ep_target,
            active_lock.as_ref(),
        )
        .await;
        if !still_wanted(ticket) {
            return;
        }
        match pick.best {
            Some(best) => {
                let checks = if pick.audio_known { 0 } else { 3 };
                start_source_chain(
                    ticket,
                    media,
                    video_id,
                    resolved_label,
                    ep_target,
                    full_title,
                    best,
                    pack,
                    after,
                    pick.rest,
                    None,
                    checks,
                );
            }
            None => {
                let msg = backend::no_source_message(pick.provider_status.as_deref()).to_owned();
                emit_status(PlayerStatusEvent {
                    kind: "failed".into(),
                    active: false,
                    title: full_title,
                    error: Some(msg),
                    ..Default::default()
                });
            }
        }
    });
}

pub fn spawn_startup_tasks(_app: tauri::AppHandle) {
    backend::spawn_bg(async move {
        let _ = addons::startup().await;
    });

    // Support RSTREAM_PLAY_DEMO=bars|hdr|1 for automated picture & playback smoke checks.
    #[cfg(not(target_os = "android"))]
    if let Ok(demo) = std::env::var("RSTREAM_PLAY_DEMO") {
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(650));
            match demo.as_str() {
                "hdr" => {
                    let clip = std::env::temp_dir().join("rstream-demo-hdr.mp4");
                    if std::fs::write(&clip, crate::selftest::HDR_CLIP).is_ok() {
                        launch_play_request(
                            PlayRequest {
                                title: "HDR10 test clip".into(),
                                subtitle: "Test player".into(),
                                url: clip.to_string_lossy().into_owned(),
                                ..Default::default()
                            },
                            None,
                            None,
                        );
                    }
                }
                "bars" => {
                    let clip = std::env::temp_dir().join("rstream-colour-bars.y4m");
                    if std::fs::write(&clip, veylo_picture_check::y4m(180)).is_ok() {
                        launch_play_request(
                            PlayRequest {
                                title: "Colour bars".into(),
                                subtitle: "Picture test".into(),
                                url: clip.to_string_lossy().into_owned(),
                                ..Default::default()
                            },
                            None,
                            None,
                        );
                    }
                }
                _ => {
                    launch_play_request(
                        PlayRequest {
                            title: "Sintel trailer".into(),
                            subtitle: "Test player".into(),
                            url: backend::DEMO_STREAM.into(),
                            ..Default::default()
                        },
                        None,
                        None,
                    );
                }
            }
        });
    }
}

// ================================================================ Tauri Commands

#[tauri::command]
pub async fn app_bootstrap() -> Result<Value, String> {
    let (settings, insets_top, insets_bottom, screen_title, screen_about, history) =
        tokio::task::spawn_blocking(|| -> Result<_, String> {
            backend::init().map_err(|e| format!("{e:#}"))?;
            let settings = backend::load_settings();
            let (insets_top, insets_bottom) = {
                #[cfg(target_os = "android")]
                {
                    crate::android::system_bar_insets().unwrap_or((24.0, 24.0))
                }
                #[cfg(not(target_os = "android"))]
                {
                    (0.0_f32, 0.0_f32)
                }
            };
            let screen = display::screen();
            let (screen_title, screen_about) = display::summary(screen, settings.hdr_output);
            let history = backend::load_history();
            Ok((settings, insets_top, insets_bottom, screen_title, screen_about, history))
        })
        .await
        .map_err(|e| format!("{e}"))??;
    let addons_ov = addons::overview().await;
    let last_played = backend::recent_viewing(4)
        .await
        .ok()
        .and_then(|l| l.into_iter().next());

    let player_status = LAST_PLAYER_STATUS.lock().ok().and_then(|g| g.clone());

    Ok(json!({
        "is_android": cfg!(target_os = "android"),
        "is_windows": cfg!(target_os = "windows"),
        "is_linux": cfg!(target_os = "linux"),
        "is_tv": crate::is_tv(),
        "insets": [insets_top, insets_bottom],
        "settings": settings,
        "languages": addons::LANGUAGES,
        "addons": addons_ov,
        "history": history,
        "last_played": last_played,
        "player_status": player_status,
        "screen_summary": {
            "title": screen_title,
            "about": screen_about,
        },
        "tmdb_key_url": addons::TMDB_KEY_PAGE,
    }))
}

#[tauri::command]
pub async fn last_played_item() -> Result<Option<Value>, String> {
    let seen = backend::recent_viewing(4)
        .await
        .ok()
        .and_then(|l| l.into_iter().next());
    Ok(seen.map(|s| {
        let resumes = backend::in_progress(&s.media);
        let frac = if resumes {
            backend::progress_fraction(&s.media)
        } else {
            0.0
        };
        let line = if resumes {
            Some(backend::resume_context(&s.media))
                .filter(|c| !c.is_empty() && c != "In progress")
                .unwrap_or_else(|| "Carry on".into())
        } else if backend::is_film_kind(&s.media.kind) {
            "Watch again".into()
        } else if s.media.video_watched {
            "Next episode".into()
        } else {
            "Carry on".into()
        };
        json!({
            "media": s.media,
            "resumes": resumes,
            "fraction": frac,
            "line": line,
        })
    }))
}

#[tauri::command]
pub async fn home_data() -> Result<Value, String> {
    let (lib_res, rows_res, ov) = tokio::join!(
        backend::library(),
        backend::home_rows(),
        addons::overview()
    );
    let lib = lib_res.unwrap_or_default();
    let continue_watching: Vec<Value> = lib
        .iter()
        .filter(|m| backend::in_progress(m))
        .take(12)
        .map(|m| {
            json!({
                "media": m,
                "fraction": backend::progress_fraction(m),
                "context": backend::resume_context(m),
                "posters": backend::posters(m),
            })
        })
        .collect();
    let rows = rows_res.unwrap_or_default();
    Ok(json!({
        "continue_watching": continue_watching,
        "rows": rows,
        "installed_addons": ov.others.len(),
        "addon_updates": ov.updates,
    }))
}

#[tauri::command]
pub async fn catalog_row(row: backend::CatalogRow) -> Result<Vec<Value>, String> {
    let items = backend::catalog(row).await.map_err(|e| format!("{e:#}"))?;
    Ok(items
        .into_iter()
        .map(|m| {
            let posters = backend::posters(&m);
            let frac = backend::progress_fraction(&m);
            json!({
                "media": m,
                "posters": posters,
                "fraction": frac,
            })
        })
        .collect())
}

#[tauri::command]
pub fn posters_for(media: backend::Media) -> Vec<String> {
    backend::posters(&media)
}

#[tauri::command]
pub async fn accent_for(url: String) -> Option<String> {
    backend::accent(url).await
}

#[tauri::command]
pub async fn search_catalogs() -> Vec<backend::SearchCatalogDef> {
    backend::searchable_catalogs().await
}

#[tauri::command]
pub async fn search_titles(query: String) -> Result<Value, String> {
    let out = backend::search(query).await.map_err(|e| format!("{e:#}"))?;
    let results: Vec<Value> = out
        .results
        .into_iter()
        .map(|(addon, m)| {
            let posters = backend::posters(&m);
            let frac = backend::progress_fraction(&m);
            json!({
                "addon": addon,
                "media": m,
                "posters": posters,
                "fraction": frac,
            })
        })
        .collect();
    let groups: Vec<Value> = out
        .groups
        .into_iter()
        .map(|g| {
            let items: Vec<Value> = g
                .items
                .into_iter()
                .map(|m| {
                    let posters = backend::posters(&m);
                    let frac = backend::progress_fraction(&m);
                    json!({
                        "addon": g.def.addon,
                        "media": m,
                        "posters": posters,
                        "fraction": frac,
                    })
                })
                .collect();
            json!({
                "key": g.def.key,
                "addon": g.def.addon,
                "catalog_id": g.def.catalog_id,
                "catalog_name": g.def.catalog_name,
                "catalog_type": g.def.catalog_type,
                "label": g.def.label,
                "items": items,
            })
        })
        .collect();
    Ok(json!({
        "results": results,
        "groups": groups,
        "failed": out.failed,
        "catalogs": out.catalogs,
    }))
}

#[tauri::command]
pub async fn search_history_remember_query(query: String) -> Result<backend::History, String> {
    tokio::task::spawn_blocking(move || {
        let mut h = backend::load_history();
        if query.trim().chars().count() >= 2 {
            backend::remember_query(&mut h, &query);
        }
        h
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn search_history_remember_item(media: backend::Media) -> Result<backend::History, String> {
    tokio::task::spawn_blocking(move || {
        let mut h = backend::load_history();
        backend::remember_item(&mut h, &media);
        h
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn search_history_clear() -> Result<backend::History, String> {
    tokio::task::spawn_blocking(|| {
        let mut h = backend::load_history();
        backend::clear_history(&mut h);
        h
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub fn prefetch_title(media: backend::Media) {
    backend::prefetch_title(&media);
}

#[tauri::command]
pub async fn title_details(media: backend::Media) -> Result<Value, String> {
    let (stored, meta_res, watched_eps, rank, series_status, scores) = tokio::join!(
        backend::stored(&media),
        backend::title_meta(&media),
        backend::watched_episodes(&media),
        backend::today_rank(&media),
        async {
            if !backend::is_film_kind(&media.kind) {
                backend::series_status(&media).await
            } else {
                None
            }
        },
        backend::review_scores(&media),
    );

    let (meta_ok, meta_err) = match meta_res {
        Ok(m) => {
            // Prefetch Play's next candidate sources quietly in the background.
            let target_id = if backend::is_film_kind(&media.kind) {
                Some(media.id.clone())
            } else {
                m.episodes
                    .iter()
                    .find(|e| e.season > 0 && e.number > 0 && !watched_eps.contains(&e.id))
                    .or_else(|| m.episodes.first())
                    .map(|e| e.id.clone())
            };
            if let Some(tid) = target_id {
                backend::prefetch_sources(&media.kind, &tid);
            }
            (Some(m), None)
        }
        Err(e) => (None, Some(format!("{e:#}"))),
    };

    let watched_vec: Vec<String> = watched_eps.into_iter().collect();
    Ok(json!({
        "stored": stored,
        "meta": meta_ok,
        "meta_error": meta_err,
        "watched_episodes": watched_vec,
        "rank": rank,
        "series_status": series_status,
        "scores": scores,
        "posters": backend::posters(&media),
    }))
}

#[tauri::command]
pub async fn title_artwork(media: backend::Media) -> Result<Option<backend::Artwork>, String> {
    let is_series = !backend::is_film_kind(&media.kind);
    let (hero, series, wiki) = tokio::join!(
        backend::title_artwork_fast(&media),
        async {
            if is_series {
                backend::open_series_free(&media).await
            } else {
                None
            }
        },
        backend::open_wikidata(&media),
    );
    let combined = match (series, hero) {
        (Some(s), Some(h)) => {
            let mut free_first = backend::with_extras(s, h.clone());
            if h.backdrop.is_some() {
                free_first.backdrop = h.backdrop;
                free_first.backdrop_clean = h.backdrop_clean;
            }
            if h.logo.is_some() {
                free_first.logo = h.logo;
            }
            Some(free_first)
        }
        (Some(s), None) => Some(s),
        (None, Some(h)) => Some(h),
        (None, None) => None,
    };
    Ok(match (combined, wiki) {
        (Some(c), Some(w)) => Some(backend::with_extras(c, w)),
        (Some(c), None) => Some(c),
        (None, Some(w)) => Some(w),
        (None, None) => None,
    })
}

#[tauri::command]
pub async fn episode_stills(
    media: backend::Media,
    season: i64,
) -> Result<HashMap<i64, String>, String> {
    Ok(backend::season_stills(&media, season).await)
}

#[tauri::command]
pub async fn set_title_saved(media: backend::Media, saved: bool) -> Result<(), String> {
    backend::set_saved(&media, saved)
        .await
        .map_err(|e| format!("{e:#}"))?;
    emit_history_updated();
    Ok(())
}

#[tauri::command]
pub async fn set_title_watched(media: backend::Media, watched: bool) -> Result<(), String> {
    backend::set_watched(&media, watched)
        .await
        .map_err(|e| format!("{e:#}"))?;
    emit_history_updated();
    Ok(())
}

#[tauri::command]
pub async fn set_episodes_watched(
    media: backend::Media,
    video_ids: Vec<String>,
    watched: bool,
) -> Result<(), String> {
    backend::set_episodes_watched(&media, video_ids, watched)
        .await
        .map_err(|e| format!("{e:#}"))?;
    emit_history_updated();
    Ok(())
}

#[tauri::command]
pub async fn rate_title(media: backend::Media, value: i64) -> Result<(), String> {
    backend::feedback(&media, value)
        .await
        .map_err(|e| format!("{e:#}"))?;
    emit_history_updated();
    Ok(())
}

#[tauri::command]
pub async fn forget_title(media: backend::Media) -> Result<(), String> {
    backend::forget(&media).await.map_err(|e| format!("{e:#}"))?;
    emit_history_updated();
    Ok(())
}

#[tauri::command]
pub async fn library_view() -> Result<Value, String> {
    let (lib_res, hist_res) = tokio::join!(backend::library(), backend::viewing_history());
    let now = backend::now_secs();
    let library: Vec<Value> = lib_res
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let posters = backend::posters(&m);
            let frac = backend::progress_fraction(&m);
            let in_prog = backend::in_progress(&m);
            let ctx = backend::resume_context(&m);
            json!({
                "media": m,
                "posters": posters,
                "fraction": frac,
                "in_progress": in_prog,
                "context": ctx,
            })
        })
        .collect();
    let history: Vec<Value> = hist_res
        .unwrap_or_default()
        .into_iter()
        .map(|s| {
            let posters = backend::posters(&s.media);
            let when = backend::when_label(s.at, now);
            let (year, month, _, _) = backend::civil(s.at);
            let month_lbl = format!("{} {year}", backend::month_name(month));
            json!({
                "seen": s,
                "posters": posters,
                "when": when,
                "month_label": month_lbl,
                "fraction": backend::progress_fraction(&s.media),
                "in_progress": backend::in_progress(&s.media),
                "context": backend::resume_context(&s.media),
            })
        })
        .collect();
    let (active_downloads, completed_downloads, total_completed, downloads_epoch) =
        tokio::task::spawn_blocking(|| {
            let epoch = backend::downloads_epoch();
            let active = backend::active_downloads();
            let (completed, total) = backend::list_downloads_paged("", 500, 0);
            (active, completed, total, epoch)
        })
        .await
        .map_err(|e| format!("{e}"))?;

    Ok(json!({
        "now": now,
        "library": library,
        "history": history,
        "active_downloads": active_downloads,
        "completed_downloads": completed_downloads,
        "total_completed": total_completed,
        "downloads_epoch": downloads_epoch,
    }))
}

#[tauri::command]
pub async fn list_sources(
    media: backend::Media,
    video_id: String,
    episodes: Option<Vec<backend::Episode>>,
) -> Result<Value, String> {
    let is_film = backend::is_film_kind(&media.kind);
    let ep_list = episodes.unwrap_or_default();
    let target = episode_target_for(&media, &video_id, &ep_list);
    let (list, failed) = backend::sources_for(
        &media.kind,
        &video_id,
        (!is_film).then_some(media.name.as_str()),
        target,
    )
    .await
    .map_err(|e| format!("{e:#}"))?;
    let dtos: Vec<SourceDto> = list
        .iter()
        .enumerate()
        .map(|(i, s)| to_source_dto(i, s))
        .collect();
    cache_sources(&media.kind, &video_id, list);
    Ok(json!({
        "sources": dtos,
        "failed": failed,
    }))
}

#[tauri::command]
pub async fn play_auto(
    media: backend::Media,
    video_id: String,
    label: Option<String>,
    episodes: Vec<backend::Episode>,
) -> Result<Value, String> {
    let is_film = backend::is_film_kind(&media.kind);
    let resolved_label = label.or_else(|| {
        episodes
            .iter()
            .find(|e| e.id == video_id)
            .map(backend::Episode::label)
    });
    let full_title = resolved_label
        .as_ref()
        .map(|l| format!("{} {l}", media.name))
        .unwrap_or_else(|| media.name.clone());
    let ticket = bump_ticket();
    emit_status(PlayerStatusEvent {
        kind: "finding".into(),
        active: true,
        title: full_title.clone(),
        ..Default::default()
    });

    let ep_target = episode_target_for(&media, &video_id, &episodes);
    let pack = episodes
        .iter()
        .find(|e| e.id == video_id)
        .map(|e| episodes.iter().filter(|x| x.season == e.season).count());
    let next = next_episode_in_list(&episodes, &video_id).map(|e| (e.id.clone(), Some(e.label())));
    let saved_lock = backend::load_binge_lock(&media);

    let pick = backend::autoplay_episode_with_lock(
        &media.kind,
        &video_id,
        pack,
        &media.name,
        is_film.then(|| media.first_year()).flatten(),
        ep_target,
        saved_lock.as_ref(),
    )
    .await;

    if !still_wanted(ticket) {
        return Ok(json!({ "started": true, "cancelled": true }));
    }

    match pick.best {
        Some(best) => {
            let checks = if pick.audio_known { 0 } else { 3 };
            start_source_chain(
                ticket,
                media,
                video_id,
                resolved_label,
                ep_target,
                full_title,
                best,
                pack,
                next,
                pick.rest,
                None,
                checks,
            );
            Ok(json!({ "started": true }))
        }
        None => {
            emit_status(PlayerStatusEvent::default());
            let reason = backend::no_source_message(pick.provider_status.as_deref());
            Ok(json!({
                "started": false,
                "reason": reason,
            }))
        }
    }
}

#[tauri::command]
pub async fn play_source(
    media: backend::Media,
    video_id: String,
    label: Option<String>,
    source_index: usize,
    episodes: Vec<backend::Episode>,
) -> Result<(), String> {
    let ep_target = episode_target_for(&media, &video_id, &episodes);
    let is_film = backend::is_film_kind(&media.kind);
    let src = match get_cached_source(&media.kind, &video_id, source_index) {
        Some(s) => s,
        None => {
            let (list, _) = backend::sources_for(
                &media.kind,
                &video_id,
                (!is_film).then_some(media.name.as_str()),
                ep_target,
            )
            .await
            .map_err(|e| format!("{e:#}"))?;
            let found = list
                .get(source_index)
                .cloned()
                .ok_or_else(|| "Selected source is no longer available".to_owned())?;
            cache_sources(&media.kind, &video_id, list);
            found
        }
    };
    let resolved_label = label.or_else(|| {
        episodes
            .iter()
            .find(|e| e.id == video_id)
            .map(backend::Episode::label)
    });
    let full_title = resolved_label
        .as_ref()
        .map(|l| format!("{} {l}", media.name))
        .unwrap_or_else(|| media.name.clone());
    let pack = episodes
        .iter()
        .find(|e| e.id == video_id)
        .map(|e| episodes.iter().filter(|x| x.season == e.season).count());
    let next = next_episode_in_list(&episodes, &video_id).map(|e| (e.id.clone(), Some(e.label())));
    let ticket = bump_ticket();
    start_source_chain(
        ticket,
        media,
        video_id,
        resolved_label,
        ep_target,
        full_title,
        src,
        pack,
        next,
        Vec::new(),
        None,
        0,
    );
    Ok(())
}

#[tauri::command]
pub async fn resume_media(media: backend::Media) -> Result<Value, String> {
    if backend::is_film_kind(&media.kind) {
        let vid = media.id.clone();
        spawn_play_next_with_lock(media, vid, None, None);
        return Ok(json!({ "action": "playing" }));
    }
    match media.last_video_id.clone() {
        Some(video) if media.video_watched => {
            let list = backend::title_meta(&media)
                .await
                .map(|m| m.episodes)
                .unwrap_or_default();
            let (next_vid, lbl) = match next_episode_in_list(&list, &video) {
                Some(ep) => {
                    let l = ep.label();
                    (ep.id, Some(l))
                }
                None => {
                    let l = list
                        .iter()
                        .find(|e| e.id == video)
                        .map(backend::Episode::label)
                        .or_else(|| backend::episode_label(&video));
                    (video, l)
                }
            };
            spawn_play_next_with_lock(media, next_vid, lbl, None);
            Ok(json!({ "action": "playing" }))
        }
        Some(video) => {
            let lbl = backend::cached_title_meta(&media)
                .and_then(|m| m.episodes.into_iter().find(|e| e.id == video))
                .map(|e| e.label())
                .or_else(|| backend::episode_label(&video));
            spawn_play_next_with_lock(media, video, lbl, None);
            Ok(json!({ "action": "playing" }))
        }
        None => Ok(json!({ "action": "open_title" })),
    }
}

#[tauri::command]
pub async fn play_offline_entry(entry_id: String) -> Result<(), String> {
    let (entry, lock) = tokio::task::spawn_blocking(move || -> Result<_, String> {
        let (entries, _) = backend::list_downloads_paged("", 2000, 0);
        let entry = entries
            .into_iter()
            .find(|e| e.id == entry_id || e.key == entry_id)
            .ok_or_else(|| "Saved download entry not found".to_owned())?;
        let lock = backend::load_binge_lock(&entry.media);
        Ok((entry, lock))
    })
    .await
    .map_err(|e| format!("{e}"))??;

    let resume = if backend::in_progress(&entry.media)
        && (entry.media.last_video_id.as_deref() == Some(entry.video_id.as_str())
            || backend::is_film_kind(&entry.media.kind))
    {
        entry.media.position_ms
    } else {
        0
    };
    let source_tag = entry
        .remote
        .as_ref()
        .map(|r| format!("Rclone ({r})"))
        .unwrap_or_else(|| "Offline".into());
    let ticket = bump_ticket();
    emit_status(PlayerStatusEvent {
        kind: "finding".into(),
        active: true,
        title: entry.title.clone(),
        ..Default::default()
    });

    let after = if backend::is_film_kind(&entry.media.kind) {
        None
    } else {
        let list = backend::title_meta(&entry.media)
            .await
            .map(|m| m.episodes)
            .unwrap_or_default();
        next_episode_in_list(&list, &entry.video_id).map(|e| (e.id.clone(), Some(e.label())))
    };
    let next_video = after
        .as_ref()
        .map(|(id, _)| (entry.media.kind.clone(), id.clone()));
    let next_label = after.as_ref().and_then(|(_, l)| l.clone());

    let url = backend::download_stream_url(&entry)
        .await
        .map_err(|e| format!("{e:#}"))?;
    if !still_wanted(ticket) {
        return Ok(());
    }
    let next_cb: Option<NextCallback> = after.clone().map(|(nid, nlbl)| {
        let m_next = entry.media.clone();
        let lk = lock.clone();
        Arc::new(move || {
            spawn_play_next_with_lock(m_next.clone(), nid.clone(), nlbl.clone(), lk.clone());
        }) as NextCallback
    });

    launch_play_request(
        PlayRequest {
            title: entry.title,
            subtitle: format!("{source_tag} · {}", entry.subtitle),
            url,
            start_ms: resume,
            size: Some(backend::file_size_label(entry.bytes)),
            record: Some((
                entry.media.clone(),
                (entry.video_id != entry.media.id).then_some(entry.video_id),
            )),
            has_next: after.is_some(),
            next_label,
            next_video,
            ..Default::default()
        },
        next_cb,
        None,
    );
    Ok(())
}

fn stop_playback_blocking() {
    let _ = bump_ticket();
    backend::stop_torrent();
    if let Ok(mut g) = ACTIVE_LIVE.lock() {
        if let Some(live) = g.take() {
            live.finish(Finish::Close);
        }
    }
    emit_status(PlayerStatusEvent::default());
}

#[tauri::command]
pub async fn play_demo() -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        let _ = bump_ticket();
        launch_play_request(
            PlayRequest {
                title: "Sintel".into(),
                subtitle: "Blender Foundation · CC-BY Test Stream".into(),
                url: backend::DEMO_STREAM.into(),
                ..Default::default()
            },
            None,
            None,
        );
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn cancel_playback() -> Result<(), String> {
    tokio::task::spawn_blocking(stop_playback_blocking)
        .await
        .map_err(|e| format!("{e}"))
}

fn remember_sub_pref(live: &crate::engine::Live) {
    let Some((m, _)) = &live.request.record else { return };
    let tracks = live.state().tracks;
    let any_on = tracks.iter().any(|t| !t.audio && t.selected);
    let p_lang = tracks
        .iter()
        .find(|t| !t.audio && t.selected && !t.secondary)
        .map(|t| t.lang.clone())
        .filter(|l| !l.is_empty());
    let s_lang = tracks
        .iter()
        .find(|t| !t.audio && t.selected && t.secondary)
        .map(|t| t.lang.clone())
        .filter(|l| !l.is_empty());
    backend::save_track_pref(&m.key(), |p| {
        if !any_on {
            p.sub_off = true;
            p.sub_lang = None;
            p.secondary_sub_lang = None;
        } else {
            p.sub_off = false;
            if p_lang.is_some() {
                p.sub_lang = p_lang;
            }
            p.secondary_sub_lang = s_lang;
        }
    });
}

#[tauri::command]
pub async fn player_action(action: String, payload: Value) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || player_action_blocking(action, payload))
        .await
        .map_err(|e| format!("{e}"))?
}

fn player_action_blocking(action: String, payload: Value) -> Result<Value, String> {
    match action.as_str() {
        "set_fullscreen" => {
            let on = payload["on"].as_bool().unwrap_or(false);
            crate::video::set_fullscreen(on);
            return Ok(json!({ "ok": true }));
        }
        "android_get_brightness" => {
            #[cfg(target_os = "android")]
            return Ok(json!({ "value": crate::android::video_get_brightness() }));
            #[cfg(not(target_os = "android"))]
            return Ok(json!({ "value": 0.5 }));
        }
        "android_set_brightness" => {
            #[cfg(target_os = "android")]
            if let Some(v) = payload["value"].as_f64() {
                let _ = crate::android::video_set_brightness(v as f32);
            }
            return Ok(json!({ "ok": true }));
        }
        "android_get_volume" => {
            #[cfg(target_os = "android")]
            return Ok(json!({ "value": crate::android::video_get_volume() }));
            #[cfg(not(target_os = "android"))]
            return Ok(json!({ "value": 1.0 }));
        }
        "android_set_volume" => {
            #[cfg(target_os = "android")]
            if let Some(v) = payload["value"].as_f64() {
                let _ = crate::android::video_set_volume(v as f32);
            }
            return Ok(json!({ "ok": true }));
        }
        "android_rotation_lock" => {
            #[cfg(target_os = "android")]
            let _ = crate::android::video_set_rotation_lock(payload["locked"].as_bool().unwrap_or(false));
            return Ok(json!({ "ok": true }));
        }
        "android_pip" => {
            #[cfg(target_os = "android")]
            {
                let (w, h) = ACTIVE_LIVE
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|l| (l.state().width as i32, l.state().height as i32)))
                    .unwrap_or((16, 9));
                let ok = crate::android::video_enter_pip(w.max(16), h.max(9));
                return Ok(json!({ "ok": ok }));
            }
            #[cfg(not(target_os = "android"))]
            return Ok(json!({ "ok": false }));
        }
        _ => {}
    }

    let live = ACTIVE_LIVE
        .lock()
        .map_err(|_| "player lock poisoned".to_owned())?
        .clone()
        .ok_or_else(|| "No active playback session".to_owned())?;

    match action.as_str() {
        "toggle_pause" => live.toggle_pause(),
        "set_paused" => live.set_paused(payload["paused"].as_bool().unwrap_or(false)),
        "seek_by" => live.seek_by(payload["seconds"].as_f64().unwrap_or(0.0)),
        "seek_to" => live.seek_to(payload["seconds"].as_f64().unwrap_or(0.0)),
        "seek_percent" => live.seek_percent(payload["percent"].as_f64().unwrap_or(0.0)),
        "set_speed" => live.set_speed(payload["speed"].as_f64().unwrap_or(1.0)),
        "set_volume" => live.set_volume(payload["volume"].as_f64().unwrap_or(100.0)),
        "toggle_mute" => live.toggle_mute(),
        "set_sub_delay" => live.set_sub_delay(payload["seconds"].as_f64().unwrap_or(0.0)),
        "set_secondary_sub_delay" => live.set_secondary_sub_delay(payload["seconds"].as_f64().unwrap_or(0.0)),
        "set_audio_delay" => live.set_audio_delay(payload["seconds"].as_f64().unwrap_or(0.0)),
        "set_sub_scale" => live.set_sub_scale(payload["scale"].as_f64().unwrap_or(1.05)),
        "set_secondary_sub_scale" => live.set_secondary_sub_scale(payload["scale"].as_f64().unwrap_or(1.05)),
        "set_sub_pos" => live.set_sub_pos(payload["pos"].as_i64().unwrap_or(100) as i32),
        "set_sub_bg" => live.set_sub_bg(payload["on"].as_bool().unwrap_or(false)),
        "set_sub_stack" => live.set_sub_stack(payload["on"].as_bool().unwrap_or(true)),
        "select_audio" => {
            let id = payload["id"].as_i64();
            live.select(true, id);
            if let (Some(aid), Some((m, _))) = (id, &live.request.record) {
                if let Some(tr) = live.state().tracks.into_iter().find(|t| t.audio && t.id == aid) {
                    if !tr.lang.is_empty() {
                        backend::save_track_pref(&m.key(), |p| p.audio_lang = Some(tr.lang));
                    }
                }
            }
        }
        "select_sub" => {
            let id = payload["id"].as_i64();
            live.select(false, id);
            remember_sub_pref(&live);
        }
        "toggle_sub" => {
            let id = payload["id"].as_i64();
            live.toggle_subtitle(id);
            remember_sub_pref(&live);
            let st = live.state();
            return Ok(json!({
                "ok": true,
                "label": live.active_subtitle_label(),
                "tracks": st.tracks,
                "html_captions": st.html_captions,
                "subtitle": st.subtitle,
                "secondary_subtitle": st.secondary_subtitle,
            }));
        }
        "swap_subs" => {
            live.swap_subtitles();
            remember_sub_pref(&live);
            let st = live.state();
            return Ok(json!({
                "ok": true,
                "label": live.active_subtitle_label(),
                "tracks": st.tracks,
                "html_captions": st.html_captions,
                "subtitle": st.subtitle,
                "secondary_subtitle": st.secondary_subtitle,
                "sub_delay": st.sub_delay,
                "secondary_sub_delay": st.secondary_sub_delay,
            }));
        }
        "cycle_audio" => {
            let label = live.cycle_track(true);
            return Ok(json!({ "label": label }));
        }
        "cycle_sub" => {
            let label = live.cycle_track(false);
            remember_sub_pref(&live);
            return Ok(json!({ "label": label }));
        }
        "set_fit" => {
            let fit = match payload["fit"].as_str().unwrap_or("Fit") {
                "Fill" => Fit::Fill,
                "Stretch" => Fit::Stretch,
                _ => Fit::Fit,
            };
            live.set_fit(fit);
        }
        "set_direct" => live.choose_direct(payload["direct"].as_bool().unwrap_or(true)),
        "skip_segment" => {
            if let Ok(seg) = serde_json::from_value::<Segment>(payload["segment"].clone()) {
                player_rules::skip(&live, seg);
            }
        }
        "next_episode" => live.finish(Finish::Next),
        "another_source" => live.finish(Finish::Another),
        "retry" => live.retry(),
        "close" => stop_playback_blocking(),
        "run_mpv_command" => {
            let cmd = payload["command"].as_str().unwrap_or("");
            live.run_mpv_command(cmd).map_err(|e| format!("{e:#}"))?;
            return Ok(json!({ "ok": true, "active_shaders": live.state().active_shaders }));
        }
        "toggle_shader" => {
            let path = payload["path"].as_str().unwrap_or("");
            let enabled = live
                .toggle_shader(std::path::Path::new(path))
                .map_err(|e| format!("{e:#}"))?;
            return Ok(json!({ "enabled": enabled, "active_shaders": live.state().active_shaders }));
        }
        other => return Err(format!("Unknown player action: {other}")),
    }
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn player_details() -> Result<Vec<(String, String)>, String> {
    tokio::task::spawn_blocking(|| {
        let live = ACTIVE_LIVE
            .lock()
            .map_err(|_| "lock poisoned".to_owned())?
            .clone()
            .ok_or_else(|| "No active player".to_owned())?;
        let s = live.state();
        let facts = crate::engine::facts(&live, &s);
        let hw = crate::engine::hardware(&s);
        Ok(player_rules::details(&live, &s, &facts, hw.as_deref())
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect())
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn player_online_subtitles() -> Result<Vec<backend::OnlineSubtitle>, String> {
    let (kind, vid) = {
        let g = ACTIVE_LIVE.lock().map_err(|_| "lock poisoned".to_owned())?;
        let live = g.as_ref().ok_or_else(|| "No active player".to_owned())?;
        live.request
            .record
            .as_ref()
            .map(|(m, v)| (m.kind.clone(), v.clone().unwrap_or_else(|| m.id.clone())))
            .ok_or_else(|| "Subtitles are only available for library/catalog titles".to_owned())?
    };
    let list = backend::online_subtitles(&kind, &vid)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let preferred = backend::stream_language();
    Ok(backend::rank_subtitles(list, preferred.as_deref()))
}

#[tauri::command]
pub async fn player_load_online_subtitle(
    url: String,
    language: String,
    code: String,
) -> Result<i64, String> {
    let path = backend::fetch_subtitle(&url).await;
    if path.is_empty() {
        return Err("Subtitle file could not be downloaded.".into());
    }
    let live = ACTIVE_LIVE
        .lock()
        .map_err(|_| "lock poisoned".to_owned())?
        .clone()
        .ok_or_else(|| "No active player".to_owned())?;
    let id = tokio::task::spawn_blocking(move || {
        let added = live.add_subtitle(&path, &language, &code)?;
        remember_sub_pref(&live);
        Ok::<i64, anyhow::Error>(added)
    })
    .await
    .map_err(|e| format!("{e}"))?
    .map_err(|e| format!("{e:#}"))?;
    Ok(id)
}

// ================================================================ mpv.conf / input.conf / GLSL Shaders

#[tauri::command]
pub async fn mpv_config_load() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let dir = rstream_mpv_config::MpvConfigDir::open_or_seed(backend::mpv_config_dir())
            .map_err(|e| format!("{e:#}"))?;
        let mpv_conf = dir.read_mpv_conf().unwrap_or_default();
        let input_conf = dir.read_input_conf().unwrap_or_default();
        let bindings = dir.parse_input_conf().unwrap_or_default();
        let shaders = dir.list_shaders();

        // Group `input.conf` bindings by category so touch / mouse / TV users get an interactive
        // categorized dropdown menu alongside keyboard shortcuts!
        let mut group_order: Vec<String> = Vec::new();
        let mut grouped: HashMap<String, Vec<rstream_mpv_config::MenuAction>> = HashMap::new();
        for b in &bindings {
            if !grouped.contains_key(&b.action.group) {
                group_order.push(b.action.group.clone());
            }
            grouped
                .entry(b.action.group.clone())
                .or_default()
                .push(b.action.clone());
        }
        let menu_groups: Vec<Value> = group_order
            .into_iter()
            .map(|g| {
                let items = grouped.remove(&g).unwrap_or_default();
                json!({ "group": g, "items": items })
            })
            .collect();

        Ok(json!({
            "mpv_dir": dir.dir().to_string_lossy(),
            "shaders_dir": dir.shaders_dir().to_string_lossy(),
            "mpv_conf": mpv_conf,
            "input_conf": input_conf,
            "bindings": bindings,
            "menu_groups": menu_groups,
            "shaders": shaders,
        }))
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn mpv_config_save(mpv_conf: String, input_conf: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        let dir = rstream_mpv_config::MpvConfigDir::open_or_seed(backend::mpv_config_dir())
            .map_err(|e| format!("{e:#}"))?;
        dir.write_mpv_conf(&mpv_conf).map_err(|e| format!("{e:#}"))?;
        dir.write_input_conf(&input_conf)
            .map_err(|e| format!("{e:#}"))?;
        let parsed_mpv = dir.parse_mpv_conf().map_err(|e| format!("{e:#}"))?;
        let bindings = dir.parse_input_conf().map_err(|e| format!("{e:#}"))?;
        Ok(json!({
            "applied_options": parsed_mpv.options.len(),
            "skipped_protected": parsed_mpv.skipped,
            "bindings_count": bindings.len(),
        }))
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn mpv_shader_upload(name: String, contents: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let clean: String = PathBuf::from(name.trim())
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_owned();
        if clean.is_empty()
            || !(clean.to_ascii_lowercase().ends_with(".glsl")
                || clean.to_ascii_lowercase().ends_with(".hook"))
        {
            return Err("Shader file name must end with .glsl or .hook".into());
        }
        let dir = rstream_mpv_config::MpvConfigDir::open_or_seed(backend::mpv_config_dir())
            .map_err(|e| format!("{e:#}"))?;
        std::fs::write(dir.shaders_dir().join(clean), contents.as_bytes())
            .map_err(|e| format!("{e}"))
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn mpv_shader_delete(name: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let clean: String = PathBuf::from(name.trim())
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_owned();
        if clean.is_empty() {
            return Err("Invalid shader name".into());
        }
        let dir = rstream_mpv_config::MpvConfigDir::open_or_seed(backend::mpv_config_dir())
            .map_err(|e| format!("{e:#}"))?;
        let p = dir.shaders_dir().join(clean);
        if p.is_file() {
            std::fs::remove_file(p).map_err(|e| format!("{e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("{e}"))?
}

// ================================================================ Downloads (Local & Rclone Crypt)

fn parse_save_target(target: Option<String>) -> backend::SaveTarget {
    match target.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty() && s != "local") {
        Some(remote) => backend::SaveTarget::Remote(remote),
        None => backend::SaveTarget::Local,
    }
}

#[tauri::command]
pub async fn download_missing_count(
    media: backend::Media,
    episodes: Vec<backend::Episode>,
    target: Option<String>,
) -> Result<usize, String> {
    tokio::task::spawn_blocking(move || {
        let tgt = parse_save_target(target);
        backend::missing_episodes_for_batch_target(&media, &episodes, &tgt).len()
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn download_save_single(
    media: backend::Media,
    video_id: String,
    episode: Option<backend::Episode>,
    source_index: usize,
    target: Option<String>,
) -> Result<String, String> {
    let src = match get_cached_source(&media.kind, &video_id, source_index) {
        Some(s) => s,
        None => {
            let is_film = backend::is_film_kind(&media.kind);
            let ep_target = (!is_film)
                .then(|| {
                    backend::EpisodeTarget::from_video(
                        &video_id,
                        episode.as_ref().map(|e| (e.season, e.number)),
                    )
                })
                .flatten();
            let (list, _) = backend::sources_for(
                &media.kind,
                &video_id,
                (!is_film).then_some(media.name.as_str()),
                ep_target,
            )
            .await
            .map_err(|e| format!("{e:#}"))?;
            let found = list
                .get(source_index)
                .cloned()
                .ok_or_else(|| "Selected source is no longer available".to_owned())?;
            cache_sources(&media.kind, &video_id, list);
            found
        }
    };
    tokio::task::spawn_blocking(move || {
        let tgt = parse_save_target(target);
        let sub_parts: Vec<String> = [src.quality.map(str::to_owned), src.hdr.map(str::to_owned)]
            .into_iter()
            .flatten()
            .collect();
        let subtitle = if sub_parts.is_empty() {
            src.addon.clone()
        } else {
            sub_parts.join(" ")
        };

        if let Some(ep) = episode {
            let hint = backend::episode_code_hint(ep.season, ep.number);
            let ep_hint = (!hint.is_empty())
                .then_some(hint)
                .or_else(|| Some(ep.id.clone()));
            let full_title = format!("{} {}", media.name, ep.label());
            backend::save_source(
                media,
                ep.id.clone(),
                full_title,
                subtitle,
                src,
                ep_hint,
                tgt.clone(),
            )
            .map_err(|e| format!("{e:#}"))?;
            Ok(format!(
                "Saving {} to {} — see Library → Downloads.",
                ep.label(),
                tgt.label()
            ))
        } else {
            backend::save_source(
                media.clone(),
                media.id,
                media.name,
                subtitle,
                src,
                None,
                tgt.clone(),
            )
            .map_err(|e| format!("{e:#}"))?;
            Ok(format!(
                "Saving to {} — see Library → Downloads.",
                tgt.label()
            ))
        }
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn download_save_batch(
    media: backend::Media,
    scope_label: String,
    reference_ep: backend::Episode,
    episodes: Vec<backend::Episode>,
    source_index: usize,
    target: Option<String>,
) -> Result<String, String> {
    let src = match get_cached_source(&media.kind, &reference_ep.id, source_index) {
        Some(s) => s,
        None => {
            let ep_target = backend::EpisodeTarget::from_video(
                &reference_ep.id,
                Some((reference_ep.season, reference_ep.number)),
            );
            let (list, _) = backend::sources_for(
                &media.kind,
                &reference_ep.id,
                Some(media.name.as_str()),
                ep_target,
            )
            .await
            .map_err(|e| format!("{e:#}"))?;
            let found = list
                .get(source_index)
                .cloned()
                .ok_or_else(|| "Reference stream is no longer available".to_owned())?;
            cache_sources(&media.kind, &reference_ep.id, list);
            found
        }
    };
    tokio::task::spawn_blocking(move || {
        let tgt = parse_save_target(target);
        let count = backend::queue_batch_with_lock(&media, &reference_ep, src, &episodes, &tgt);
        Ok(format!(
            "Queued {count} episode(s) of {scope_label} to {} — see Library → Downloads.",
            tgt.label()
        ))
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn download_control(action: String, key: Option<String>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        match action.as_str() {
            "pause" => {
                if let Some(k) = key.as_deref() {
                    backend::pause_download(k);
                }
            }
            "pause_all" => backend::pause_all_downloads(),
            "resume" => {
                if let Some(k) = key.as_deref() {
                    backend::resume_download(k).map_err(|e| format!("{e:#}"))?;
                }
            }
            "cancel" => {
                if let Some(k) = key.as_deref() {
                    backend::cancel_download(k);
                }
            }
            "cancel_all" => backend::cancel_all_downloads(),
            "remove_entry" => {
                if let Some(k) = key.as_deref() {
                    backend::remove_download(k).map_err(|e| format!("{e:#}"))?;
                }
            }
            other => return Err(format!("Unknown download action: {other}")),
        }
        let epoch = backend::downloads_epoch();
        let active = backend::active_downloads();
        let (completed, total) = backend::list_downloads_paged("", 500, 0);
        Ok(json!({
            "active": active,
            "completed": completed,
            "total": total,
            "epoch": epoch,
        }))
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn downloads_poll(known_epoch: Option<u64>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        let epoch = backend::downloads_epoch();
        let active = backend::active_downloads();
        if known_epoch == Some(epoch) {
            return json!({
                "active": active,
                "epoch": epoch,
                "unchanged_completed": true,
            });
        }
        let (completed, total) = backend::list_downloads_paged("", 500, 0);
        json!({
            "active": active,
            "completed": completed,
            "total": total,
            "epoch": epoch,
        })
    })
    .await
    .map_err(|e| format!("{e}"))
}

// ================================================================ Settings, Add-ons, VPN, Rclone

#[derive(Deserialize)]
pub struct SettingsPatch {
    pub better_posters: Option<bool>,
    pub tmdb_key: Option<String>,
    pub clear_tmdb_key: Option<bool>,
    pub stream_language: Option<String>,
    pub hdr_output: Option<bool>,
    pub sub_scale: Option<f64>,
    pub secondary_sub_scale: Option<f64>,
    pub sub_pos: Option<i32>,
    pub sub_bg: Option<bool>,
    pub sub_stack: Option<bool>,
    pub auto_next: Option<bool>,
    pub torrent_killswitch: Option<bool>,
    pub torrent_bind_interface: Option<String>,
    pub default_save_target: Option<String>,
    pub max_parallel_downloads: Option<usize>,
    pub close_to_tray: Option<bool>,
    pub sync_remote: Option<String>,
    pub sync_profile: Option<String>,
}

#[tauri::command]
pub async fn update_app_settings(patch: SettingsPatch) -> Result<backend::Settings, String> {
    tokio::task::spawn_blocking(move || {
        let sync_touched = patch.sync_remote.is_some() || patch.sync_profile.is_some();
        let updated = backend::update_settings(|cfg| {
            if let Some(v) = patch.better_posters {
                cfg.better_posters = v;
            }
            if patch.clear_tmdb_key == Some(true) {
                cfg.tmdb_key = None;
            } else if let Some(k) = patch.tmdb_key {
                let trimmed = k.trim();
                cfg.tmdb_key = (!trimmed.is_empty()).then(|| trimmed.to_owned());
            }
            if let Some(l) = patch.stream_language {
                if addons::language(&l).is_some() {
                    cfg.stream_language = Some(l);
                }
            }
            if let Some(v) = patch.hdr_output {
                cfg.hdr_output = v;
            }
            if let Some(v) = patch.sub_scale {
                cfg.sub_scale = v.clamp(0.6, 2.0);
            }
            if let Some(v) = patch.secondary_sub_scale {
                cfg.secondary_sub_scale = v.clamp(0.6, 2.0);
            }
            if let Some(v) = patch.sub_pos {
                cfg.sub_pos = v.clamp(70, 100);
            }
            if let Some(v) = patch.sub_bg {
                cfg.sub_bg = v;
            }
            if let Some(v) = patch.sub_stack {
                cfg.sub_stack = v;
            }
            if let Some(v) = patch.auto_next {
                cfg.auto_next = v;
            }
            if let Some(v) = patch.torrent_killswitch {
                cfg.torrent_killswitch = v;
            }
            if let Some(iface) = patch.torrent_bind_interface {
                let t = iface.trim();
                cfg.torrent_bind_interface = (!t.is_empty()).then(|| t.to_owned());
            }
            if let Some(dst) = patch.default_save_target {
                let t = dst.trim();
                cfg.default_save_target = (!t.is_empty() && t != "local").then(|| t.to_owned());
            }
            if let Some(n) = patch.max_parallel_downloads {
                cfg.max_parallel_downloads = n.clamp(1, 6);
            }
            if let Some(v) = patch.close_to_tray {
                cfg.close_to_tray = v;
                crate::set_desktop_close_to_tray(v);
            }
            if let Some(rem) = patch.sync_remote {
                let t = rem.trim();
                cfg.sync_remote = (!t.is_empty()).then(|| t.to_owned());
            }
            if let Some(prof) = patch.sync_profile {
                cfg.sync_profile = backend::sanitize_profile_name(&prof);
            }
        });
        if sync_touched {
            backend::trigger_profile_sync_now();
        }
        updated
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn check_tmdb_key(key: String) -> Result<(), String> {
    backend::check_tmdb_key(key)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn screen_hdr_info() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let settings = backend::load_settings();
        let (title, about) = display::summary(display::screen(), settings.hdr_output);
        json!({ "title": title, "about": about })
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn addons_overview() -> addons::Overview {
    addons::overview().await
}

#[tauri::command]
pub async fn addon_install(url: String) -> Result<Value, String> {
    let name = addons::install_custom(url)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let ov = addons::overview().await;
    Ok(json!({ "installed_name": name, "overview": ov }))
}

#[tauri::command]
pub async fn addon_remove(handle: String) -> Result<addons::Overview, String> {
    addons::remove_by_handle(&handle)
        .await
        .map_err(|e| format!("{e:#}"))?;
    Ok(addons::overview().await)
}

#[tauri::command]
pub async fn addon_update(handle: String) -> Result<addons::Overview, String> {
    addons::update_by_handle(&handle)
        .await
        .map_err(|e| format!("{e:#}"))?;
    Ok(addons::overview().await)
}

#[tauri::command]
pub async fn addons_check_updates() -> Value {
    let (updates, note) = addons::check().await;
    let ov = addons::overview().await;
    json!({ "updates": updates, "note": note, "overview": ov })
}

#[tauri::command]
pub async fn torrent_network_info() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let interfaces = backend::torrent_interfaces();
        let (android_active, android_iface) = backend::android_vpn_state();
        let probe = backend::leak_probe_status();
        json!({
            "interfaces": interfaces,
            "android_vpn_active": android_active,
            "android_vpn_iface": android_iface,
            "leak_probe": probe,
        })
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn torrent_leak_probe_start(
    magnet_uri: String,
) -> Result<stremio_torrent::LeakProbeStatus, String> {
    tokio::task::spawn_blocking(move || {
        backend::start_leak_probe(&magnet_uri).map_err(|e| format!("{e:#}"))?;
        Ok(backend::leak_probe_status())
    })
    .await
    .map_err(|e| format!("{e}"))?
}

#[tauri::command]
pub async fn torrent_leak_probe_stop() -> Result<stremio_torrent::LeakProbeStatus, String> {
    tokio::task::spawn_blocking(|| {
        backend::stop_leak_probe();
        backend::leak_probe_status()
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn torrent_leak_probe_status() -> Result<stremio_torrent::LeakProbeStatus, String> {
    tokio::task::spawn_blocking(backend::leak_probe_status)
        .await
        .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub async fn rclone_remotes_list() -> Result<Vec<rstream_rclone::RemoteInfo>, String> {
    backend::list_rclone_remotes()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn rclone_providers_list() -> Result<Vec<rstream_rclone::ProviderInfo>, String> {
    backend::list_rclone_providers()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn rclone_setup_remote(req: rstream_rclone::RemoteSetupRequest) -> Result<String, String> {
    backend::setup_rclone_remote(req)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn rclone_import_conf(raw_ini: String) -> Result<Vec<rstream_rclone::RemoteInfo>, String> {
    tokio::task::spawn_blocking(move || rstream_rclone::import_config(&raw_ini))
        .await
        .map_err(|e| format!("{e}"))?
        .map_err(|e| format!("{e:#}"))?;
    backend::list_rclone_remotes()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn rclone_delete_remote(name: String) -> Result<Vec<rstream_rclone::RemoteInfo>, String> {
    tokio::task::spawn_blocking(move || {
        rstream_rclone::delete_remote(&name)?;
        backend::purge_disconnected_remote(&name);
        backend::update_settings(|cfg| {
            if cfg.default_save_target.as_deref() == Some(name.as_str()) {
                cfg.default_save_target = None;
            }
            if cfg.sync_remote.as_deref() == Some(name.as_str()) {
                cfg.sync_remote = None;
            }
        });
        Ok::<(), anyhow::Error>(())
    })
    .await
    .map_err(|e| format!("{e}"))?
    .map_err(|e| format!("{e:#}"))?;

    backend::list_rclone_remotes()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn rclone_cancel_oauth() {
    backend::cancel_rclone_oauth();
}

#[tauri::command]
pub async fn rclone_sync_now() -> Result<Value, String> {
    let (db_count, prof_count) = tokio::join!(
        backend::sync_rclone_databases(),
        backend::sync_profile_now(),
    );
    let dbs = db_count.map_err(|e| format!("{e:#}"))?;
    let prof = prof_count.unwrap_or(0);
    emit_history_updated();
    Ok(json!({ "synced_remotes": dbs, "synced_events": prof }))
}

#[tauri::command]
pub async fn watch_history_export() -> Result<String, String> {
    backend::export_watch_history()
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn watch_history_import(raw: String) -> Result<usize, String> {
    let n = backend::import_watch_history(&raw)
        .await
        .map_err(|e| format!("{e:#}"))?;
    emit_history_updated();
    Ok(n)
}

#[tauri::command]
pub async fn diagnostic_report() -> Result<String, String> {
    tokio::task::spawn_blocking(backend::diagnostic_report)
        .await
        .map_err(|e| format!("{e}"))
}

#[tauri::command]
pub fn open_external_url(url: String) {
    if !url.starts_with("https://") {
        return;
    }
    #[cfg(target_os = "android")]
    {
        let _ = crate::android::open_url(&url);
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(&url).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(&url).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .spawn();
    }
}

#[tauri::command]
pub fn set_android_back_enabled(enabled: bool) {
    #[cfg(target_os = "android")]
    let _ = crate::android::set_back_enabled(enabled);
    #[cfg(not(target_os = "android"))]
    let _ = enabled;
}

#[tauri::command]
pub fn read_clipboard_text() -> Option<String> {
    #[cfg(target_os = "android")]
    {
        crate::android::read_clipboard()
    }
    #[cfg(not(target_os = "android"))]
    {
        None
    }
}

pub fn register_commands<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.invoke_handler(tauri::generate_handler![
        app_bootstrap,
        last_played_item,
        home_data,
        catalog_row,
        posters_for,
        accent_for,
        search_catalogs,
        search_titles,
        search_history_remember_query,
        search_history_remember_item,
        search_history_clear,
        prefetch_title,
        title_details,
        title_artwork,
        episode_stills,
        set_title_saved,
        set_title_watched,
        set_episodes_watched,
        rate_title,
        forget_title,
        library_view,
        list_sources,
        play_auto,
        play_source,
        resume_media,
        play_offline_entry,
        play_demo,
        cancel_playback,
        player_action,
        player_details,
        player_online_subtitles,
        player_load_online_subtitle,
        mpv_config_load,
        mpv_config_save,
        mpv_shader_upload,
        mpv_shader_delete,
        download_missing_count,
        download_save_single,
        download_save_batch,
        download_control,
        downloads_poll,
        update_app_settings,
        check_tmdb_key,
        screen_hdr_info,
        addons_overview,
        addon_install,
        addon_remove,
        addon_update,
        addons_check_updates,
        torrent_network_info,
        torrent_leak_probe_start,
        torrent_leak_probe_stop,
        torrent_leak_probe_status,
        rclone_remotes_list,
        rclone_providers_list,
        rclone_setup_remote,
        rclone_import_conf,
        rclone_delete_remote,
        rclone_cancel_oauth,
        rclone_sync_now,
        watch_history_export,
        watch_history_import,
        diagnostic_report,
        open_external_url,
        set_android_back_enabled,
        read_clipboard_text,
    ])
}
