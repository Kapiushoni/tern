//! Old Word documents (.doc, .rtf) have no reader in the webview: they are turned into a PDF by
//! Microsoft Word (Windows) or LibreOffice, whichever is installed, and the PDF is shown instead.
//! Results are kept in Tern's temp folder, keyed by the file's path, size and change time.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Command;

fn out_dir() -> PathBuf {
    std::env::temp_dir().join("Tern").join("converted")
}

fn hide_window(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        _cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

/// The PDF made from this document (made now, or earlier if the file has not changed since).
#[tauri::command]
pub async fn office_to_pdf(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || convert(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
}

fn convert(src: &Path) -> Result<String, String> {
    let meta = std::fs::metadata(src).map_err(|e| e.to_string())?;
    let mut h = DefaultHasher::new();
    src.to_string_lossy().to_lowercase().hash(&mut h);
    meta.len().hash(&mut h);
    meta.modified().ok().hash(&mut h);
    let dir = out_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let pdf = dir.join(format!("{:016x}.pdf", h.finish()));
    if pdf.is_file() {
        return Ok(pdf.to_string_lossy().into_owned());
    }

    #[cfg(windows)]
    if with_word(src, &pdf) && pdf.is_file() {
        return Ok(pdf.to_string_lossy().into_owned());
    }
    if with_libreoffice(src, &dir, &pdf) && pdf.is_file() {
        return Ok(pdf.to_string_lossy().into_owned());
    }
    Err("no-converter".into())
}

/// Word through its COM interface, read-only and invisible. The paths go in environment
/// variables, so no file name is ever spliced into the script.
#[cfg(windows)]
fn with_word(src: &Path, pdf: &Path) -> bool {
    const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$w = New-Object -ComObject Word.Application
try {
  $w.Visible = $false
  $w.DisplayAlerts = 0
  $d = $w.Documents.Open($env:TERN_SRC, $false, $true, $false)
  try { $d.ExportAsFixedFormat($env:TERN_PDF, 17) } finally { $d.Close($false) }
} finally { $w.Quit() }
"#;
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT])
        .env("TERN_SRC", src)
        .env("TERN_PDF", pdf);
    hide_window(&mut cmd);
    cmd.output().map(|o| o.status.success()).unwrap_or(false)
}

fn soffice() -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(windows) {
        &[r"C:\Program Files\LibreOffice\program\soffice.exe", r"C:\Program Files (x86)\LibreOffice\program\soffice.exe"]
    } else if cfg!(target_os = "macos") {
        &["/Applications/LibreOffice.app/Contents/MacOS/soffice"]
    } else {
        &["/usr/bin/soffice", "/usr/bin/libreoffice", "/usr/local/bin/soffice", "/snap/bin/libreoffice"]
    };
    candidates.iter().map(PathBuf::from).find(|p| p.is_file()).or_else(|| which::which("soffice").ok())
}

/// LibreOffice names its output after the input, so it converts into a scratch folder and the
/// result is moved to its cache name.
fn with_libreoffice(src: &Path, dir: &Path, pdf: &Path) -> bool {
    let Some(exe) = soffice() else { return false };
    let scratch = dir.join(format!("lo-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&scratch);
    let mut cmd = Command::new(exe);
    cmd.args(["--headless", "--norestore", "--convert-to", "pdf", "--outdir"]).arg(&scratch).arg(src);
    hide_window(&mut cmd);
    let ok = cmd.output().map(|o| o.status.success()).unwrap_or(false);
    let made = src.file_stem().map(|s| scratch.join(s).with_extension("pdf"));
    let moved = ok && made.is_some_and(|m| std::fs::rename(&m, pdf).or_else(|_| std::fs::copy(&m, pdf).map(|_| ())).is_ok());
    let _ = std::fs::remove_dir_all(&scratch);
    moved
}
