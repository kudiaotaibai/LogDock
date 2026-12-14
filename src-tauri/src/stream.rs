use crate::{log::{Log, Progress, Query, Row, Summary}, store::{Answer,err}, State};
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}},
    thread,
    time::{Duration,Instant},
};
use tauri::ipc::Channel;

#[derive(Default)]
pub struct Session {
    id: u32,
    path: String,
    query: Query,
    log: Mutex<Option<Log>>,
    stopped: AtomicBool,
    hidden: AtomicBool,
}

#[derive(Default)]
pub struct Cache(VecDeque<(String, Query, Log)>);

impl Cache {
    fn retire(&mut self, session: &Session) {
        // 扫描中的任务不阻塞界面切换。
        let Ok(mut slot) = session.log.try_lock() else { return; };
        let Some(log) = slot.take() else { return; };
        if log.progress.size != log.progress.scanned || log.index_bytes() > 16 * 1024 * 1024 {
            return;
        }
        self.0.push_front((session.path.clone(), session.query.clone(), log));
        while self.0.len() > 3 || self.0.iter().map(|(_, _, log)| log.index_bytes()).sum::<usize>() > 16 * 1024 * 1024 {
            self.0.pop_back();
        }
    }

    fn take(&mut self, path: &str, query: &Query) -> Option<Log> {
        let index = self.0.iter().position(|(p, q, _)| p == path && q == query)?;
        self.0.remove(index).map(|(_, _, log)| log)
    }
}

#[derive(Serialize)]
pub struct Update {
    progress: Progress,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct Page {
    rows: Vec<Row>,
    context: Option<String>,
}

impl Session {
    fn run(&self, path: PathBuf, query: Query, on_update: Channel<Update>, mut summary:Option<Summary>) {
        let mut last_sent = None;
        let mut last_error = None;
        let mut tick = Instant::now();
        while !self.stopped.load(Ordering::Relaxed) {
            let hidden = self.hidden.load(Ordering::Relaxed);
            if hidden {
                thread::sleep(Duration::from_millis(350));
                continue;
            }
            let result = self.step(&path,&query,summary.take());
            let (progress,error) = match result {
                Ok(value) => (value,None),
                Err(e) => (last_sent.unwrap_or_default(), Some(e)),
            };
            let done = progress.scanned >= progress.size || error.is_some();
            if (last_sent != Some(progress) || error != last_error) &&
                (last_sent.is_none() || done || tick.elapsed() >= Duration::from_millis(100)) {
                last_sent = Some(progress);
                last_error = error.clone();
                if on_update.send(Update {progress,error}).is_err() { break; }
                tick = Instant::now();
            }
            if last_error.as_deref().is_some_and(|e| e.starts_with("正则") || e.starts_with("搜索条件")) {
                break;
            }
            if done {
                thread::sleep(Duration::from_millis(if last_error.is_some() { 1000 } else { 100 }));
            } else {
                thread::yield_now();
            }
        }
    }

    fn step(&self, path: &std::path::Path, query: &Query, summary:Option<Summary>) -> Answer<Progress> {
        let mut slot = self.log.lock().map_err(err)?;
        if self.stopped.load(Ordering::Relaxed) { return Err("已停止读取".into()); }
        if let Some(log) = slot.as_mut() {
            if log.progress.scanned == log.progress.size && !log.refresh().map_err(err)? {
                return Ok(log.progress);
            }
        } else {
            let mut log = Log::open(path,query)?;
            if let Some(hint) = summary { log.reuse(hint).map_err(err)?; }
            *slot = Some(log);
        }
        let log = slot.as_mut().unwrap();
        if let Err(e) = log.scan() {
            *slot = None;
            return Err(err(e));
        }
        Ok(log.progress)
    }
}

#[tauri::command]
pub fn watch(state: tauri::State<State>, id: u32, path: String, query: Query, on_update: Channel<Update>) -> Answer<()> {
    let mut active = state.active.lock().map_err(err)?;
    if !path.is_empty() && !state.allowed.lock().map_err(err)?.contains(&path) {
        return Err("请先打开日志".into());
    }
    active.stopped.store(true,Ordering::Relaxed);
    let mut cache = state.cache.lock().map_err(err)?;
    cache.retire(&active);
    let cached = cache.take(&path, &query);
    let summary = if cached.is_none() {
        cache.0.iter().filter(|(p, _, _)| p == &path).find_map(|(_, _, log)| log.summary())
    } else { None };
    let next = Arc::new(Session { id, path: path.clone(), query: query.clone(),
        log: Mutex::new(cached), ..Session::default() });
    *active = next.clone();
    if !path.is_empty() {
        thread::spawn(move || next.run(path.into(), query, on_update, summary));
    }
    Ok(())
}

#[tauri::command]
pub fn visibility(state: tauri::State<State>, hidden: bool) -> Answer<()> {
    state.active.lock().map_err(err)?.hidden.store(hidden,Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn release_source(state: tauri::State<State>, path:String) -> Answer<()> {
    let active = state.active.lock().map_err(err)?;
    if active.path == path {
        active.stopped.store(true,Ordering::Relaxed);
    }
    state.allowed.lock().map_err(err)?.remove(&path);
    state.cache.lock().map_err(err)?.0.retain(|(p, _, _)| p != &path);
    Ok(())
}

#[tauri::command]
pub async fn page(state: tauri::State<'_,State>, id: u32, generation: u32, start: usize, count: usize,
    detail: bool, original: Option<bool>, snippet: Option<bool>) -> Answer<Page> {
    let session = state.active.lock().map_err(err)?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = session.log.lock().map_err(err)?;
        let log = guard.as_ref().filter(|log| session.id == id && generation == log.progress.generation)
            .ok_or("日志已更新")?;
        let rows = if snippet == Some(true) {
            log.read_rows(start, count.min(41), 8192, true)
        } else if original == Some(true) {
            log.read_rows(start, if detail { 1 } else { count.min(200) },
                if detail { crate::log::LINE_CAP } else { 1024 }, true)
        } else {
            log.page(start, if detail { 1 } else { count.min(200) }, detail)
        }.map_err(err)?;
        let context = if detail && rows.first().is_some_and(|r| r.text.as_bytes().windows(2).any(|p| p.eq_ignore_ascii_case(b"id"))) {
            Some(log.context(rows[0].offset).map_err(err)?)
        } else { None };
        Ok(Page {rows, context})
    }).await.map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_checks_query_and_limits_entries() {
        let mut cache = Cache::default();
        let dir = tempfile::tempdir().unwrap();
        for i in 0..4 {
            let path = dir.path().join(format!("{i}.log"));
            std::fs::write(&path, "测试\n").unwrap();
            let mut log = Log::open(&path, &Query::default()).unwrap();
            log.scan().unwrap();
            cache.retire(&Session { path:i.to_string(), log:Mutex::new(Some(log)), ..Session::default() });
        }
        assert!(cache.take("0", &Query::default()).is_none());
        assert!(cache.take("3", &Query { filter:1, ..Query::default() }).is_none());
        assert_eq!(cache.take("3", &Query::default()).unwrap().progress.shown, 1);
    }
}
