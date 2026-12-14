use crate::store::{err, Answer, Store};
use std::{env, fs, path::Path, process::Command, thread, time::Duration};
use tauri::Manager;

#[cfg(windows)]
fn editors() -> std::io::Result<Vec<u32>> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    };
    // 快照只读取进程名和编号，不打开编辑器进程。
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE { return Err(std::io::Error::last_os_error()); }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry);
        let mut found = Vec::new();
        while more != 0 {
            let len = entry.szExeFile.iter().position(|v| *v == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
            if name.eq_ignore_ascii_case("UE4Editor.exe") || name.eq_ignore_ascii_case("UnrealEditor.exe") {
                found.push(entry.th32ProcessID);
            }
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        Ok(found)
    }
}

#[cfg(not(windows))]
fn editors() -> std::io::Result<Vec<u32>> { Ok(Vec::new()) }

pub fn run(dir: &Path) -> Answer<()> {
    let lock = fs::File::options().write(true).create(true).truncate(false)
        .open(dir.join("monitor.lock")).map_err(err)?;
    if lock.try_lock().is_err() { return Ok(()); }
    let db = Store::open(dir).map_err(err)?;
    let mut old = Vec::new();
    while db.get("watch").map_err(err)?.as_deref() == Some("1") {
        if let Ok(pids) = editors() {
            if pids.iter().any(|pid| !old.contains(pid)) {
                Command::new(env::current_exe().map_err(err)?).arg("--editor").spawn().map_err(err)?;
            }
            old = pids;
        }
        thread::sleep(Duration::from_secs(4));
    }
    Ok(())
}

#[cfg(windows)]
fn startup(value: Option<bool>) -> Answer<bool> {
    use windows_registry::CURRENT_USER;
    const PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const NAME: &str = "LogDock";
    let command = format!("\"{}\" --watch",env::current_exe().map_err(err)?.display());
    // 只操作当前账号，不覆盖其他路径的同名项。
    let old = match CURRENT_USER.open(PATH).and_then(|key| key.get_string(NAME)) {
        Ok(text) => Some(text),
        Err(e) if e.code().0 as u32 == 0x80070002 => None,
        Err(e) => return Err(err(e)),
    };
    if old.as_ref().is_some_and(|s| !s.eq_ignore_ascii_case(&command)) {
        return Err("已有其他位置的 LogDock 启动项，请先在原程序中关闭".into());
    }
    match value {
        Some(true) if old.is_none() => CURRENT_USER.create(PATH).and_then(|key| key.set_string(NAME, &command)).map_err(err)?,
        Some(false) if old.is_some() => CURRENT_USER.options().write().open(PATH).and_then(|key| key.remove_value(NAME)).map_err(err)?,
        _ => {}
    }
    Ok(value.unwrap_or(old.is_some()))
}

#[cfg(not(windows))]
fn startup(value: Option<bool>) -> Answer<bool> {
    if value == Some(true) { Err("仅支持 Windows 编辑器联动".into()) } else { Ok(false) }
}

#[tauri::command]
pub fn auto_start(app: tauri::AppHandle, enabled: Option<bool>) -> Answer<bool> {
    let Some(enable) = enabled else { return startup(None); };
    let db = app.state::<crate::State>();
    let db = db.db.lock().map_err(err)?;
    if enable {
        if db.get("editor").map_err(err)?.is_none() { return Err("请先指定编辑器日志".into()); }
        startup(Some(true))?;
        let result = db.set("watch","1").map_err(err).and_then(|_| {
            Command::new(env::current_exe().map_err(err)?).arg("--watch").spawn().map_err(err)
        });
        if let Err(e) = result {
            let _ = startup(Some(false));
            let _ = db.set("watch","0");
            return Err(e);
        }
    } else {
        startup(Some(false))?;
        db.set("watch","0").map_err(err)?;
    }
    Ok(enable)
}
