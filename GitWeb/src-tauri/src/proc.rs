//! Child processes the backend runs: git, the AI CLIs and the few system
//! tools it calls. They end with the app (see [`lifetime`]), never flash a
//! console window on Windows, and can be cancelled or timed out together with
//! everything they started.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

/// What the app starts ends with it: git, its helpers and the AI CLIs do not
/// keep running once the app closes. Programs it only opens for the user (an
/// editor, the browser) are started elsewhere and stay.
#[cfg(windows)]
pub(crate) mod lifetime {
    use std::os::windows::io::RawHandle;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// A job that kills every process in it when its last handle closes, which
    /// Windows does when the app exits, however it exits. What those processes
    /// start joins the job too.
    fn job() -> usize {
        static JOB: OnceLock<usize> = OnceLock::new();
        *JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return 0;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            job as usize
        })
    }

    pub fn prepare(command: &mut std::process::Command) {
        use std::os::windows::process::CommandExt;
        // The app has no console: without this every git.exe flashes one.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    pub fn adopt(_pid: u32, handle: Option<RawHandle>) {
        let job = job();
        if let (true, Some(handle)) = (job != 0, handle) {
            unsafe { AssignProcessToJobObject(job as _, handle as _) };
        }
    }

    pub fn released(_pid: u32) {}

    pub fn end_all() {}
}

/// Each child leads its own process group, so ending the group at exit takes
/// what it started along.
#[cfg(unix)]
pub(crate) mod lifetime {
    use std::sync::Mutex;

    static RUNNING: Mutex<Vec<u32>> = Mutex::new(Vec::new());

    fn running() -> std::sync::MutexGuard<'static, Vec<u32>> {
        RUNNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn prepare(command: &mut std::process::Command) {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    pub fn adopt(pid: u32) {
        running().push(pid);
    }

    pub fn released(pid: u32) {
        running().retain(|&running| running != pid);
    }

    pub fn end_all() {
        for &pid in running().iter() {
            unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGTERM) };
        }
    }
}

/// Called as the app exits.
pub fn end_all() {
    lifetime::end_all();
}

/// Ends `pid` and every process it started. Does not wait for it: async code
/// calls this, and whoever runs the process already waits for its exit.
pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("taskkill");
        command.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        lifetime::prepare(&mut command);
        let _ = command.spawn();
    }
    #[cfg(unix)]
    unsafe {
        // The child leads its own group (see lifetime::prepare).
        libc::kill(-(pid as libc::pid_t), libc::SIGTERM);
    }
}

/// How one process ended: what it wrote, and its exit code (None when a
/// signal ended it).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
}

#[derive(Debug)]
pub enum RunError {
    /// The program could not start; `NotFound` covers a missing program and a
    /// missing working folder alike.
    Spawn(std::io::Error),
    /// Still running after the timeout; it was killed.
    TimedOut,
}

pub type ChunkFn = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
pub struct RunOptions<'a> {
    pub cwd: Option<&'a Path>,
    /// Added to (or replacing entries of) the app's own environment.
    pub env: HashMap<String, String>,
    pub stdin: Option<Vec<u8>>,
    pub timeout: Option<Duration>,
    /// Each stderr chunk as it arrives (git writes progress there).
    pub on_stderr: Option<ChunkFn>,
    /// Each stdout chunk as it arrives.
    pub on_stdout: Option<ChunkFn>,
    /// Handed the pid right after the start, so the caller can cancel with
    /// [`kill_tree`].
    pub on_spawn: Option<Box<dyn FnOnce(u32) + Send + 'a>>,
}

// After a timeout kill: how long to wait for the process to exit before
// giving up on it (a helper that outlives the kill can hold the pipes).
const KILL_GRACE: Duration = Duration::from_secs(10);
const PIPES_GRACE: Duration = Duration::from_secs(2);

