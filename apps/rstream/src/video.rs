//! Native video surface bridge for Tauri v2:
//! - Desktop: embeds `libmpv` underneath Tauri's `WebviewWindow` via `veylo-video-surface`
//!   (`GtkGLArea` on Linux, `HWND_BOTTOM` child window + D3D11/HDR10 on Windows, Core Animation
//!   EDR layer on macOS), dispatching GTK/Win32/AppKit mutations safely onto the main UI thread.
//! - Android: drives `RStreamVideo.kt`'s `SurfaceView` below the Android `WebView`.

use crate::engine::Live;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, OnceLock,
};

static ATTACHED_SESSION: AtomicUsize = AtomicUsize::new(0);
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
#[cfg(not(target_os = "android"))]
static MAIN_WINDOW: OnceLock<tauri::WebviewWindow> = OnceLock::new();
#[cfg(target_os = "windows")]
static CACHED_HWND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

pub fn register_app(handle: tauri::AppHandle) {
    let _ = APP_HANDLE.set(handle);
}

pub fn app_handle() -> Option<&'static tauri::AppHandle> {
    APP_HANDLE.get()
}

#[cfg(not(target_os = "android"))]
pub fn register_main_window(window: tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    if let Ok(h) = window.hwnd() {
        CACHED_HWND.store(h.0 as isize, Ordering::Release);
    }
    let _ = MAIN_WINDOW.set(window);
}

#[cfg(not(target_os = "android"))]
pub fn main_window() -> Option<&'static tauri::WebviewWindow> {
    MAIN_WINDOW.get()
}

fn claim_session(slot: &AtomicUsize, session: usize) {
    slot.store(session, Ordering::SeqCst);
}

