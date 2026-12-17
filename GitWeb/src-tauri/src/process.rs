//! Child processes for the backend code that runs in the webview: git, the AI
//! CLIs and the few system tools it calls. `src/tauri/node/childProcess.ts`
//! wraps these commands in the shape of Node's `child_process.spawn`.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::thread;

use serde::Serialize;
use tauri::ipc::Channel;

use crate::fsops::NodeError;

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum ProcessEvent {
    Stdout(String),
    Stderr(String),
    Exit { code: Option<i32>, signal: Option<String> },
}

/// Decodes UTF-8 as it streams in, holding back a character split between two
/// reads so it is not turned into two replacement characters.
fn pump(mut source: impl Read, emit: impl Fn(String)) {
    let mut buffer = [0u8; 64 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let read = match source.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&buffer[..read]);
        let complete = match std::str::from_utf8(&pending) {
            Ok(_) => pending.len(),
            Err(err) if err.error_len().is_none() => err.valid_up_to(),
            Err(_) => pending.len(),
        };
        if complete > 0 {
            let rest = pending.split_off(complete);
            emit(String::from_utf8_lossy(&pending).into_owned());
            pending = rest;
        }
    }
    if !pending.is_empty() {
        emit(String::from_utf8_lossy(&pending).into_owned());
    }
}

#[cfg(unix)]
fn exit_signal(status: &std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    status.signal().map(|signal| match signal {
        9 => "SIGKILL".to_string(),
        15 => "SIGTERM".to_string(),
        other => format!("SIG{other}"),
    })
}

#[cfg(not(unix))]
fn exit_signal(_status: &std::process::ExitStatus) -> Option<String> {
    None
}

/// Starts `program` and returns its pid. Output and the exit arrive on
/// `on_event`; the exit is sent only after both pipes are drained, as Node's
/// 'close' is. `env`, when given, replaces the environment, as in Node.
#[tauri::command(async)]
pub fn process_spawn(
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    stdin: Option<String>,
    on_event: Channel<ProcessEvent>,
) -> Result<u32, NodeError> {
    let mut command = Command::new(&program);
    command.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = &cwd {
        command.current_dir(cwd);
    }
    if let Some(env) = env {
        command.env_clear().envs(env);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // The app has no console: without this every git.exe flashes one.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command.spawn().map_err(|err| {
        // Node reports a missing cwd as ENOENT too (Windows says ERROR_DIRECTORY).
        let missing_cwd = cwd.as_ref().is_some_and(|dir| !std::path::Path::new(dir).is_dir());
        let err = if missing_cwd { std::io::Error::from(std::io::ErrorKind::NotFound) } else { err };
        NodeError::from_io(&err, "spawn", &program)
    })?;
    let pid = child.id();

    let mut child_stdin = child.stdin.take();
    let stdin_thread = thread::spawn(move || {
        if let (Some(pipe), Some(data)) = (child_stdin.as_mut(), stdin) {
            // A process that exits without reading stdin breaks the pipe; its
            // exit code already says what went wrong.
            let _ = pipe.write_all(data.as_bytes());
        }
        drop(child_stdin);
    });

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_channel = on_event.clone();
    let stdout_thread = thread::spawn(move || {
        if let Some(pipe) = stdout {
            pump(pipe, |text| {
                let _ = out_channel.send(ProcessEvent::Stdout(text));
            });
        }
    });
    let err_channel = on_event.clone();
    let stderr_thread = thread::spawn(move || {
        if let Some(pipe) = stderr {
            pump(pipe, |text| {
                let _ = err_channel.send(ProcessEvent::Stderr(text));
            });
        }
    });

    thread::spawn(move || {
        let status = child.wait();
        let _ = stdin_thread.join();
        let _ = stdout_thread.join();
        let _ = stderr_thread.join();
        let event = match status {
            Ok(status) => ProcessEvent::Exit { code: status.code(), signal: exit_signal(&status) },
            Err(_) => ProcessEvent::Exit { code: None, signal: None },
        };
        let _ = on_event.send(event);
    });

    Ok(pid)
}

/// `child.kill()`: ends this one process, not the ones it started.
#[tauri::command(async)]
pub fn process_kill(pid: u32) -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if handle.is_null() {
            return false;
        }
        let ok = TerminateProcess(handle, 1) != 0;
        CloseHandle(handle);
        ok
    }
    #[cfg(unix)]
    {
        Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
}
