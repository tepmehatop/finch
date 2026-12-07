//! Finch: screenshots for an agent. An image from the clipboard (or a dropped file) is
//! kept in the project, `<project>/.finch/shots/shot-<time>.png`, where GigaCode may read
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

/// Keeps `bytes` (any image Finch can read; TIFF and BMP from the clipboard become PNG) in
/// `folder`'s shots. Returns `{path, preview}`: the project file and the app-relative copy.
pub fn keep(folder: &str, bytes: &[u8]) -> Result<Value, String> {
    let (bytes, ext) = match kind(bytes) {
        Some(ext) => (bytes.to_vec(), ext),
        None => {
            let img = image::load_from_memory(bytes).map_err(|_| "That isn't an image Finch can read.".to_owned())?;
            let mut png = std::io::Cursor::new(Vec::new());
            img.write_to(&mut png, image::ImageFormat::Png).map_err(|_| "Couldn't convert that image.".to_owned())?;
            (png.into_inner(), "png")
        }
    };
    if bytes.len() > MAX_BYTES {
        return Err("That image is over 15 MB.".into());
    }
    let folder = Path::new(folder.trim_end_matches('/'));
    if !folder.is_dir() {
        return Err(format!("{} is not a folder.", folder.display()));
    }
    let dir = folder.join(".finch").join("shots");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        let _ = std::fs::write(&ignore, "# Finch: screenshots for agents, kept out of git.\n*\n");
    }
    let name = format!("shot-{}.{ext}", stamp());
    let path = dir.join(&name);
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    let previews = crate::mods::app_dir().join("data").join("shots");
    let _ = std::fs::create_dir_all(&previews);
    let _ = std::fs::write(previews.join(&name), &bytes);
    prune(&previews);
    Ok(json!({ "path": path.to_string_lossy(), "preview": format!("data/shots/{name}") }))
}

/// Finch: an image pasted into a Markdown document, saved in `dir` (made if missing) as
/// `image-<time>.<ext>`. Returns `{path, name}`.
pub fn save_into(dir: &str, bytes: &[u8]) -> Result<Value, String> {
    let (bytes, ext) = match kind(bytes) {
        Some(ext) => (bytes.to_vec(), ext),
        None => {
            let img = image::load_from_memory(bytes).map_err(|_| "That isn't an image Finch can read.".to_owned())?;
            let mut png = std::io::Cursor::new(Vec::new());
            img.write_to(&mut png, image::ImageFormat::Png).map_err(|_| "Couldn't convert that image.".to_owned())?;
            (png.into_inner(), "png")
        }
    };
    if bytes.len() > MAX_BYTES {
        return Err("That image is over 15 MB.".into());
    }
    let dir = Path::new(dir.trim_end_matches('/'));
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = format!("image-{}.{ext}", stamp());
    let path = dir.join(&name);
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(json!({ "path": path.to_string_lossy(), "name": name }))
}

/// Keeps a file someone dropped, like a pasted image.
pub fn keep_file(folder: &str, file: &str) -> Result<Value, String> {
    let bytes = std::fs::read(file).map_err(|_| "Couldn't read that file.".to_owned())?;
    keep(folder, &bytes)
}

fn stamp() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    format!("{}{:03}", now.as_secs(), now.subsec_millis())
}

/// Only the newest previews stay; the project's own copies are the person's.
fn prune(dir: &Path) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<PathBuf> = read.flatten().map(|e| e.path()).filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("shot-"))).collect();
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
        image::RgbaImage::new(2, 2).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let v = super::keep(dir.to_str().unwrap(), png.get_ref()).unwrap();
        let path = std::path::PathBuf::from(v["path"].as_str().unwrap());
        assert!(path.starts_with(dir.join(".finch/shots")) && path.extension().unwrap() == "png" && path.is_file());
        assert_eq!(std::fs::read_to_string(dir.join(".finch/shots/.gitignore")).unwrap().lines().last(), Some("*"));
        assert!(super::keep(dir.to_str().unwrap(), b"not an image").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
