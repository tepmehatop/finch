//! Finch: screenshots for an agent. An image from the clipboard (or a dropped file) is
//! kept in the project, `<project>/tmp/finch-shots/shot-<time>.png`, where GigaCode may read
//! it (`@path`); the folder ignores itself in git (its own `.gitignore`). A copy under the
//! app's `data/shots/` lets a mod show it (`image()` reads only the app's own folder).

use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const MAX_BYTES: usize = 15 * 1024 * 1024;
const PREVIEWS_KEPT: usize = 20;

/// The file type `bytes` already are, when an agent can take them as they are.
fn kind(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else {
        None
    }
}

/// Normalize clipboard formats once, for terminal, chat and the screenshot dialog.
fn encoded(bytes: &[u8]) -> Result<(Vec<u8>, &'static str), String> {
    if bytes.len() > MAX_BYTES {
        return Err("That image is over 15 MB.".into());
    }
    let (bytes, ext) = match kind(bytes) {
        Some(ext) => (bytes.to_vec(), ext),
        None => {
            let img = image::load_from_memory(bytes)
                .map_err(|_| "That isn't an image Finch can read.".to_owned())?;
            let mut png = std::io::Cursor::new(Vec::new());
            img.write_to(&mut png, image::ImageFormat::Png)
                .map_err(|_| "Couldn't convert that image.".to_owned())?;
            (png.into_inner(), "png")
        }
    };
    if bytes.len() > MAX_BYTES {
        return Err("That image is over 15 MB.".into());
    }
    Ok((bytes, ext))
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    if let Err(e) = file.write_all(bytes) {
        let _ = std::fs::remove_file(path);
        return Err(e.to_string());
    }
    Ok(())
}

/// Don't write through a repository-provided symlink (including tmp -> /tmp).
fn project_dir(folder: &Path) -> Result<PathBuf, String> {
    if !folder.is_absolute() || !folder.is_dir() {
        return Err("The agent's working folder is unavailable.".into());
    }
    let mut dir = folder.to_owned();
    for part in ["tmp", "finch-shots"] {
        dir.push(part);
        if let Err(e) = std::fs::create_dir(&dir)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(e.to_string());
        }
        if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return Err(format!("{} must be a real folder.", dir.display()));
        }
    }
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        write_new(&ignore, b"# Finch screenshots\n*\n")?;
    } else if !ignore.symlink_metadata().is_ok_and(|m| m.is_file())
        || !std::fs::read_to_string(&ignore).is_ok_and(|s| s.lines().last() == Some("*"))
    {
        return Err("Cannot safely ignore screenshots in tmp/finch-shots.".into());
    }
    Ok(dir)
}

pub fn project_image(folder: &Path, bytes: &[u8]) -> Result<String, String> {
    let (bytes, ext) = encoded(bytes)?;
    let dir = project_dir(folder)?;
    let name = format!("shot-{}.{ext}", stamp());
    write_new(&dir.join(&name), &bytes)?;
    Ok(format!("tmp/finch-shots/{name}"))
}

/// An empty folder is a preview only. The recipient can change before Send.
pub fn keep(folder: &str, bytes: &[u8]) -> Result<Value, String> {
    if !folder.is_empty() {
        let rel = project_image(Path::new(folder), bytes)?;
        return Ok(json!({"path":Path::new(folder).join(&rel), "rel":rel}));
    }
    let (bytes, ext) = encoded(bytes)?;
    let name = format!("shot-{}.{ext}", stamp());
    let previews = crate::mods::app_dir().join("data").join("shots");
    std::fs::create_dir_all(&previews).map_err(|e| e.to_string())?;
    let path = previews.join(&name);
    write_new(&path, &bytes)?;
    prune(&previews);
    Ok(json!({ "path": path, "preview": format!("data/shots/{name}") }))
}

/// Finch: an image pasted into a Markdown document, saved in `dir` (made if missing) as
/// `image-<time>.<ext>`. Returns `{path, name}`.
pub fn save_into(dir: &str, bytes: &[u8]) -> Result<Value, String> {
    let (bytes, ext) = encoded(bytes)?;
    let dir = Path::new(dir.trim_end_matches('/'));
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = format!("image-{}.{ext}", stamp());
    let path = dir.join(&name);
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(json!({ "path": path.to_string_lossy(), "name": name }))
}

/// Keeps a file someone dropped, like a pasted image.
pub fn keep_file(folder: &str, file: &str) -> Result<Value, String> {
    if std::fs::metadata(file).is_ok_and(|m| !m.is_file() || m.len() > MAX_BYTES as u64) {
        return Err("Choose an image file of up to 15 MB.".into());
    }
    let bytes = std::fs::read(file).map_err(|_| "Couldn't read that file.".to_owned())?;
    keep(folder, &bytes)
}

fn stamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    static SERIAL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    format!(
        "{}-{}",
        now.as_nanos(),
        SERIAL.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

/// Only the newest previews stay; the project's own copies are the person's.
fn prune(dir: &Path) {
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<PathBuf> = read
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("shot-"))
        })
        .collect();
    files.sort();
    let extra = files.len().saturating_sub(PREVIEWS_KEPT);
    for p in files.into_iter().take(extra) {
        let _ = std::fs::remove_file(p);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_shot_goes_into_the_project_and_ignores_itself() {
        let dir = std::env::temp_dir().join(format!("finch-shots-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::new(2, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let v = super::keep(dir.to_str().unwrap(), png.get_ref()).unwrap();
        let path = std::path::PathBuf::from(v["path"].as_str().unwrap());
        assert!(
            path.starts_with(dir.join("tmp/finch-shots"))
                && path.extension().unwrap() == "png"
                && path.is_file()
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("tmp/finch-shots/.gitignore"))
                .unwrap()
                .lines()
                .last(),
            Some("*")
        );
        assert!(super::keep(dir.to_str().unwrap(), b"not an image").is_err());
        let second = super::keep(dir.to_str().unwrap(), png.get_ref()).unwrap();
        assert_ne!(v["path"], second["path"]);
        assert_eq!(dir.join(v["rel"].as_str().unwrap()), path);
        assert_eq!(std::fs::read(path).unwrap(), *png.get_ref());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    #[cfg(unix)]
    fn a_link_to_an_external_tmp_directory_is_refused() {
        let root = std::env::temp_dir().join(format!("shot-link-{}", super::stamp()));
        let project = root.join("project with spaces");
        std::fs::create_dir_all(&project).unwrap();
        std::os::unix::fs::symlink(&root, project.join("tmp")).unwrap();
        assert!(super::project_dir(&project).is_err());
        assert!(!root.join("finch-shots").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