fn release_session(slot: &AtomicUsize, session: usize) -> bool {
    slot.compare_exchange(session, 0, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

#[cfg(not(target_os = "android"))]
pub fn init_opaque() {
    imp::init_opaque();
}

pub fn attach(live: &Arc<Live>, session: usize) {
    claim_session(&ATTACHED_SESSION, session);
    imp::attach(live);
}

pub fn detach(session: usize) {
    if release_session(&ATTACHED_SESSION, session) {
        imp::detach();
    }
}

pub fn layout(live: &Live) {
    imp::layout(live);
}

pub fn set_frame_rate(fps: f64) {
    imp::set_frame_rate(fps);
}

pub fn set_fullscreen(on: bool) {
    imp::set_fullscreen(on);
}

#[cfg(target_os = "windows")]
pub fn hwnd() -> Option<isize> {
    imp::window_hwnd()
}

#[cfg(target_os = "macos")]
pub fn potential_headroom() -> f64 {
    veylo_video_surface::potential_headroom(imp::host)
}

#[cfg(target_os = "macos")]
pub use veylo_video_surface::{check, hdr_check, sent_transfer};

#[cfg(not(target_os = "android"))]
impl veylo_video_surface::Player for Live {
    fn mpv(&self) -> &libmpv2::Mpv {
        &self.mpv
    }
}

#[cfg(target_os = "android")]
mod imp {
    use super::*;
    use crate::engine::Fit;

    pub fn attach(live: &Arc<Live>) {
        let _ = crate::android::video_show();
        let _ = crate::android::video_media_meta(&live.request.title, &live.request.subtitle);
        crate::android::attach_surface(live);
    }

    pub fn detach() {
        let _ = crate::android::video_hide();
    }

    pub fn layout(live: &Live) {
        let s = live.state();
        let fit = match s.fit {
            Fit::Fit => 0,
            Fit::Fill => 1,
            Fit::Stretch => 2,
        };
        let _ = crate::android::video_layout(s.aspect, fit);
    }

    pub fn set_frame_rate(fps: f64) {
        let _ = crate::android::video_frame_rate(fps);
    }

    pub fn set_fullscreen(_on: bool) {}
}

#[cfg(not(target_os = "android"))]
mod imp {
    use super::*;
    use veylo_video_surface::Host;

    fn on_ui_thread(f: impl FnOnce() + Send + 'static) {
        if let Some(app) = app_handle() {
            let _ = app.run_on_main_thread(f);
        } else {
            f();
        }
    }

    #[cfg(target_os = "windows")]
    pub fn window_hwnd() -> Option<isize> {
        let cached = CACHED_HWND.load(Ordering::Acquire);
        if cached != 0 {
            return Some(cached);
        }
        let win = main_window()?;
        let raw = win.hwnd().ok().map(|h| h.0 as isize)?;
        CACHED_HWND.store(raw, Ordering::Release);
        Some(raw)
    }

    #[cfg(not(target_os = "linux"))]
    pub fn host() -> Option<Host> {
        #[cfg(target_os = "macos")]
        {
            let win = main_window()?;
            Some(Host {
                ns_window: win.ns_window().ok()?,
            })
        }
        #[cfg(target_os = "windows")]
        {
            Some(Host {
                hwnd: window_hwnd()?,
            })
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = main_window()?;
            Some(Host)
        }
    }

    const CLEAR_PAGE: bool = cfg!(any(target_os = "linux", target_os = "windows"));

    fn set_surface_bg_on_ui(rgba: (u8, u8, u8, u8)) {
        if !CLEAR_PAGE {
            return;
        }
        let Some(win) = main_window() else { return };
        #[cfg(target_os = "linux")]
        {
            let _ = rgba;
            let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            let _ = win.with_webview(|wv| {
                let webview = wv.inner();
                clear_webkit_bg_rgba(&webview);
            });
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = win.set_background_color(Some(tauri::window::Color(
                rgba.0, rgba.1, rgba.2, rgba.3,
            )));
        }
    }

    #[cfg(target_os = "linux")]
    fn clear_webkit_bg_rgba<W: gtk::glib::object::IsA<gtk::Widget>>(webview: &W) {
        use gtk::glib::translate::ToGlibPtr;
        use gtk::prelude::*;
        #[repr(C)]
        struct GdkRgba {
            red: f64,
            green: f64,
            blue: f64,
            alpha: f64,
        }
        unsafe {
            let sym = libc::dlsym(
                libc::RTLD_DEFAULT,
                c"webkit_web_view_set_background_color".as_ptr(),
            );
            if !sym.is_null() {
                let set_bg: unsafe extern "C" fn(*mut std::ffi::c_void, *const GdkRgba) =
                    std::mem::transmute(sym);
                let ptr: *mut gtk::ffi::GtkWidget = webview.as_ref().to_glib_none().0;
                let clear = GdkRgba {
                    red: 0.0,
                    green: 0.0,
                    blue: 0.0,
                    alpha: 0.0,
                };
                set_bg(ptr.cast(), &clear);
            }
        }
        webview.as_ref().set_app_paintable(true);
        webview.as_ref().queue_draw();
    }

    #[cfg(target_os = "linux")]
    fn disable_webkit_partial_damage<W: gtk::glib::object::IsA<gtk::Widget>>(webview: &W) {
        use gtk::glib::translate::ToGlibPtr;
        use std::ffi::{c_char, c_int, c_void, CStr};
        unsafe {
            let sym = |name: &CStr| libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr());
            let (
                p_get_settings,
                p_dev_features,
                p_exp_features,
                p_all_features,
                p_len,
                p_get,
                p_ident,
                p_set,
                p_unref,
            ) = (
                sym(c"webkit_web_view_get_settings"),
                sym(c"webkit_settings_get_development_features"),
                sym(c"webkit_settings_get_experimental_features"),
                sym(c"webkit_settings_get_all_features"),
                sym(c"webkit_feature_list_get_length"),
                sym(c"webkit_feature_list_get"),
                sym(c"webkit_feature_get_identifier"),
                sym(c"webkit_settings_set_feature_enabled"),
                sym(c"webkit_feature_list_unref"),
            );
            if [p_get_settings, p_len, p_get, p_ident, p_set, p_unref]
                .iter()
                .any(|p| p.is_null())
            {
                return;
            }
            let get_settings: unsafe extern "C" fn(*mut c_void) -> *mut c_void =
                std::mem::transmute(p_get_settings);
            let list_len: unsafe extern "C" fn(*mut c_void) -> usize = std::mem::transmute(p_len);
            let list_get: unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void =
                std::mem::transmute(p_get);
            let feat_ident: unsafe extern "C" fn(*mut c_void) -> *const c_char =
                std::mem::transmute(p_ident);
            let set_enabled: unsafe extern "C" fn(*mut c_void, *mut c_void, c_int) =
                std::mem::transmute(p_set);
            let list_unref: unsafe extern "C" fn(*mut c_void) = std::mem::transmute(p_unref);

            let widget_ptr: *mut gtk::ffi::GtkWidget = webview.as_ref().to_glib_none().0;
            let settings = get_settings(widget_ptr.cast());
            if settings.is_null() {
                return;
            }
            for getter_ptr in [p_dev_features, p_exp_features, p_all_features] {
                if getter_ptr.is_null() {
                    continue;
                }
                let get_list: unsafe extern "C" fn() -> *mut c_void =
                    std::mem::transmute(getter_ptr);
                let list = get_list();
                if list.is_null() {
                    continue;
                }
                let n = list_len(list);
                for i in 0..n {
                    let feat = list_get(list, i);
                    if feat.is_null() {
                        continue;
                    }
                    let id_ptr = feat_ident(feat);
                    if id_ptr.is_null() {
                        continue;
                    }
                    if let Ok(id) = CStr::from_ptr(id_ptr).to_str() {
                        if matches!(
                            id,
                            "CollectDamage"
                                | "PropagateDamagingInformation"
                                | "UseDamagingInformationForCompositing"
                                | "UnifyDamagedRegions"
                                | "AsyncOverflowScrolling"
                                | "AsyncFrameScrolling"
                                | "ThreadedScrolling"
                                | "AlwaysUseTouchEventRegions"
                        ) {
                            set_enabled(settings, feat, 0);
                        }
                    }
                }
                list_unref(list);
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn queue_linux_redraws_on_ui(delays: &'static [u64]) {
        let Some(win) = main_window() else { return };
        let _ = win.with_webview(move |wv| {
            use gtk::prelude::*;
            let webview: gtk::Widget = wv.inner().clone().upcast();
            for &ms in delays {
                let w = webview.clone();
                gtk::glib::timeout_add_local_once(std::time::Duration::from_millis(ms), move || {
                    if let Some(p) = w.parent() {
                        p.queue_draw();
                    } else {
                        w.queue_draw();
                    }
                });
            }
        });
    }

    pub fn init_opaque() {
        on_ui_thread(|| {
            set_surface_bg_on_ui((0, 0, 0, 255));
            #[cfg(target_os = "linux")]
            {
                use gtk::prelude::*;
                static BLACK_BG_CSS: std::sync::Once = std::sync::Once::new();
                BLACK_BG_CSS.call_once(|| {
                    let provider = gtk::CssProvider::new();
                    let _ = provider.load_from_data(
                        b".rstream-black-bg { background-color: #000000; background-image: none; }",
                    );
                    if let Some(screen) = gtk::gdk::Screen::default() {
                        gtk::StyleContext::add_provider_for_screen(
                            &screen,
                            &provider,
                            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
                        );
                    }
                });
                if let Some(win) = main_window() {
                    if let Ok(vbox) = win.default_vbox() {
                        vbox.style_context().add_class("rstream-black-bg");
                    }
                    if let Some(s) = gtk::Settings::default() {
                        s.set_gtk_application_prefer_dark_theme(true);
                    }
                    let _ = win.with_webview(|wv| {
                        disable_webkit_partial_damage(&wv.inner());
                    });
                }
                queue_linux_redraws_on_ui(&[150, 350, 700]);
            }
        });
    }

    pub fn attach(live: &Arc<Live>) {
        let live = live.clone();
        #[cfg(target_os = "linux")]
        {
            if main_window().is_none() {
                live.mark_ready();
                return;
            }
            let live_cb = live.clone();
            on_ui_thread(move || {
                set_surface_bg_on_ui((0, 0, 0, 0));
                let Some(win) = main_window() else {
                    live_cb.mark_ready();
                    return;
                };
                if win
                    .with_webview({
                        let live_cb = live_cb.clone();
                        move |wv| {
                            use gtk::prelude::*;
                            let inner = wv.inner();
                            let web: gtk::Widget = inner.clone().upcast();
                            if let Some(gtk_win) =
                                web.toplevel().and_then(|t| t.downcast::<gtk::Window>().ok())
                            {
                                let vbox = web.parent().and_then(|p| p.downcast::<gtk::Box>().ok());
                                let h = Host {
                                    window: gtk_win,
                                    web: web.clone(),
                                    vbox,
                                };
                                if veylo_video_surface::attach(&h, live_cb.clone()).is_some() {
                                    clear_webkit_bg_rgba(&inner);
                                }
                                for &ms in &[150u64, 450] {
                                    let w = web.clone();
                                    gtk::glib::timeout_add_local_once(
                                        std::time::Duration::from_millis(ms),
                                        move || {
                                            if let Some(p) = w.parent() {
                                                p.queue_draw();
                                            } else {
                                                w.queue_draw();
                                            }
                                        },
                                    );
                                }
                            }
                            live_cb.mark_ready();
                        }
                    })
                    .is_err()
                {
                    live_cb.mark_ready();
                }
            });
        }
        #[cfg(not(target_os = "linux"))]
        on_ui_thread(move || {
            if let Some(h) = host() {
                let path = veylo_video_surface::attach(&h, live.clone());
                if path.is_some() {
                    set_surface_bg_on_ui((0, 0, 0, 0));
                }
            }
            live.mark_ready();
        });
    }

    pub fn detach() {
        on_ui_thread(|| {
            veylo_video_surface::detach();
            set_surface_bg_on_ui((0, 0, 0, 255));
            #[cfg(target_os = "linux")]
            queue_linux_redraws_on_ui(&[100, 350]);
            if let Some(win) = main_window() {
                let _ = win.set_fullscreen(false);
            }
        });
    }

    pub fn layout(live: &Live) {
        veylo_video_surface::layout(live, crate::backend::hdr_output());
    }

    pub fn set_frame_rate(_fps: f64) {}

    pub fn set_fullscreen(on: bool) {
        on_ui_thread(move || {
            if let Some(win) = main_window() {
                let _ = win.set_fullscreen(on);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_session_drop_does_not_detach_newer_mounted_session() {
        let slot = AtomicUsize::new(0);
        claim_session(&slot, 101);
        claim_session(&slot, 202);
        assert!(!release_session(&slot, 101));
        assert_eq!(slot.load(Ordering::SeqCst), 202);
        assert!(release_session(&slot, 202));
        assert_eq!(slot.load(Ordering::SeqCst), 0);
    }
}
