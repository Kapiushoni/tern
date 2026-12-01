//! Attaching files and images to a terminal: files copied in Explorer, images pasted from the
//! clipboard (saved to Tern's temp folder) and the cleanup of old pasted images.

use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::ipc::{InvokeBody, Request};

/// Pasted images older than this are deleted on startup.

fn paste_dir() -> PathBuf {
    std::env::temp_dir().join("Tern").join("pasted")
}

/// Paths of files copied to the clipboard (e.g. Ctrl+C in Explorer); empty if there are none.
#[tauri::command]
pub fn clipboard_files() -> Vec<String> {
    #[cfg(windows)]
    {
        use clipboard_win::{formats, get_clipboard};
        get_clipboard::<Vec<String>, _>(formats::FileList).unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// Puts files on the clipboard as Explorer does, so Ctrl+V pastes them in Explorer, in another
/// program or back in Tern. `cut`: Explorer moves them instead of copying. The paths also go on
/// as text, for pasting into a text field.
#[tauri::command]
pub fn set_clipboard_files(paths: Vec<String>, cut: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use clipboard_win::{options::NoClear, raw, Clipboard};
        if paths.is_empty() {
            return Ok(());
        }
        let _open = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        raw::empty().map_err(|e| e.to_string())?;
        raw::set_file_list(&paths).map_err(|e| e.to_string())?;
        // DROPEFFECT_MOVE (2) or DROPEFFECT_COPY | DROPEFFECT_LINK (5), as Explorer writes it.
        if let Some(fmt) = raw::register_format("Preferred DropEffect") {
            let effect: u32 = if cut { 2 } else { 5 };
            let _ = raw::set_without_clear(fmt.get(), &effect.to_le_bytes());
        }
        let _ = raw::set_string_with(&paths.join("\r\n"), NoClear);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (paths, cut);
        Err("not supported on this system".into())
    }
}

/// Saves image bytes sent as the raw request body; the `x-ext` header gives the extension.
/// Returns the saved file's path.
#[tauri::command]
pub async fn save_paste(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw image bytes".into());
    };
    let ext = request
        .headers()
        .get("x-ext")
        .and_then(|v| v.to_str().ok())
        .filter(|e| !e.is_empty() && e.len() <= 5 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or("png");
    let dir = paste_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut path = dir.join(format!("paste-{ms}.{ext}"));
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("paste-{ms}-{n}.{ext}"));
        n += 1;
    }
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Deletes pasted images older than a week. Runs in the background so startup does not wait.
/// Deletes pasted pictures older than `days` (0 = keep forever).
pub fn cleanup_old_pastes(days: u32) {
    if days == 0 {
        return;
    }
    let keep = Duration::from_secs(u64::from(days) * 24 * 60 * 60);
    std::thread::spawn(move || {
        let Ok(entries) = std::fs::read_dir(paste_dir()) else { return };
        let now = SystemTime::now();
        for e in entries.flatten() {
            let old = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age > keep);
            if old && e.path().is_file() {
                let _ = std::fs::remove_file(e.path());
            }
        }
    });
}

#[derive(serde::Serialize)]
pub struct FileInfo {
    size: u64,
    /// Last change, in milliseconds since 1970.
    modified: u64,
    is_dir: bool,
}

/// Size and date of a file, for the hover card; `None` if it does not exist.
#[tauri::command]
pub fn file_info(path: String) -> Option<FileInfo> {
    let m = std::fs::metadata(&path).ok()?;
    let modified = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some(FileInfo { size: m.len(), modified, is_dir: m.is_dir() })
}
