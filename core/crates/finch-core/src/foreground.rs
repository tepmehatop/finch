//! What runs in a terminal right now: its foreground process and that
//! process's folder. Raw facts, read about twice a second; clients name and
//! draw programs themselves.

use crate::runtime::Core;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;

#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug, PartialEq)]
pub struct Foreground {
    /// The foreground process group's leader.
    pub pid: i32,
    /// Its name as the OS has it (`node`, `vim`, `sh`).
    pub name: String,
    pub argv: Vec<String>,
    /// Its working directory now (resolved by the OS).
    pub cwd: String,
    /// Finch: the session confirmed by this process or its child, independent of launch arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// The facts about `pid`, if it is still there to read.
#[cfg(target_os = "linux")]
pub fn about(pid: i32) -> Option<Foreground> {
    let name = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?.trim_end().to_string();
    let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let argv =
        cmdline.split(|b| *b == 0).filter(|a| !a.is_empty()).map(|a| String::from_utf8_lossy(a).into_owned()).collect();
    let cwd = process_cwd(pid)?;
    Some(Foreground { pid, name, argv, cwd, session_id: None })
}

/// A pseudo console has no foreground group: this is the program the
/// platform put in front, with the folder and command line Windows keeps in
/// its memory. None for a 32-bit process, whose own copy of them lives elsewhere.
#[cfg(windows)]
pub fn about(pid: i32) -> Option<Foreground> {
    use std::ffi::c_void;
    use std::mem::{MaybeUninit, size_of};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
    use windows_sys::Win32::Foundation::{HANDLE, UNICODE_STRING};
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::Threading::*;

    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid as u32) };
    if raw.is_null() {
        return None;
    }
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    let h = process.as_raw_handle() as HANDLE;
    let mut wow64 = 0;
    if unsafe { IsWow64Process(h, &mut wow64) } == 0 || wow64 != 0 {
        return None;
    }
    let read = |at: *const c_void, into: *mut c_void, len: usize| {
        let mut n = 0;
        unsafe { ReadProcessMemory(h, at, into, len, &mut n) != 0 && n == len }
    };
    fn value<T>(read: impl Fn(*const c_void, *mut c_void, usize) -> bool, at: *const c_void) -> Option<T> {
        let mut v = MaybeUninit::<T>::uninit();
        read(at, v.as_mut_ptr().cast(), size_of::<T>()).then(|| unsafe { v.assume_init() })
    }
    let text = |s: UNICODE_STRING| -> Option<Vec<u16>> {
        let mut buf = vec![0u16; s.Length as usize / 2];
        read(s.Buffer.cast(), buf.as_mut_ptr().cast(), buf.len() * 2).then_some(buf)
    };

    let mut basic: PROCESS_BASIC_INFORMATION = unsafe { std::mem::zeroed() };
    let size = size_of::<PROCESS_BASIC_INFORMATION>() as u32;
    let status =
        unsafe { NtQueryInformationProcess(h, ProcessBasicInformation, (&raw mut basic).cast(), size, &mut 0) };
    if status != 0 || basic.PebBaseAddress.is_null() {
        return None;
    }
    let peb: PEB = value(read, basic.PebBaseAddress.cast())?;
    let params: RTL_USER_PROCESS_PARAMETERS = value(read, peb.ProcessParameters.cast())?;
    // CurrentDirectory.DosPath: right after the standard handles, in what the SDK calls Reserved2.
    let dir: UNICODE_STRING = value(read, peb.ProcessParameters.cast::<u8>().wrapping_add(0x38).cast())?;
    let mut cwd = String::from_utf16(&text(dir)?).ok()?;
    if cwd.len() > 3 && cwd.ends_with('\\') {
        cwd.pop(); // Windows keeps C:\dir\; only a drive's root has one
    }
    let image = String::from_utf16(&text(params.ImagePathName)?).ok()?;
    let name = image.rsplit('\\').next().unwrap_or(&image).to_string();

    let argv = crate::platform::split_command_line(text(params.CommandLine)?)
        .ok()?
        .into_iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    Some(Foreground { pid, name, argv, cwd, session_id: None })
}

#[cfg(target_os = "macos")]
pub fn about(pid: i32) -> Option<Foreground> {
    let mut name = [0u8; 256];
    let n = unsafe { libc::proc_name(pid, name.as_mut_ptr().cast(), name.len() as u32) };
    let name = String::from_utf8_lossy(&name[..n.max(0) as usize]).into_owned();
    let cwd = process_cwd(pid)?;
    let (argv, _) = procargs(pid)?;
    Some(Foreground { pid, name, argv, cwd, session_id: None })
}

#[cfg(target_os = "linux")]
pub(crate) fn process_cwd(pid: i32) -> Option<String> {
    Some(std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?.display().to_string())
}

#[cfg(windows)]
pub(crate) fn process_cwd(pid: i32) -> Option<String> {
    about(pid).map(|p| p.cwd)
}

