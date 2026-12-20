//! What every backend call gets: where the user's data lives, and a way to
//! send events (progress, notifications) to the window.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter};

#[derive(Clone)]
enum Sink {
    App(AppHandle),
    /// Tests: the events, in order, for the test to look at.
    Recorded(Arc<Mutex<Vec<(String, Value)>>>),
}

#[derive(Clone)]
pub struct Ctx {
    pub user_data: PathBuf,
    sink: Sink,
}

impl Ctx {
    pub fn new(app: AppHandle, user_data: PathBuf) -> Self {
        Ctx { user_data, sink: Sink::App(app) }
    }

    /// A context whose events are kept for the test to read.
    #[cfg(test)]
    pub fn for_test(user_data: PathBuf) -> (Self, Arc<Mutex<Vec<(String, Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        (Ctx { user_data, sink: Sink::Recorded(events.clone()) }, events)
    }

    pub fn app(&self) -> Option<&AppHandle> {
        match &self.sink {
            Sink::App(app) => Some(app),
            Sink::Recorded(_) => None,
        }
    }

    /// Sends `payload` on `channel`, where `ipcRenderer.on(channel)` listens.
    /// Messages inside it are rendered on the way, as in results.
    pub fn emit<T: Serialize>(&self, channel: &str, payload: T) {
        let value = serde_json::to_value(payload).unwrap_or(Value::Null);
        match &self.sink {
            Sink::App(app) => {
                let _ = app.emit(channel, value);
            }
            Sink::Recorded(events) => {
                events.lock().unwrap_or_else(|p| p.into_inner()).push((channel.to_string(), value));
            }
        }
    }
}
