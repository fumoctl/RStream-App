//! Linux: the picture in a GtkGLArea under the web view (Wayland and X11).
use crate::{Host, Path, Player};
use std::sync::Arc;
use gtk::glib::translate::ToGlibPtr;
use gtk::prelude::*;
use libmpv2_sys as sys;
use std::ffi::{c_char, c_void, CStr};

fn wayland() -> bool { gtk::gdk::Display::default().is_some_and(|d| d.type_().name().contains("Wayland")) }

pub fn candidates() -> &'static [Path] { crate::fallback::order("linux", wayland()) }

pub fn open(path: Path, host: &Host, player: &Arc<dyn Player>) -> Result<(), String> {
    match path {
        Path::GlArea => glarea::open(host, player),
        _ => Err("not a Linux path".into()),
    }
}

pub fn close(path: Path) {
    if path == Path::GlArea {
        glarea::close();
    }
}

pub fn layout(_player: &dyn Player, _hdr_output: bool) {}

/// A GDK symbol by name (the backend-specific getters are not in gtk-rs).
unsafe fn gdk_fn(name: &CStr) -> *mut c_void { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) }

/// A looked-up symbol as the function-pointer type its use site names.
unsafe fn symbol<F: Copy>(p: *mut c_void) -> F {
    assert_eq!(std::mem::size_of::<F>(), std::mem::size_of::<*mut c_void>(), "a symbol is one pointer");
    std::mem::transmute_copy(&p)
}

// ------------------------------------------------------------ GL entry points

struct Gl {
    lookup: unsafe extern "C" fn(*const c_char) -> *mut c_void,
    clear_color: unsafe extern "C" fn(f32, f32, f32, f32),
    clear: unsafe extern "C" fn(u32),
    get_integerv: unsafe extern "C" fn(u32, *mut i32),
    bind_framebuffer: unsafe extern "C" fn(u32, u32),
}

/// EGL on Wayland, GLX (or EGL) on X11; mpv resolves everything through the same lookup.
fn gl() -> Option<&'static Gl> {
    static GL: std::sync::OnceLock<Option<Gl>> = std::sync::OnceLock::new();
    GL.get_or_init(|| unsafe {
        let candidates: &[(&CStr, &CStr)] = if wayland() { &[(c"libEGL.so.1", c"eglGetProcAddress")] }
            else { &[(c"libGL.so.1", c"glXGetProcAddressARB"), (c"libGLX.so.0", c"glXGetProcAddressARB"), (c"libEGL.so.1", c"eglGetProcAddress")] };
        let lookup = candidates.iter().find_map(|(lib, sym)| {
            let existing = libc::dlsym(libc::RTLD_DEFAULT, sym.as_ptr());
            if !existing.is_null() {
                return Some(std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*const c_char) -> *mut c_void>(existing));
            }
            let h = libc::dlopen(lib.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
            if h.is_null() { return None; }
            let f = libc::dlsym(h, sym.as_ptr());
            (!f.is_null()).then(|| std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*const c_char) -> *mut c_void>(f))
        })?;
        let get = |name: &CStr| {
            let p = lookup(name.as_ptr());
            if !p.is_null() { return Some(p); }
            let d = libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr());
            (!d.is_null()).then_some(d)
        };
        Some(Gl {
            lookup,
            clear_color: symbol(get(c"glClearColor")?),
            clear: symbol(get(c"glClear")?),
            get_integerv: symbol(get(c"glGetIntegerv")?),
            bind_framebuffer: symbol(get(c"glBindFramebuffer")?),
        })
    }).as_ref()
}

unsafe extern "C" fn proc_address(_: *mut c_void, name: *const c_char) -> *mut c_void {
    if let Some(gl) = gl() {
        let p = (gl.lookup)(name);
        if !p.is_null() { return p; }
    }
    libc::dlsym(libc::RTLD_DEFAULT, name)
}

