//! Desktop single-instance guard & window activation over authenticated loopback (`127.0.0.1`).
//! Prevents spawning duplicate RStream processes / duplicate system tray icons when launched a
//! second time, raising the already-running main window instead.

use serde_json::{json, Value};
use std::{
    collections::hash_map::RandomState,
    hash::BuildHasher,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::Path,
    time::Duration,
};

fn try_lock_exclusive(path: &Path) -> Option<std::fs::File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(path)
            .ok()?;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        (rc == 0).then_some(file)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .open(path)
            .ok()
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        None
    }
}

fn notify_running_instance(info_path: &Path, cmd: &str) -> bool {
    let Ok(raw) = std::fs::read_to_string(info_path) else {
        return false;
    };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let Some(port) = v["port"].as_u64().and_then(|p| u16::try_from(p).ok()) else {
        return false;
    };
    let Some(token) = v["token"].as_str().filter(|t| !t.is_empty()) else {
        return false;
    };
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    if stream
        .write_all(format!("{cmd} {token}\n").as_bytes())
        .is_err()
        || stream.flush().is_err()
    {
        return false;
    }
    let mut line = String::new();
    let mut reader = BufReader::new(stream.take(64));
    reader.read_line(&mut line).is_ok() && line.trim() == "OK"
}

/// Returns `true` if this process is the primary instance for `dir`, or `false` if another
/// instance is already running (after signalling it to raise its window).
pub fn try_claim_or_activate<F>(dir: &Path, on_activate: F) -> bool
where
    F: Fn() + Send + Sync + 'static,
{
    if std::fs::create_dir_all(dir).is_err() {
        return true;
    }
    let lock_path = dir.join("instance.lock");
    let info_path = dir.join("instance.json");

    let Some(lock_file) = try_lock_exclusive(&lock_path) else {
        for _ in 0..30 {
            if notify_running_instance(&info_path, "ACTIVATE") {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        return false;
    };

    let Ok(listener) = TcpListener::bind(("127.0.0.1", 0)) else {
        std::mem::forget(lock_file);
        return true;
    };
    let Ok(addr) = listener.local_addr() else {
        std::mem::forget(lock_file);
        return true;
    };
    let port = addr.port();
    let h1 = RandomState::new().hash_one(std::process::id());
    let h2 = RandomState::new().hash_one(port);
    let token = format!("{h1:016x}{h2:016x}");

    let payload = json!({ "port": port, "token": token }).to_string();
    let _ = crate::backend::write_private_file(&info_path, payload.as_bytes());

    let activate_cmd = format!("ACTIVATE {token}");
    #[cfg(test)]
    let shutdown_cmd = format!("SHUTDOWN {token}");

    let _ = std::thread::Builder::new()
        .name("rstream-single-instance".into())
        .spawn(move || {
            let _keep_lock_alive = lock_file;
            for incoming in listener.incoming() {
                let Ok(mut stream) = incoming else { continue };
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                let mut line = String::new();
                if BufReader::new((&mut stream).take(256))
                    .read_line(&mut line)
                    .is_err()
                {
                    continue;
                }
                let trimmed = line.trim();
                if trimmed == activate_cmd {
                    let _ = stream.write_all(b"OK\n");
                    let _ = stream.flush();
                    on_activate();
                }
                #[cfg(test)]
                if trimmed == shutdown_cmd {
                    let _ = stream.write_all(b"OK\n");
                    let _ = stream.flush();
                    break;
                }
            }
        });

    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[test]
    fn second_launch_activates_first_instance_and_releases_after_exit() {
        let dir = std::env::temp_dir().join(format!(
            "rstream-single-inst-test-{}-{}",
            std::process::id(),
            RandomState::new().hash_one(1u8)
        ));
        let _ = std::fs::remove_dir_all(&dir);

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_cb = hits.clone();
        assert!(try_claim_or_activate(&dir, move || {
            hits_cb.fetch_add(1, Ordering::SeqCst);
        }));

        // Second launch in the same data dir must NOT claim primary and MUST wake the first.
        assert!(!try_claim_or_activate(&dir, || {}));
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Shut down first instance's listener & lock, then verify a fresh launch claims primary.
        assert!(notify_running_instance(&dir.join("instance.json"), "SHUTDOWN"));
        std::thread::sleep(Duration::from_millis(50));
        assert!(try_claim_or_activate(&dir, || {}));
        assert!(notify_running_instance(&dir.join("instance.json"), "SHUTDOWN"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
