mod attach;
mod files;
mod fonts;
mod fs;
mod git;
mod hooks;
mod lsp;
mod office;
mod preview;
mod plugin_host;
mod plugins;
mod pty;
mod search;
mod session;
mod settings;
mod tools;
mod voice;
mod watch;

use tauri::Manager;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(pty::PtyState::default())
        .manage(watch::WatchState::default())
        .manage(voice::VoiceState::default())
        .manage(search::SearchState::default())
        .manage(preview::PreviewState::default())
        .manage(plugin_host::PluginHostState::default())
        .manage(lsp::LspState::default())
        .setup(|app| {
            pty::allow_ctrl_c();
            voice::init();
            let state = hooks::start(app.handle());
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            attach::clipboard_files,
            attach::set_clipboard_files,
            office::office_to_pdf,
            attach::save_paste,
            attach::file_info,
            files::read_text,
            files::write_text,
            files::create_entry,
            files::rename_entry,
            files::move_entry,
            files::copy_into,
            files::trash_entry,
            files::reveal_entry,
            git::git_status,
            watch::watch_set,
            fonts::system_fonts,
            fs::list_dir,
            fs::initial_dir,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_write_bytes,
            pty::pty_resize,
            pty::pty_kill,
            session::session_load,
            session::session_save,
            session::claude_session_exists,
            settings::settings_path,
            settings::settings_read,
            settings::settings_write,
            settings::settings_runtime,
            settings::claude_status,
            settings::claude_install_command,
            search::list_files,
            search::search_text,
            search::search_cancel,
            preview::preview_url,
            plugins::plugins_list,
            plugins::plugins_dir_path,
            plugins::plugin_file,
            plugins::plugin_remove,
            plugins::plugin_data_load,
            plugins::plugin_data_save,
            plugins::plugin_catalog,
            plugins::plugin_install,
            plugins::plugin_install_dir,
            plugins::plugin_fs_read,
            plugins::plugin_fs_write,
            plugins::plugin_fs_list,
            plugins::plugin_run,
            plugins::plugin_fetch,
            plugin_host::plugin_backend_start,
            plugin_host::plugin_backend_stop,
            plugin_host::plugin_backend_send,
            lsp::lsp_start,
            lsp::lsp_send,
            lsp::lsp_stop,
            tools::ide_list,
            tools::ide_open,
            tools::open_url,
            tools::run_detect,
            tools::run_candidates,
            tools::run_save,
            voice::voice_models,
            voice::voice_mics,
            voice::voice_download,
            voice::voice_download_cancel,
            voice::voice_pending,
            voice::voice_pending_done,
            voice::voice_delete_model,
            voice::voice_start,
            voice::voice_stop,
            voice::voice_cancel,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Tern");
}