/// mpv's renderer for the current GL context; `native` lets hardware decoders hand frames to GL
/// without a copy (VAAPI over DMA-BUF).
unsafe fn create_render(player: &dyn Player, native: Option<(u32, *mut c_void)>,
                        on_update: unsafe extern "C" fn(*mut c_void), cb: *mut c_void) -> Result<*mut sys::mpv_render_context, String> {
    gl().ok_or("no OpenGL entry points")?;
    let mut init = sys::mpv_opengl_init_params { get_proc_address: Some(proc_address), get_proc_address_ctx: std::ptr::null_mut() };
    let mut params = vec![
        sys::mpv_render_param { type_: sys::mpv_render_param_type_MPV_RENDER_PARAM_API_TYPE, data: sys::MPV_RENDER_API_TYPE_OPENGL.as_ptr() as *mut c_void },
        sys::mpv_render_param { type_: sys::mpv_render_param_type_MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, data: &mut init as *mut _ as *mut c_void },
    ];
    if let Some((kind, ptr)) = native.filter(|(_, p)| !p.is_null()) { params.push(sys::mpv_render_param { type_: kind, data: ptr }); }
    params.push(sys::mpv_render_param { type_: 0, data: std::ptr::null_mut() });
    let mut render: *mut sys::mpv_render_context = std::ptr::null_mut();
    let err = sys::mpv_render_context_create(&mut render, player.mpv().ctx.as_ptr(), params.as_mut_ptr());
    if err < 0 { return Err(format!("mpv renderer: error {err}")); }
    sys::mpv_render_context_set_update_callback(render, Some(on_update), cb);
    Ok(render)
}

unsafe fn render_frame(render: *mut sys::mpv_render_context, fbo: i32, w: i32, h: i32) {
    let mut target = sys::mpv_opengl_fbo { fbo, w, h, internal_format: 0 };
    let mut flip: i32 = 1;
    let mut block: i32 = 0;
    let mut params = [
        sys::mpv_render_param { type_: sys::mpv_render_param_type_MPV_RENDER_PARAM_OPENGL_FBO, data: &mut target as *mut _ as *mut c_void },
        sys::mpv_render_param { type_: sys::mpv_render_param_type_MPV_RENDER_PARAM_FLIP_Y, data: &mut flip as *mut _ as *mut c_void },
        sys::mpv_render_param { type_: sys::mpv_render_param_type_MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, data: &mut block as *mut _ as *mut c_void },
        sys::mpv_render_param { type_: 0, data: std::ptr::null_mut() },
    ];
    let err = sys::mpv_render_context_render(render, params.as_mut_ptr());
    if fbo != 0 {
        if let Some(gl) = gl() {
            (gl.bind_framebuffer)(0x8D40, fbo as u32); // GL_FRAMEBUFFER: mpv resets to 0 on exit
        }
    }
    if err < 0 {
        eprintln!("veylo: mpv_render_context_render error {err} (fbo={fbo}, {w}x{h})");
    }
}

/// Open a DRM render node (`O_RDWR | O_CLOEXEC`) matching the active EGL display, or the connected
/// GPU in `/sys/class/drm`, so `mpv`'s VAAPI interop uses `vaGetDisplayDRM` instead of sharing
/// GDK's main-thread `wl_display*` across threads.
fn open_drm_render_node() -> Option<i32> {
    let path = unsafe { egl_drm_render_node() }
        .or_else(|| connected_drm_render_node(std::path::Path::new("/sys/class/drm")))
        .unwrap_or_else(|| "/dev/dri/renderD128".into());
    let c_path = std::ffi::CString::new(path).ok()?;
    let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC) };
    (fd >= 0).then_some(fd)
}

