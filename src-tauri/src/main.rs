#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod log;
mod store;
mod stream;
mod timeline;
mod watcher;

use std::{collections::HashSet, env, fs, path::PathBuf, sync::{Arc,Mutex}};
use store::{Answer, Library, Rule, Source, Store, err, log_path};
use tauri::{Emitter, Manager};

struct State {
    dir: PathBuf,
    db: Mutex<Store>,
    active: Mutex<Arc<stream::Session>>,
    cache: Mutex<stream::Cache>,
    timeline: timeline::Jobs,
    allowed: Mutex<HashSet<String>>,
    pending: Mutex<Vec<String>>,
}

impl State {
    fn sources(&self, paths: Vec<String>) -> Answer<Vec<Source>> {
        let db = self.db.lock().map_err(err)?;
        let mut allowed = self.allowed.lock().map_err(err)?;
        let mut files = Vec::new();
        for path in paths {
            let source = db.describe(&path).map_err(err)?;
            allowed.insert(path);
            files.push(source);
        }
        Ok(files)
    }

    fn queue(&self, args: Vec<String>) -> Answer<()> {
        let mut paths = Vec::new();
        match args.first().map(String::as_str) {
            Some("--save-search") if args.len() == 3 => {
                self.db.lock().map_err(err)?.update_rule(&Rule {
                    label: args[1].clone(), text: args[2].clone(), exact: false, regex: false,
                },true,false)?;
            }
            Some("--set-editor") if args.len() == 2 || (args.len() == 3 && args[2] == "--auto-start") => {
                let path = log_path(PathBuf::from(&args[1]))?;
                self.db.lock().map_err(err)?.set("editor",&path).map_err(err)?;
                paths.push(path);
            }
            Some("--editor") | None => {
                if let Some(path) = self.db.lock().map_err(err)?.get("editor").map_err(err)? {
                    paths.push(path);
                }
            }
            _ => {
                for arg in args {
                    if let Ok(path) = log_path(PathBuf::from(arg)) { paths.push(path); }
                }
            }
        }
        self.pending.lock().map_err(err)?.extend(paths);
        Ok(())
    }
}

#[tauri::command]
fn pending(state: tauri::State<State>) -> Answer<Vec<Source>> {
    let paths = std::mem::take(&mut *state.pending.lock().map_err(err)?);
    state.sources(paths)
}

#[tauri::command]
async fn pick(state: tauri::State<'_,State>, editor: bool) -> Answer<Vec<Source>> {
    let dialog = rfd::AsyncFileDialog::new().add_filter("日志", &["log","txt","jsonl","ndjson","out"]);
    let files = if editor {
        dialog.set_title("指定编辑器实时日志").pick_file().await.into_iter().collect()
    } else {
        dialog.set_title("打开日志").pick_files().await.unwrap_or_default()
    };
    let paths: Vec<String> = files.iter().map(|f| log_path(f.path().to_owned())).collect::<Answer<_>>()?;
    if editor && !paths.is_empty() {
        state.db.lock().map_err(err)?.set("editor",&paths[0]).map_err(err)?;
    }
    state.sources(paths)
}

#[tauri::command]
fn library(state: tauri::State<State>, days: Option<i32>, clear: Option<bool>) -> Answer<Library> {
    let db = state.db.lock().map_err(err)?;
    if let Some(d @ (0|7|30|90)) = days { db.set("days",&d.to_string()).map_err(err)?; }
    if clear == Some(true) { db.0.execute("DELETE FROM rules WHERE saved=0",[]).map_err(err)?; }
    db.cleanup().map_err(err)?;
    db.library().map_err(err)
}

#[tauri::command]
fn rule(state: tauri::State<State>, item: Rule, saved: bool, remove: bool) -> Answer<Library> {
    let db = state.db.lock().map_err(err)?;
    db.update_rule(&item,saved,remove)?;
    db.library().map_err(err)
}

#[tauri::command]
fn sender(state: tauri::State<State>, path: String, name: String) -> Answer<()> {
    if !state.allowed.lock().map_err(err)?.contains(&path) || name.len() > 128 {
        return Err("标注无效".into());
    }
    let db = state.db.lock().map_err(err)?;
    if name.is_empty() {
        db.0.execute("DELETE FROM sender WHERE path=?1",[path]).map_err(err)?;
    } else {
        db.0.execute("INSERT OR REPLACE INTO sender VALUES (?1,?2)",[path,name]).map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
fn guides(state: tauri::State<State>) -> Answer<serde_json::Value> {
    let file = state.dir.join("guides.json");
    if !file.exists() { return Ok(serde_json::json!([])); }
    if file.metadata().map_err(err)?.len() > 8 * 1024 * 1024 { return Err("本地角色包过大".into()); }
    serde_json::from_reader(fs::File::open(file).map_err(err)?).map_err(err)
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().is_some_and(|v| v == "--watch") {
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let _ = watcher::run(&PathBuf::from(local).join("app.logdock.desktop"));
        }
        return;
    }
    let enable_monitor = args.len() == 3 && args[0] == "--set-editor" && args[2] == "--auto-start";
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app,args,_| {
            let silent = args.get(1).is_some_and(|arg| arg=="--save-search");
            if let Some(state) = app.try_state::<State>() {
                if let Err(e) = state.queue(args.into_iter().skip(1).collect()) {
                    let _ = app.emit("problem",e);
                }
                let _ = app.emit("incoming",());
            }
            if !silent {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        }))
        .setup(move |app| {
            let dir = app.path().app_local_data_dir()?;
            fs::create_dir_all(&dir)?;
            let db = Mutex::new(Store::open(&dir)?);
            let state = State { dir, db, active: Mutex::default(), cache: Mutex::default(),
                timeline: timeline::Jobs::default(), allowed: Mutex::default(), pending: Mutex::default() };
            state.queue(args).map_err(std::io::Error::other)?;
            app.manage(state);
            // 只有首次启动并明确传入开关时才启用监听。
            if enable_monitor {
                watcher::auto_start(app.handle().clone(), Some(true)).map_err(std::io::Error::other)?;
            }
            Ok(())
        })
        .on_window_event(|window,event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths,.. }) = event {
                let state = window.state::<State>();
                let args = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                if state.queue(args).is_ok() { let _ = window.emit("incoming",()); }
            }
        })
        .invoke_handler(tauri::generate_handler![
            pick, pending, guides, library, rule, sender, watcher::auto_start,
            stream::watch, stream::page, stream::visibility, stream::release_source,
            timeline::compare, timeline::cancel_compare
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 LogDock");
}