/// How many bytes at the end of `bytes` start a character that is not all
/// there yet. Looked for at the end alone: an invalid byte earlier on (a
/// Latin-1 file in a diff) says nothing about it.
fn split_character_len(bytes: &[u8]) -> usize {
    (1..=bytes.len().min(3))
        .find(|&len| {
            std::str::from_utf8(&bytes[bytes.len() - len..]).is_err_and(|err| err.valid_up_to() == 0 && err.error_len().is_none())
        })
        .unwrap_or(0)
}

/// Reads a pipe to the end into `text` as UTF-8, holding back a character
/// split between two reads so it is not turned into two replacement
/// characters. Once nobody holds `text` it only drains, so whoever still
/// writes there is not cut off.
async fn pump(mut source: impl AsyncRead + Unpin, on_chunk: Option<ChunkFn>, text: Weak<Mutex<String>>) {
    let keep = |chunk: &str| {
        let Some(text) = text.upgrade() else { return };
        if let Some(on_chunk) = &on_chunk {
            on_chunk(chunk);
        }
        text.lock().unwrap_or_else(|p| p.into_inner()).push_str(chunk);
    };
    let mut buffer = vec![0u8; 64 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let read = match source.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&buffer[..read]);
        let complete = pending.len() - split_character_len(&pending);
        if complete > 0 {
            let rest = pending.split_off(complete);
            keep(&String::from_utf8_lossy(&pending));
            pending = rest;
        }
    }
    if !pending.is_empty() {
        keep(&String::from_utf8_lossy(&pending));
    }
}