unsafe fn egl_drm_render_node() -> Option<String> {
    const EGL_DEVICE_EXT: i32 = 0x322C;
    const EGL_DRM_RENDER_NODE_FILE_EXT: i32 = 0x3277;

    let get_cur = gdk_fn(c"eglGetCurrentDisplay");
    let get_proc = gdk_fn(c"eglGetProcAddress");
    if get_cur.is_null() || get_proc.is_null() { return None; }
    let get_cur: unsafe extern "C" fn() -> *mut c_void = symbol(get_cur);
    let get_proc: unsafe extern "C" fn(*const c_char) -> *mut c_void = symbol(get_proc);
    let dpy = get_cur();
    if dpy.is_null() { return None; }

    let q_disp = get_proc(c"eglQueryDisplayAttribEXT".as_ptr());
    let q_dev = get_proc(c"eglQueryDeviceStringEXT".as_ptr());
    if q_disp.is_null() || q_dev.is_null() { return None; }
    let q_disp: unsafe extern "C" fn(*mut c_void, i32, *mut isize) -> u32 = symbol(q_disp);
    let q_dev: unsafe extern "C" fn(*mut c_void, i32) -> *const c_char = symbol(q_dev);

    let mut dev: isize = 0;
    if q_disp(dpy, EGL_DEVICE_EXT, &mut dev) == 0 || dev == 0 { return None; }
    let node = q_dev(dev as *mut c_void, EGL_DRM_RENDER_NODE_FILE_EXT);
    if node.is_null() { return None; }
    let s = CStr::from_ptr(node).to_str().ok()?.trim();
    (!s.is_empty()).then(|| s.to_owned())
}

fn connected_drm_render_node(sys_drm: &std::path::Path) -> Option<String> {
    let mut entries: Vec<_> = std::fs::read_dir(sys_drm).ok()?.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some((card, _)) = name.split_once('-') else { continue };
        if !card.strip_prefix("card").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
            continue;
        }
        let Ok(status) = std::fs::read_to_string(entry.path().join("status")) else { continue };
        if status.trim() != "connected" { continue; }
        let Ok(drm_nodes) = std::fs::read_dir(sys_drm.join(card).join("device/drm")) else { continue };
        let mut renders: Vec<String> = drm_nodes
            .flatten()
            .filter_map(|n| {
                let s = n.file_name().to_string_lossy().into_owned();
                s.starts_with("renderD").then_some(s)
            })
            .collect();
        renders.sort();
        if let Some(render) = renders.into_iter().next() {
            return Some(format!("/dev/dri/{render}"));
        }
    }
    None
}

// ------------------------------------------------------------ GtkGLArea under the WebView

mod glarea {
    use super::*;
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct Video {
        overlay: gtk::Overlay,
        area: gtk::GLArea,
        /// The WebKit view over it, repainted with every frame (it has its own GDK window).
        web: gtk::Widget,
        render: *mut sys::mpv_render_context,
        /// Keeps `MPV_RENDER_PARAM_DRM_DISPLAY_V2` and its `render_fd` alive until `render` is freed.
        drm: Option<Box<sys::mpv_opengl_drm_params_v2>>,
        /// Keeps the mpv core alive until the render context is freed (mpv requires that order).
        player: Option<Arc<dyn Player>>,
    }
    thread_local! { static VIDEO: RefCell<Option<Video>> = const { RefCell::new(None) }; }
    static REDRAW_QUEUED: AtomicBool = AtomicBool::new(false);