#[cfg(target_os = "macos")]
pub(crate) fn process_cwd(pid: i32) -> Option<String> {
    let mut vnode: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    if unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, (&raw mut vnode).cast(), size) } != size {
        return None;
    }
    let path = unsafe { std::ffi::CStr::from_ptr(vnode.pvi_cdir.vip_path.as_ptr().cast()) };
    Some(path.to_string_lossy().into_owned())
}

/// KERN_PROCARGS2: argc, the executable path, the arguments, then the
/// environment, each NUL-terminated. Returns (arguments, environment).
#[cfg(target_os = "macos")]
pub fn procargs(pid: i32) -> Option<(Vec<String>, Vec<u8>)> {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size: libc::size_t = 0;
    let call = |buf: *mut libc::c_void, size: &mut libc::size_t, mib: &mut [i32; 3]| unsafe {
        libc::sysctl(mib.as_mut_ptr(), 3, buf, size, std::ptr::null_mut(), 0)
    };
    if call(std::ptr::null_mut(), &mut size, &mut mib) != 0 || size < 4 {
        return None;
    }
    let mut buf = vec![0u8; size];
    if call(buf.as_mut_ptr().cast(), &mut size, &mut mib) != 0 {
        return None;
    }
    buf.truncate(size);
    let argc = i32::from_ne_bytes(buf.get(..4)?.try_into().ok()?) as usize;
    let mut rest = &buf[4..];
    let one = |r: &[u8]| -> Option<usize> { r.iter().position(|b| *b == 0) };
    rest = &rest[one(rest)? + 1..]; // the executable path
    while rest.first() == Some(&0) {
        rest = &rest[1..]; // its padding
    }
    let mut argv = Vec::with_capacity(argc);
    for _ in 0..argc {
        let end = one(rest)?;
        argv.push(String::from_utf8_lossy(&rest[..end]).into_owned());
        rest = &rest[end + 1..];
    }
    Some((argv, rest.to_vec()))
}

/// Turns off every mouse report mode (X10, normal, button, any; SGR, urxvt, UTF-8, pixels).
const MOUSE_OFF: &[u8] = b"\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l";

pub(crate) fn shell_root(root: &Foreground) -> bool {
    // Command and script wrappers can share their foreground group with a live agent.
    if root.argv.iter().skip(1).any(|arg| {
        (!arg.starts_with('-') && !arg.starts_with('+'))
            || matches!(arg.split('=').next(), Some("--command" | "--commands"))
            || (arg.starts_with('-') && !arg.starts_with("--") && arg[1..].contains('c'))
    }) {
        return false;
    }
    let program =
        if root.name.is_empty() { root.argv.first().map(String::as_str).unwrap_or_default() } else { &root.name };
    let name = program.rsplit('/').next().unwrap_or(program);
    matches!(name, "sh" | "bash" | "zsh" | "fish" | "nu" | "dash" | "ksh" | "tcsh")
}

impl Core {
    // Session files can live on a slow home volume. Never hold the
    // registry lock during IO or apply the result to a replacement process.
    async fn note_session(&self, id: u32, pid: u32, started: u64) {
        let found = tokio::task::spawn_blocking(move || crate::agent_resume::session_of(pid, started)).await;
        let Ok(Some(session)) = found else { return };
        let mut st = self.lock();
        if let Some(t) = st.reg.terminals.get_mut(&id)
            && t.program_started_ms == Some(started)
            && t.foreground.as_ref().map(|f| f.pid as u32).or(t.pid) == Some(pid)
            && (t.agent_session.as_ref() != Some(&session)
                || t.foreground.as_ref().is_some_and(|f| f.session_id.as_ref() != Some(&session)))
        {
            crate::session_log::event("agent.confirmed", serde_json::json!({
                "terminal":id,"foreground_pid":pid,"session":crate::session_log::tag(&session)
            }));
            t.agent_session = Some(session.clone());
            let event = t.foreground.as_mut().map(|fg| {
                fg.session_id = Some(session);
                serde_json::to_value(fg).unwrap_or_default()
            });
            self.save(&st);
            if let Some(event) = event {
                self.emit(&mut st, "foreground", id, event);
            }
        }
    }

