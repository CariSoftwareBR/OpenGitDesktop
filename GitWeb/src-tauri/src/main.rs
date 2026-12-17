// Release builds on Windows have no console window of their own.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    opengitdesktop_lib::run()
}