    /// Put the GL area under the web view, once: the web view sits in an overlay above it.
    fn install(host: &Host) -> Result<(), String> {
        if VIDEO.with(|v| v.borrow().is_some()) { return Ok(()); }
        let web = host.web.clone();
        let (overlay, area) = if let Some(overlay) = web.parent().and_then(|p| p.downcast::<gtk::Overlay>().ok()) {
            overlay.style_context().add_class("rstream-black-bg");
            let area = if let Some(existing) = overlay.child().and_then(|c| c.downcast::<gtk::GLArea>().ok()) {
                existing
            } else {
                if let Some(old) = overlay.child() {
                    overlay.remove(&old);
                }
                let area = gtk::GLArea::new();
                area.set_auto_render(false);
                area.set_has_alpha(false);
                area.set_can_focus(false);
                area.set_sensitive(false);
                area.set_hexpand(true);
                area.set_vexpand(true);
                overlay.add(&area);
                area.show();
                area
            };
            if web.parent().is_none() {
                web.set_hexpand(true);
                web.set_vexpand(true);
                web.set_halign(gtk::Align::Fill);
                web.set_valign(gtk::Align::Fill);
                if let Some(rgba) = gtk::gdk::Screen::default().and_then(|s| s.rgba_visual()) {
                    web.set_visual(Some(&rgba));
                }
                overlay.add_overlay(&web);
                overlay.set_overlay_pass_through(&web, false);
                web.show();
            }
            (overlay, area)
        } else {
            let vbox = host.vbox.clone().ok_or("no box holding the web view")?;
            let area = gtk::GLArea::new();
            area.set_auto_render(false);
            area.set_has_alpha(false);
            area.set_can_focus(false);
            area.set_sensitive(false);
            area.set_hexpand(true);
            area.set_vexpand(true);
            let overlay = gtk::Overlay::new();
            overlay.style_context().add_class("rstream-black-bg");
            overlay.set_hexpand(true);
            overlay.set_vexpand(true);
            web.set_hexpand(true);
            web.set_vexpand(true);
            web.set_halign(gtk::Align::Fill);
            web.set_valign(gtk::Align::Fill);
            vbox.remove(&web);
            if let Some(rgba) = gtk::gdk::Screen::default().and_then(|s| s.rgba_visual()) {
                web.set_visual(Some(&rgba));
            }
            overlay.add(&area);
            overlay.add_overlay(&web);
            overlay.set_overlay_pass_through(&web, false);
            // Tauri v2's `tauri-runtime-wry` `undecorated_resizing` downcasts `web.parent().parent()`
            // to `gtk::Window` on every left-click/touch, so `overlay` must sit directly under `window`.
            if vbox.parent().as_ref() == Some(host.window.upcast_ref::<gtk::Widget>()) {
                host.window.remove(&vbox);
                host.window.add(&overlay);
            } else {
                vbox.pack_start(&overlay, true, true, 0);
            }
            overlay.show_all();
            (overlay, area)
        };
        area.connect_render(|area, _| { draw(area); gtk::glib::Propagation::Stop });
        area.connect_unrealize(|_| free_render());
        VIDEO.with(|v| *v.borrow_mut() = Some(Video { overlay, area, web, render: std::ptr::null_mut(), drm: None, player: None }));
        Ok(())
    }

    pub fn open(host: &Host, player: &Arc<dyn Player>) -> Result<(), String> {
        install(host)?;
        free_render();
        VIDEO.with(|v| {
            let mut v = v.borrow_mut();
            let v = v.as_mut().ok_or("no GL area")?;
            // Just put in place: realize it now, which creates its GL context.
            v.area.realize();
            v.area.make_current();
            if let Some(e) = v.area.error() { return Err(format!("GL unavailable: {e}")); }
            let mut drm = open_drm_render_node().map(|render_fd| {
                Box::new(sys::mpv_opengl_drm_params_v2 {
                    fd: -1,
                    crtc_id: 0,
                    connector_id: 0,
                    atomic_request_ptr: std::ptr::null_mut(),
                    render_fd,
                })
            });
            let native = if let Some(params) = drm.as_deref_mut() {
                Some((
                    sys::mpv_render_param_type_MPV_RENDER_PARAM_DRM_DISPLAY_V2,
                    params as *mut sys::mpv_opengl_drm_params_v2 as *mut c_void,
                ))
            } else if !wayland() {
                gtk::gdk::Display::default().map(|d| unsafe {
                    let f = gdk_fn(c"gdk_x11_display_get_xdisplay");
                    let p = if f.is_null() { std::ptr::null_mut() } else {
                        let f: unsafe extern "C" fn(*mut gtk::gdk::ffi::GdkDisplay) -> *mut c_void = std::mem::transmute(f);
                        f(d.to_glib_none().0)
                    };
                    (sys::mpv_render_param_type_MPV_RENDER_PARAM_X11_DISPLAY, p)
                })
            } else {
                None
            };
            let render = match unsafe { create_render(&**player, native, on_update, std::ptr::null_mut()) } {
                Ok(r) => r,
                Err(e) => {
                    if let Some(d) = drm.take() {
                        if d.render_fd >= 0 { unsafe { libc::close(d.render_fd); } }
                    }
                    return Err(e);
                }
            };
            v.render = render;
            v.drm = drm;
            v.player = Some(player.clone());
            v.area.queue_render();
            v.overlay.queue_draw();
            v.web.queue_draw();
            Ok(())
        })
    }