    /// Keeps every live terminal's `foreground` current, with an event on each change.
    pub async fn watch_foreground(self: Arc<Self>) {
        let ms = std::env::var("HC_FOREGROUND_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(500);
        let mut tick: u64 = 0;
        loop {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            tick = tick.wrapping_add(1);
            let live: Vec<u32> = self.lock().reg.terminals.values().filter(|t| t.is_live()).map(|t| t.id()).collect();
            for id in live {
                self.reconcile_resume(id);
                let pgid = self.foreground(id).await;
                let now = (pgid > 0).then(|| about(pgid)).flatten();
                if let Some((pid, started)) = self.observe_foreground(id, now, tick) {
                    self.note_session(id, pid, started).await;
                }
            }
        }
    }

    fn observe_foreground(self: &Arc<Self>, id: u32, mut now: Option<Foreground>, tick: u64) -> Option<(u32, u64)> {
        let mut st = self.lock();
        if st.stopping
            || self.restart.load(std::sync::atomic::Ordering::SeqCst)
            || crate::platform::host_shutdown_in_progress()
        {
            return None;
        }
        let t = st.reg.terminals.get_mut(&id).filter(|t| t.is_live())?;
        let root = t.pid?;
        let at_shell = crate::platform::foreground_tracks_jobs()
            && now.as_ref().is_some_and(|n| Some(n.pid as u32) == t.pid && shell_root(n));
        let change = (at_shell && (t.status.is_some() || !t.records.is_empty())).then(|| {
            t.first_task_turn = None;
            crate::status::reset(t)
        });
        if let (Some(next), Some(last)) = (&mut now, &t.foreground)
            && last.pid == next.pid
            && last.name == next.name
            && last.argv == next.argv
            && !at_shell
        {
            next.session_id.clone_from(&last.session_id);
        }
        let foreground_changed = t.foreground != now;
        if let Some(f) = &now {
            t.last_cwd = Some(f.cwd.clone());
        }
        // An unreadable process (including the last poll at shutdown)
        // isn't proof the user returned to their shell.
        if foreground_changed && t.keep {
            crate::session_log::event("terminal.foreground", serde_json::json!({
                "terminal":id,"pid":now.as_ref().map(|f| f.pid),
                "state":if at_shell {"shell"} else if now.is_none() {"unknown"} else {"program"},
                "previous_session":t.agent_session.as_deref().map(crate::session_log::tag),
                "runtime_ms":t.program_started_ms.map(|ts| crate::runtime::now_ms().saturating_sub(ts))
            }));
            t.lost_foreground = if now.is_none() { t.foreground.take() } else { None };
            if at_shell {
                t.agent_exited = true;
                t.agent_session = None;
            }
        }
        let owner = now.as_ref().map_or(root, |f| f.pid as u32);
        t.foreground = now;
        let tracking = t.keep && !at_shell && crate::agent_resume::tracking(t);
        let started = t.program_started_ms.unwrap_or_default();
        let starting = t.agent_session.is_none() && crate::runtime::now_ms().saturating_sub(started) < 5000;
        let lookup = tracking && (foreground_changed || starting || tick.is_multiple_of(4));
        if tracking && foreground_changed {
            crate::session_log::event("agent.lookup", serde_json::json!({
                "terminal":id,"foreground_pid":owner,"from_root":owner==root,
                "has_saved_session":t.agent_session.is_some()
            }));
        }
        let event = foreground_changed.then(|| serde_json::to_value(&t.foreground).unwrap_or_default());
        if foreground_changed && (tracking || at_shell) {
            self.save(&st);
        } else if change.is_some() || foreground_changed {
            self.save_soon();
        }
        if let Some(change) = change {
            self.status_changed(&mut st, id, change);
        }
        if let Some(event) = event {
            self.emit(&mut st, "foreground", id, event);
        }
        // Finch: a program that turned on mouse reports and quit without turning
        // them off (an agent stopped with Ctrl+C) leaves the shell getting the
        // wheel as text ("[<65;54;23M"). Back at the shell, they are turned off.
        if foreground_changed && at_shell {
            self.output(&mut st, id, MOUSE_OFF);
        }
        // Finch: agents that show their state only on screen (GigaCode, Qwen
        // Code without title glyphs) are read here, so a state that stays
        // on screen after the output stops is seen too.
        let report = st.reg.terminals.get(&id).filter(|t| crate::title_status::reads_screen(t)).and_then(|t| {
            let rows = st.screens.get(&id)?.screen_rows();
            crate::title_status::infer_screen(t, &rows)
        });
        if let Some(report) = report {
            self.report_status(&mut st, id, &[report]);
        }
        lookup.then_some((owner, started))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_flags_keep_shell_roots_from_clearing_live_status() {
        for shell in ["sh", "bash", "zsh", "fish", "nu", "dash", "ksh", "tcsh"] {
            let mut root =
                Foreground { pid: 1, name: shell.into(), argv: vec![shell.into()], cwd: "/".into(), session_id: None };
            assert!(shell_root(&root), "{shell}");
            for arg in ["-i", "-li", "--login", "--no-config"] {
                root.argv = vec![shell.into(), arg.into()];
                assert!(shell_root(&root), "{shell} {arg}");
            }
            for arg in ["-c", "-cecho", "-ic echo", "--command", "--command=echo", "--commands", "--commands=echo"] {
                root.argv = vec![shell.into(), arg.into()];
                assert!(!shell_root(&root), "{shell} {arg}");
            }
        }
    }
}
