//! Local opt-in session diagnostics shared by the window and the independently
//! running core. Only pass fixed categories, counts and pseudonyms here.
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{OnceLock, mpsc},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const LIMIT: u64 = 2 * 1024 * 1024;
pub const LOG: &str = "session-recovery.log";
pub const FLAG: &str = "session-recovery.enabled";

struct Writer {
    queue: mpsc::SyncSender<Message>,
}

enum Message {
    Line(SystemTime, &'static str, Value),
    Flush(mpsc::Sender<()>),
}

static WRITER: OnceLock<Writer> = OnceLock::new();

pub fn init(dir: PathBuf, source: &'static str) {
    let (queue, rx) = mpsc::sync_channel(512);
    // No disk IO on the registry lock or GPUI's render thread.
    if std::thread::Builder::new()
        .name("session-log".into())
        .spawn(move || {
            while let Ok(msg) = rx.recv() {
                match msg {
                    Message::Line(at, name, data) => {
                        if let Ok(flag) = private(&dir.join(FLAG), false) {
                            if flag.metadata().and_then(|m| m.modified()).is_ok_and(|start| at < start) {
                                continue;
                            }
                            let ms = at.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
                            let row =
                                json!({"ms":ms,"source":source,"pid":std::process::id(),"event":name,"data":data});
                            let mut bytes = row.to_string().into_bytes();
                            bytes.push(b'\n');
                            let _ = append(&dir, flag, &bytes);
                        }
                    }
                    Message::Flush(tx) => {
                        let _ = tx.send(());
                    }
                }
            }
        })
        .is_ok()
    {
        let _ = WRITER.set(Writer { queue });
    }
}

pub fn event(name: &'static str, data: Value) {
    let Some(writer) = WRITER.get() else { return };
    let _ = writer.queue.try_send(Message::Line(SystemTime::now(), name, data));
}

pub fn flush() {
    if let Some(writer) = WRITER.get() {
        let (tx, rx) = mpsc::channel();
        if writer.queue.try_send(Message::Flush(tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_millis(600));
        }
    }
}

pub fn tag(id: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(id.as_bytes()))[..16].to_owned()
}

pub fn private(path: &Path, create: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(create).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 || meta.mode() & 0o077 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    Ok(file)
}

fn append(dir: &Path, flag: File, bytes: &[u8]) -> io::Result<()> {
    // Serialize app/core writers. Re-check after locking in case logging was
    // disabled while this worker was waiting behind another writer.
    flag.lock()?;
    if !dir.join(FLAG).is_file() {
        return Ok(());
    }
    let mut file = private(&dir.join(LOG), true)?;
    let len = file.seek(SeekFrom::End(0))?;
    if len + bytes.len() as u64 > LIMIT {
        file.seek(SeekFrom::End(-((LIMIT / 2) as i64)))?;
        let mut tail = Vec::new();
        file.read_to_end(&mut tail)?;
        let start = tail.iter().position(|&b| b == b'\n').map_or(tail.len(), |i| i + 1);
        file.rewind()?;
        file.write_all(&tail[start..])?;
        file.set_len((tail.len() - start) as u64)?;
    }
    file.write_all(bytes)?;
    file.sync_data()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn bounded_private_log_stops_with_flag_and_never_follows_links() {
        let dir = std::env::temp_dir().join(format!("finch-log-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let flag = dir.join(FLAG);
        let log = dir.join(LOG);
        assert!(private(&flag, false).is_err());
        let row = b"{\"ok\":true}\n";
        append(&dir, private(&flag, true).unwrap(), row).unwrap();
        let large = row.repeat((LIMIT as usize) / row.len());
        fs::write(&log, large).unwrap();
        append(&dir, private(&flag, false).unwrap(), row).unwrap();
        let data = fs::read(&log).unwrap();
        assert!(data.len() < LIMIT as usize && data.starts_with(row) && data.ends_with(row));
        let pending = private(&flag, false).unwrap();
        fs::remove_file(&flag).unwrap();
        append(&dir, pending, row).unwrap();
        assert_eq!(fs::read(&log).unwrap(), data);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            assert_eq!(fs::metadata(&log).unwrap().permissions().mode() & 0o777, 0o600);
            symlink(&log, &flag).unwrap();
            assert!(private(&flag, false).is_err());
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