/// Runs `program` to the end and returns what it wrote. A non-zero exit is
/// not an error here: the caller reads `exit_code`.
pub async fn run(program: &str, args: &[String], options: RunOptions<'_>) -> Result<Output, RunError> {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    if let Some(cwd) = options.cwd {
        command.current_dir(cwd);
    }
    command.envs(&options.env);
    lifetime::prepare(command.as_std_mut());

    let mut child = command.spawn().map_err(|err| {
        // Windows reports a missing working folder as ERROR_DIRECTORY.
        let missing_cwd = options.cwd.is_some_and(|dir| !dir.is_dir());
        RunError::Spawn(if missing_cwd { std::io::Error::from(std::io::ErrorKind::NotFound) } else { err })
    })?;
    let pid = child.id().unwrap_or(0);
    #[cfg(windows)]
    lifetime::adopt(pid, child.raw_handle());
    #[cfg(unix)]
    lifetime::adopt(pid);
    if let Some(on_spawn) = options.on_spawn {
        on_spawn(pid);
    }

    let stdin_task = child.stdin.take().map(|mut pipe| {
        let data = options.stdin;
        tokio::spawn(async move {
            if let Some(data) = data {
                // A process that exits without reading stdin breaks the pipe;
                // its exit code already says what went wrong.
                let _ = pipe.write_all(&data).await;
            }
            drop(pipe);
        })
    });
    let (stdout, stderr) = (Arc::new(Mutex::new(String::new())), Arc::new(Mutex::new(String::new())));
    let stdout_task = tokio::spawn(pump(child.stdout.take().expect("piped stdout"), options.on_stdout, Arc::downgrade(&stdout)));
    let stderr_task = tokio::spawn(pump(child.stderr.take().expect("piped stderr"), options.on_stderr, Arc::downgrade(&stderr)));

    let finished = async {
        let status = child.wait().await;
        // What the program wrote is already in the pipes; they stay open while a
        // process it left behind (a hook's background job) holds them.
        let _ = tokio::time::timeout(PIPES_GRACE, async { tokio::join!(stdout_task, stderr_task) }).await;
        status
    };
    tokio::pin!(finished);

    let result = match options.timeout {
        None => Some(finished.as_mut().await),
        Some(timeout) => match tokio::time::timeout(timeout, finished.as_mut()).await {
            Ok(done) => Some(done),
            Err(_) => {
                kill_tree(pid);
                // Waits for the exit (so a serialized caller does not run the
                // next command while this one still holds the repository),
                // but not forever.
                let _ = tokio::time::timeout(KILL_GRACE, finished.as_mut()).await;
                None
            }
        },
    };
    lifetime::released(pid);
    if let Some(task) = stdin_task {
        task.abort();
    }
    let status = result.ok_or(RunError::TimedOut)?;
    let exit_code = status.ok().and_then(|status| status.code());
    let take = |text: Arc<Mutex<String>>| std::mem::take(&mut *text.lock().unwrap_or_else(|p| p.into_inner()));
    Ok(Output { stdout: take(stdout), stderr: take(stderr), exit_code })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shell(script: &str) -> (String, Vec<String>) {
        if cfg!(windows) {
            ("cmd".into(), vec!["/C".into(), script.into()])
        } else {
            ("sh".into(), vec!["-c".into(), script.into()])
        }
    }

    #[tokio::test]
    async fn captures_output_and_exit_code() {
        let (program, args) = shell("echo out && echo err 1>&2 && exit 3");
        let output = run(&program, &args, RunOptions::default()).await.unwrap();
        assert_eq!(output.stdout.trim(), "out");
        assert_eq!(output.stderr.trim(), "err");
        assert_eq!(output.exit_code, Some(3));
    }

    #[test]
    fn holds_back_a_split_character_even_after_an_invalid_byte() {
        let text = "ação".as_bytes();
        assert_eq!(split_character_len(text), 0);
        assert_eq!(split_character_len(&text[..2]), 1);
        assert_eq!(split_character_len(&[b"\xe9 ", &"😀".as_bytes()[..3]].concat()), 3);
        assert_eq!(split_character_len(b"caf\xff"), 0);
        assert_eq!(split_character_len(b""), 0);
    }

    #[tokio::test]
    async fn passes_stdin_and_env() {
        let program = "git";
        let args: Vec<String> = ["hash-object", "--stdin"].iter().map(|s| s.to_string()).collect();
        let output = run(program, &args, RunOptions { stdin: Some(b"hello\n".to_vec()), ..Default::default() })
            .await
            .unwrap();
        assert_eq!(output.stdout.trim(), "ce013625030ba8dba906f756967f9e9ca394464a");

        let (program, args) = shell(if cfg!(windows) { "echo %OGD_TEST%" } else { "echo $OGD_TEST" });
        let env = HashMap::from([("OGD_TEST".to_string(), "valor".to_string())]);
        let output = run(&program, &args, RunOptions { env, ..Default::default() }).await.unwrap();
        assert_eq!(output.stdout.trim(), "valor");
    }

    #[tokio::test]
    async fn a_missing_program_or_folder_is_not_found() {
        let missing = run("ogd-no-such-program", &[], RunOptions::default()).await;
        assert!(matches!(missing, Err(RunError::Spawn(err)) if err.kind() == std::io::ErrorKind::NotFound));
        let folder = Path::new("ogd-no-such-folder");
        let missing = run("git", &["--version".to_string()], RunOptions { cwd: Some(folder), ..Default::default() }).await;
        assert!(matches!(missing, Err(RunError::Spawn(err)) if err.kind() == std::io::ErrorKind::NotFound));
    }

    #[tokio::test]
    async fn times_out_and_kills() {
        let (program, args) = shell(if cfg!(windows) { "ping -n 30 127.0.0.1 >NUL" } else { "sleep 30" });
        let started = std::time::Instant::now();
        let result = run(&program, &args, RunOptions { timeout: Some(Duration::from_millis(300)), ..Default::default() }).await;
        assert!(matches!(result, Err(RunError::TimedOut)));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[tokio::test]
    async fn does_not_wait_for_what_the_program_left_running() {
        // Git runs hooks through sh, which holds the pipes for its background jobs.
        let args: Vec<String> = ["-c", "alias.leave=!echo done; sleep 12 &", "leave"].map(String::from).into();
        let started = std::time::Instant::now();
        let output = run("git", &args, RunOptions::default()).await.unwrap();
        assert_eq!((output.stdout.trim(), output.exit_code), ("done", Some(0)));
        assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
    }
}
