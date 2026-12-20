//! Errors and messages that cross into the UI.
//!
//! The app's own sentences live in one place, the TypeScript catalog
//! `src/shared/i18n/messages/main.ts`, in every language. The Rust side never
//! writes them: it names one with [`msg!`] (its path under `main`, plus the
//! arguments the catalog's function takes) and `invokeRust` in
//! `src/main/desktop.ts` renders it in the user's language, wherever it sits
//! in a result or an error. Raw text (git's stderr, a server's reply) passes
//! through as it is.

use std::fmt;

use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};
use serde_json::Value;

/// One catalog message: `{ "$t": "git.folderMissing", "args": ["C:\\x"] }`
/// on the wire, a string once `invokeRust` has rendered it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Msg {
    #[serde(rename = "$t")]
    pub key: &'static str,
    pub args: Vec<Value>,
}

impl Msg {
    pub fn new(key: &'static str, args: Vec<Value>) -> Self {
        Msg { key, args }
    }
}

/// `msg!("git.folderMissing", path)`: a catalog message. Arguments are any
/// serializable value, another `msg!` included (rendered first).
#[macro_export]
macro_rules! msg {
    ($key:literal $(, $arg:expr)* $(,)?) => {
        $crate::error::Msg::new(
            $key,
            vec![$(serde_json::to_value(&$arg).expect("message argument")),*],
        )
    };
}

/// What a backend call fails with.
#[derive(Clone, Debug, PartialEq)]
pub enum AppError {
    /// One of the app's own sentences.
    Msg(Msg),
    /// Text from elsewhere (git, a server, the OS), shown as it is.
    Raw(String),
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn raw(text: impl Into<String>) -> Self {
        AppError::Raw(text.into())
    }

    /// The error as a reply field carries it: the text, or the message for the UI to render.
    pub fn to_value(&self) -> Value {
        match self {
            AppError::Msg(msg) => serde_json::to_value(msg).unwrap_or(Value::Null),
            AppError::Raw(text) => Value::String(text.clone()),
        }
    }
}

impl From<Msg> for AppError {
    fn from(msg: Msg) -> Self {
        AppError::Msg(msg)
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        AppError::Raw(err.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        AppError::Raw(err.to_string())
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AppError::Msg(msg) => write!(f, "{}({:?})", msg.key, msg.args),
            AppError::Raw(text) => f.write_str(text),
        }
    }
}

impl std::error::Error for AppError {}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            AppError::Msg(msg) => msg.serialize(serializer),
            AppError::Raw(text) => {
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("message", text)?;
                map.end()
            }
        }
    }
}

/// `bail!(msg!(...))` or `bail!("raw text")`: return the error now.
#[macro_export]
macro_rules! bail {
    ($err:expr) => {
        return Err($crate::error::AppError::from($err))
    };
}

impl From<&str> for AppError {
    fn from(text: &str) -> Self {
        AppError::Raw(text.to_string())
    }
}

impl From<String> for AppError {
    fn from(text: String) -> Self {
        AppError::Raw(text)
    }
}
