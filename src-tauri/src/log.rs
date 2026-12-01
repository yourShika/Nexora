// Protokoll der App: technische Fehler als eine JSON-Zeile je Eintrag im Datenordner, zusammen höchstens etwa 2 MB.
// Was hineindarf, legt server/errorinfo.js fest. Bei Abstürzen in Rust steht hier nur die Stelle, nie die Meldung
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, TryLockError};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const MAX: u64 = 1_000_000;
const NAME: &str = "nexora.log";
const OLD: &str = "nexora.alt.log";
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Entry {
    at: u64, // Millisekunden seit 1970
    version: String,
    area: String,
    kind: String,
    code: String,
    message: String,
    place: String,
}

fn append(dir: &Path, entry: &Entry) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let file = dir.join(NAME);
    if fs::metadata(&file).is_ok_and(|m| m.len() > MAX) {
        fs::rename(&file, dir.join(OLD))?; // ersetzt die ältere Datei
    }
    let mut line = serde_json::to_vec(entry)?;
    line.push(b'\n');
    fs::OpenOptions::new().create(true).append(true).open(file)?.write_all(&line)
}

fn read(dir: &Path) -> Vec<Entry> {
    // Eine halb geschriebene Zeile (Absturz, voller Datenträger) wird übersprungen
    [OLD, NAME]
        .iter()
        .filter_map(|name| fs::read(dir.join(name)).ok())
        .flat_map(|data| String::from_utf8_lossy(&data).lines().filter_map(|line| serde_json::from_str(line).ok()).collect::<Vec<Entry>>())
        .collect()
}

fn stamp(entry: Entry) -> Entry {
    let cut = |s: String| s.chars().take(400).collect::<String>();
    let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_default();
    Entry { at, version: env!("CARGO_PKG_VERSION").into(), area: cut(entry.area), kind: cut(entry.kind), code: cut(entry.code), message: cut(entry.message), place: cut(entry.place) }
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("protokoll"))
}

// Abstürze in Rust festhalten, danach läuft alles wie bisher weiter
pub fn watch(app: &AppHandle) {
    if let Ok(dir) = dir(app) {
        catch(dir);
    }
}

fn catch(dir: PathBuf) {
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(l) = info.location() {
            // Nie warten: vielleicht ist genau beim Schreiben etwas abgestürzt
            let lock = match LOCK.try_lock() {
                Ok(l) => Some(l),
                Err(TryLockError::Poisoned(l)) => Some(l.into_inner()),
                Err(TryLockError::WouldBlock) => None,
            };
            if lock.is_some() {
                let file = l.file().rsplit(['/', '\\']).next().unwrap_or_default();
                let _ = append(&dir, &stamp(Entry { area: "programm".into(), kind: "Panic".into(), place: format!("{file}:{}:{}", l.line(), l.column()), ..Default::default() }));
            }
        }
        before(info);
    }));
}

#[tauri::command]
pub fn log_write(app: AppHandle, entry: Entry) -> Result<(), String> {
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    append(&dir(&app)?, &stamp(entry)).map_err(|e| e.to_string())
}

// Älteste zuerst
#[tauri::command]
pub async fn log_read(app: AppHandle) -> Result<Vec<Entry>, String> {
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    Ok(read(&dir(&app)?))
}

#[tauri::command]
pub fn log_clear(app: AppHandle) -> Result<(), String> {
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = dir(&app)?;
    for file in [NAME, OLD].map(|name| dir.join(name)) {
        if file.exists() {
            fs::remove_file(file).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

// Diagnose-Datei an der Stelle, die im Dialog gewählt wurde
#[tauri::command]
pub async fn log_export(app: AppHandle, target: String) -> Result<usize, String> {
    let entries = {
        let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        read(&dir(&app)?)
    };
    let data = serde_json::json!({ "app": "Nexora", "version": env!("CARGO_PKG_VERSION"), "entries": entries });
    fs::write(target, serde_json::to_vec_pretty(&data).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(entries.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absturz_nur_mit_der_stelle() {
        let dir = std::env::temp_dir().join(format!("nexora-absturz-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        catch(dir.clone());
        assert!(std::panic::catch_unwind(|| panic!("Geheim")).is_err());
        let list = read(&dir);
        assert!(list.iter().any(|e| e.kind == "Panic" && e.area == "programm" && e.place.starts_with("log.rs:")));
        assert!(!fs::read_to_string(dir.join(NAME)).unwrap().contains("Geheim"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn schreiben_wechseln_und_halbe_zeilen() {
        let dir = std::env::temp_dir().join(format!("nexora-log-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert!(read(&dir).is_empty());
        let entry = |kind: &str| stamp(Entry { area: "team".into(), kind: kind.into(), message: "x".repeat(5000), ..Default::default() });
        append(&dir, &entry("Eins")).unwrap();
        fs::OpenOptions::new().append(true).open(dir.join(NAME)).unwrap().write_all(b"{\"kind\":\"halb\n").unwrap();
        append(&dir, &entry("Zwei")).unwrap();
        let list = read(&dir);
        assert_eq!(list.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["Eins", "Zwei"]);
        assert_eq!((list[0].message.len(), list[0].version.as_str()), (400, env!("CARGO_PKG_VERSION")));
        assert!(list[0].at > 1_700_000_000_000);
        for _ in 0..6000 {
            append(&dir, &entry("Viele")).unwrap();
        }
        let size: u64 = [NAME, OLD].iter().map(|n| fs::metadata(dir.join(n)).unwrap().len()).sum();
        assert!(size < 2 * MAX + 2000, "{size}");
        assert_eq!(read(&dir).last().unwrap().kind, "Viele");
        fs::remove_dir_all(&dir).unwrap();
    }
}
