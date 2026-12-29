mod commands;
mod dictation;
mod diff;
mod git;
mod settings;
mod snapshots;
mod store;
mod watcher;

use commands::AppState;
use tauri::Manager;
use tauri::menu::{AboutMetadata, Menu, MenuItemKind, PredefinedMenuItem};

fn menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    if !cfg!(target_os = "macos") {
        return Ok(menu);
    }
    let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next() else { return Ok(menu) };
    let info = app.package_info();
    let about = PredefinedMenuItem::about(
        app,
        None,
        Some(AboutMetadata {
            name: Some(info.name.clone()),
            version: Some(info.version.to_string()),
            ..Default::default()
        }),
    )?;
    app_menu.remove_at(0)?;
    app_menu.insert(&about, 0)?;
    Ok(menu)
}

/// Move data from the original app directory on first launch.
fn migrate_data_dir(dir: &std::path::Path) {
    let Some(old) = dir.parent().map(|p| p.join("dev.redline.app")) else { return };
    // The desktop shell may have created the new directory, empty, before setup runs.
    let empty = std::fs::read_dir(dir).map(|mut d| d.next().is_none()).unwrap_or(true);
    if !empty || !old.is_dir() {
        return;
    }
    let _ = std::fs::remove_dir(dir);
    if let Err(e) = std::fs::rename(&old, dir) {
        eprintln!("easydiff: could not move {} to {}: {e}", old.display(), dir.display());
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .menu(menu)
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            migrate_data_dir(&dir);
            let state = AppState::new(store::Store::new(dir)?);
            app.manage(state.clone());
            // Reopen the last repo in the background so the window paints immediately.
            if let Some(last) = state.store.last_repo() {
                state.begin_startup_reopen();
                let handle = app.handle().clone();
                let st = state.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(e) = commands::open_repo_blocking(&handle, &st, &last) {
                        eprintln!("easydiff: could not reopen {last}: {e:#}");
                    }
                    st.finish_startup_reopen();
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::open_repo,
            commands::current_repo,
            commands::list_snapshots,
            commands::take_snapshot,
            commands::new_session,
            commands::get_diff,
            commands::get_range_stat,
            commands::get_file_contents,
            commands::search_diff,
            commands::start_dictation,
            commands::stop_dictation,
            commands::list_approvals,
            commands::set_approved,
            commands::list_comments,
            commands::upsert_comment,
            commands::delete_comment,
            commands::delete_comments,
            commands::clear_comments,
            commands::get_settings,
            commands::set_settings,
            commands::read_settings_file,
            commands::check_settings,
            commands::save_settings_file,
            commands::reset_settings,
            commands::reload_settings,
            commands::open_settings_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running EasyDiff");
}
