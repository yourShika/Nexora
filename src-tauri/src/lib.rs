use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_sql::{Migration, MigrationKind};

mod admin;
mod ai;
mod attach;
mod capture;
mod clip;
mod doctext;
mod files;
mod ocr;
mod interop;
mod log;
mod mcp;
mod onenote;
mod outlook;
mod package;
mod preview;
mod vault;
mod run;
mod shortcuts;
mod speech;
mod spell;
mod team;

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

// Schnellerfassung ein- oder ausblenden; der Hotkey wird im Frontend registriert (einstellbar)
#[tauri::command]
fn toggle_capture(app: AppHandle) {
    toggle(&app)
}

fn toggle(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("capture") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            let _ = w.center();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

// Pfad zum Eintragen in KI-Programme, die Nexora als MCP-Server starten
#[tauri::command]
fn mcp_command() -> Result<String, String> {
    std::env::current_exe().map(|p| p.display().to_string()).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    // Von einem KI-Programm gestartet: nur der MCP-Server, kein Fenster und keine Sperre gegen einen zweiten Start
    if std::env::args().any(|a| a == "--mcp") {
        return mcp::serve(&context.config().identifier);
    }
    let migrations = vec![
        Migration {
            version: 1,
            description: "start",
            sql: include_str!("../migrations/001_start.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "datenbanken",
            sql: include_str!("../migrations/002_datenbanken.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "suche",
            sql: include_str!("../migrations/003_suche.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "verlauf",
            sql: include_str!("../migrations/004_verlauf.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 5,
            description: "sperre",
            sql: include_str!("../migrations/005_sperre.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 6,
            description: "verzahnung",
            sql: include_str!("../migrations/006_verzahnung.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 7,
            description: "zeichnen",
            sql: include_str!("../migrations/007_zeichnen.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 8,
            description: "texterkennung",
            sql: include_str!("../migrations/008_texterkennung.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 9,
            description: "tagebuch",
            sql: include_str!("../migrations/009_tagebuch.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 10,
            description: "bereiche",
            sql: include_str!("../migrations/010_bereiche.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 11,
            description: "suchtext",
            sql: include_str!("../migrations/011_suchtext.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 12,
            description: "team",
            sql: include_str!("../migrations/012_team.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 13,
            description: "texte",
            sql: include_str!("../migrations/013_texte.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 14,
            description: "code",
            sql: include_str!("../migrations/014_code.sql"),
            kind: MigrationKind::Up,
        },
    ];

    tauri::Builder::default()
        // Zweiter Start holt nur das vorhandene Fenster nach vorn
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:nexora.db", migrations)
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        // Autostart läuft mit --hidden: dann bleibt das Fenster im Tray
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            toggle_capture,
            files::save_image,
            files::import_image,
            files::read_image,
            files::list_images,
            files::delete_images,
            ocr::ocr_image,
            doctext::list_text_attachments,
            doctext::attachment_text,
            preview::attachment_preview,
            onenote::onenote,
            onenote::onenote_ink,
            onenote::onenote_picture,
            onenote::onenote_write,
            interop::list_folder,
            interop::obsidian_write,
            interop::obsidian_rename,
            interop::obsidian_copy,
            interop::unzip_import,
            interop::drop_import,
            shortcuts::tint_shortcuts,
            spell::spell_check,
            spell::spell_suggest,
            ai::ai_key_set,
            ai::ai_key_has,
            ai::ai_models,
            ai::ai_complete,
            mcp_command,
            speech::speech_models,
            speech::speech_download,
            speech::speech_download_cancel,
            speech::speech_import_model,
            speech::speech_delete_model,
            speech::speech_start,
            speech::speech_stop,
            speech::speech_file,
            speech::speech_cleanup,
            capture::speech_devices,
            attach::export_zip,
            outlook::outlook_events,
            outlook::outlook_push,
            outlook::outlook_draft,
            outlook::outlook_open,
            outlook::outlook_drop_test,
            team::team_login,
            clip::clipboard_read,
            clip::toggle_picker,
            clip::picker_paste,
            clip::snap_layouts,
            admin::open_admin_link,
            team::team_status,
            team::team_preset,
            team::team_logout,
            team::team_request,
            team::team_file_stat,
            team::team_file_upload,
            team::team_file_download,
            team::team_file_copy,
            team::team_file_remove,
            log::log_write,
            log::log_read,
            log::log_clear,
            log::log_export,
            vault::vault_status,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_search,
            vault::vault_copy,
            files::finish_backup,
            run::shells,
            run::run_script,
            run::cancel_run,
            attach::save_attachment,
            attach::import_attachment,
            attach::open_attachment,
            attach::reveal_attachment,
            attach::read_text_file,
            attach::export_files,
            attach::save_docx,
            attach::print_pdf,
            package::export_nexora,
            package::import_nexora
        ])
        .manage(run::Runs::default())
        .manage(vault::Vault::default())
        .manage(team::Team::default())
        .manage(clip::Picker::default())
        .manage(speech::Speech::default())
        .setup(|app| {
            log::watch(app.handle());
            if !std::env::args().any(|a| a == "--hidden") {
                show(app.handle());
            }
            // Bilderordner anlegen und fürs asset-Protokoll freigeben: der Scope aus tauri.conf.json
            // greift beim allerersten Start nicht, solange der Datenordner noch fehlt
            let images = app.path().app_config_dir()?.join("bilder");
            std::fs::create_dir_all(&images)?;
            app.asset_protocol_scope().allow_directory(&images, true)?;
            // Vorschau-Seiten von Anhängen (preview.rs) ebenso
            let previews = app.path().app_config_dir()?.join("vorschau");
            std::fs::create_dir_all(&previews)?;
            app.asset_protocol_scope().allow_directory(&previews, true)?;
            let open = MenuItem::with_id(app, "open", "Öffnen", true, None::<&str>)?;
            let quick = MenuItem::with_id(app, "capture", "Schnellerfassung", true, None::<&str>)?;
            let clip = MenuItem::with_id(app, "clip", "Zwischenablage in den Eingang", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Beenden", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quick, &clip, &quit])?;
            TrayIconBuilder::with_id("main") // das Frontend tauscht das Icon nach dem Farbschema
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Nexora")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show(app),
                    "capture" => toggle(app),
                    // erledigt das Hauptfenster (Text, Bild, Passwort-Warnung)
                    "clip" => {
                        let _ = app.emit_to("main", "clipboard-to-inbox", ());
                    }
                    "quit" => {
                        // Offene Seiten speichern erst nach einer kurzen Pause beim Tippen: vor dem Beenden noch Zeit dafür geben
                        let _ = app.emit("quit", ());
                        let app = app.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(800));
                            app.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        // Haupt- und Schnellerfassungsfenster verstecken sich beim Schließen nur (Beenden über das Tray); Seitenfenster schließen wirklich
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !matches!(window.label(), "main" | "capture") {
                    return;
                }
                api.prevent_close();
                // Eine Aufnahme läuft nie unsichtbar im Tray weiter
                if window.label() == "main" && window.state::<speech::Speech>().active() {
                    let _ = window.emit("speech-keep-open", ());
                    return;
                }
                let _ = window.hide();
            }
        })
        .build(context)
        .expect("Nexora konnte nicht starten")
        // Beim Beenden auch die bw-Sitzung sperren
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<vault::Vault>().lock_now();
            }
        });
}