    pub fn close() { free_render(); }

    fn free_render() {
        let player = VIDEO.with(|v| {
            let Ok(mut v) = v.try_borrow_mut() else { return None };
            let v = v.as_mut()?;
            if !v.render.is_null() {
                if v.area.is_realized() {
                    v.area.make_current();
                }
                unsafe {
                    sys::mpv_render_context_set_update_callback(v.render, None, std::ptr::null_mut());
                    sys::mpv_render_context_free(v.render);
                }
                v.render = std::ptr::null_mut();
                v.area.queue_render();
                v.overlay.queue_draw();
                v.web.queue_draw();
            }
            if let Some(d) = v.drm.take() {
                if d.render_fd >= 0 { unsafe { libc::close(d.render_fd); } }
            }
            v.player.take()
        });
        // Destroying the core waits for its threads: never on the UI thread.
        if let Some(player) = player { std::thread::spawn(move || drop(player)); }
    }

    /// From mpv's threads: a frame or VO dispatch task is due. Run `mpv_render_context_update`
    /// directly here (even when the window is occluded and GDK skips `GtkGLArea::render`) so
    /// `mpv`'s `mp_dispatch_queue` never blocks, and only queue a redraw when a new frame exists.
    unsafe extern "C" fn on_update(_: *mut c_void) {
        if REDRAW_QUEUED.swap(true, Ordering::AcqRel) { return; }
        gtk::glib::source::idle_add_full(gtk::glib::Priority::DEFAULT_IDLE, || {
            REDRAW_QUEUED.store(false, Ordering::Release);
            VIDEO.with(|v| if let Ok(v) = v.try_borrow() {
                if let Some(v) = v.as_ref().filter(|v| !v.render.is_null()) {
                    let frame_due = if v.area.is_realized() {
                        let prev = gtk::gdk::GLContext::current();
                        v.area.make_current();
                        let flags = unsafe { sys::mpv_render_context_update(v.render) };
                        match prev {
                            Some(ctx) => ctx.make_current(),
                            None => gtk::gdk::GLContext::clear_current(),
                        }
                        (flags & sys::mpv_render_update_flag_MPV_RENDER_UPDATE_FRAME as u64) != 0
                    } else {
                        true
                    };
                    if frame_due {
                        v.area.queue_render();
                        v.overlay.queue_draw();
                        v.web.queue_draw();
                    }
                }
            });
            gtk::glib::ControlFlow::Break
        });
    }

    fn draw(area: &gtk::GLArea) {
        let Some(gl) = gl() else { return };
        VIDEO.with(|v| {
            let render = v.borrow().as_ref().map(|v| v.render).unwrap_or(std::ptr::null_mut());
            unsafe {
                (gl.clear_color)(0.0, 0.0, 0.0, 1.0);
                (gl.clear)(0x4000); // GL_COLOR_BUFFER_BIT
                if render.is_null() {
                    return;
                }
                let _ = sys::mpv_render_context_update(render);
                let mut fbo = 0;
                (gl.get_integerv)(0x8CA6, &mut fbo); // GL_DRAW_FRAMEBUFFER_BINDING: GtkGLArea's own
                let scale = area.scale_factor();
                let (w, h) = (area.allocated_width() * scale, area.allocated_height() * scale);
                render_frame(render, fbo, w, h);
                sys::mpv_render_context_report_swap(render);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::connected_drm_render_node;

    #[test]
    fn connected_drm_node_prefers_active_output_over_headless_igpu() {
        let root = std::env::temp_dir().join(format!("rstream-drm-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("card0/device/drm/renderD129")).unwrap();
        std::fs::create_dir_all(root.join("card0-DP-1")).unwrap();
        std::fs::write(root.join("card0-DP-1/status"), "disconnected\n").unwrap();

        std::fs::create_dir_all(root.join("card1/device/drm/renderD128")).unwrap();
        std::fs::create_dir_all(root.join("card1-DP-2")).unwrap();
        std::fs::write(root.join("card1-DP-2/status"), "connected\n").unwrap();

        assert_eq!(connected_drm_render_node(&root).as_deref(), Some("/dev/dri/renderD128"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
