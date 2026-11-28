// Windows release builds are a GUI app: no console window behind RStream.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

fn main() {
    rstream_lib::run();
}
