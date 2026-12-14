use crate::{
    log::{clean, fingerprint, preview, read_line, Query, Tags, LINE_CAP},
    store::{err, Answer},
    State,
};
use chrono::{NaiveDate, NaiveTime, TimeDelta, Timelike};
use regex::bytes::Regex;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::File,
    io::{BufReader, Read},
    sync::{atomic::{AtomicU32, Ordering}, Arc, LazyLock},
    time::Instant,
};
use tauri::ipc::Channel;

const DAY: i64 = 86400;
const PREVIEW: usize = 512;
const LIMIT: usize = 400;

// 只读行首时间，不把正文中的业务时间当成日志时间。
static PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
    r"(?-u)^\s*\[?(?:(\d{4})[-./](\d{2})[-./](\d{2})[T -])?",
    r"(\d{2})[:.](\d{2})[:.](\d{2})(?:[.,:](\d{1,9}))?",
    r"(?:([Zz])|([+-])(\d{2}):?(\d{2}))?(?:$|[\]\s,])"
)).expect("时间格式无效"));

#[derive(Default)]
pub struct Jobs(Arc<AtomicU32>);

#[derive(Deserialize)]
pub struct Input {
    path: String,
    shift: i32,
}

#[derive(Deserialize, Default)]
pub struct Window {
    from: Option<u32>,
    to: Option<u32>,
    zone: i32,
    #[serde(default)]
    clock: bool,
}

impl Window {
    fn includes(&self, t: u32) -> bool {
        let start = self.from.unwrap_or(0);
        let end = self.to.unwrap_or(86399);
        if start > end { t >= start || t <= end } else { (start..=end).contains(&t) }
    }
}

#[derive(Serialize, Debug)]
struct Stamp {
    group: u8,
    label: String,
    #[serde(skip)]
    key: i64,
}

fn stamp(line: &[u8], shift: i32, window: &Window) -> Option<Stamp> {
    let m = PREFIX.captures(&line[..line.len().min(96)])?;
    let num = |n| std::str::from_utf8(m.get(n)?.as_bytes()).ok()?.parse::<u32>().ok();
    let ms = m.get(7).map_or(0, |v| v.as_bytes().iter().copied()
        .chain(std::iter::repeat(b'0')).take(3).fold(0, |acc, b| acc * 10 + u32::from(b - b'0')));
    let time = NaiveTime::from_hms_milli_opt(num(4)?, num(5)?, num(6)?, ms)?;
    let mut delta = i64::from(shift);
    if m.get(8).is_some() || m.get(9).is_some() {
        let mut offset = 0;
        if let Some(sign) = m.get(9) {
            let (h, min) = (num(10)?, num(11)?);
            if h > 23 || min > 59 { return None; }
            offset = i64::from(h * 60 + min) * if sign.as_bytes() == b"-" { -1 } else { 1 };
        }
        delta += (i64::from(window.zone) - offset) * 60;
    }
    // 仅有时分秒的行不猜测日期。
    let date = if m.get(1).is_some() {
        Some(NaiveDate::from_ymd_opt(num(1)? as i32, num(2)?, num(3)?)?)
    } else { None };
    let (key, clock, date) = if let Some(date) = date.filter(|_| !window.clock) {
        let local = date.and_time(time).checked_add_signed(TimeDelta::seconds(delta))?;
        (local.and_utc().timestamp_millis(), local.time(), Some(local.date()))
    } else {
        let clock = time + TimeDelta::seconds(delta);
        let seconds = clock.num_seconds_from_midnight();
        let next_day = window.from.unwrap_or(0) > window.to.unwrap_or(86399) &&
            seconds < window.from.unwrap_or(0);
        ((i64::from(seconds) + if next_day { DAY } else { 0 }) * 1000 + i64::from(ms), clock, None)
    };
    let sec = clock.num_seconds_from_midnight();
    if !window.includes(sec) {
        return Some(Stamp { group: 3, key, label: String::new() });
    }
    let label = format!("{:02}:{:02}:{:02}.{ms:03}", clock.hour(), clock.minute(), clock.second());
    Some(match date {
        Some(d) => Stamp { group: 0, key, label: format!("{d} {label}") },
        None => Stamp { group: 1, key, label },
    })
}

#[derive(Serialize)]
struct Event {
    source: usize,
    number: usize,
    fingerprint: String,
    kind: &'static str,
    stamp: Stamp,
    text: String,
    clipped: bool,
}

#[derive(Default, Serialize)]
struct FileResult {
    shown: usize,
    limited: bool,
    untimed: usize,
    long: usize,
    error: Option<String>,
}

#[derive(Default, Serialize)]
pub struct Report {
    files: Vec<FileResult>,
    events: Vec<Event>,
}

#[derive(Serialize, Clone)]
pub struct Status {
    source: usize,
    percent: u32,
}

struct Scan<'a> {
    filter: usize,
    pattern: Option<Regex>,
    window: &'a Window,
    current: &'a dyn Fn() -> bool,
    update: &'a dyn Fn(Status),
}

impl Scan<'_> {
    fn read(&self, source: usize, input: &Input, events: &mut Vec<Event>) -> Answer<FileResult> {
        let file = File::open(&input.path).map_err(err)?;
        let meta = file.metadata().map_err(err)?;
        if !meta.is_file() { return Err("不是本地文件".into()); }
        let size = meta.len();
        // 固定本次读取终点，实时写入不会延长任务。
        let mut reader = BufReader::with_capacity(128 * 1024, file.take(size));
        let mut buffer = Vec::with_capacity(1024);
        let mut number = 0;
        let mut position = 0u64;
        let mut tick = Instant::now();
        let mut info = FileResult::default();
        (self.update)(Status { source, percent: 0 });
        while position < size {
            if number % 512 == 0 || buffer.len() >= 65536 {
                if !(self.current)() { return Err("已取消".into()); }
                if tick.elapsed().as_millis() >= 120 {
                    (self.update)(Status { source, percent: (position * 100 / size) as u32 });
                    tick = Instant::now();
                }
            }
            let (len, _) = read_line(&mut reader, &mut buffer).map_err(err)?;
            if len == 0 { return Err("读取期间文件已截断".into()); }
            position += len as u64;
            number += 1;
            info.long += usize::from(len > LINE_CAP);
            let bytes = clean(&buffer);
            if self.pattern.as_ref().is_some_and(|p| !p.is_match(bytes)) { continue; }
            let tags = Tags::parse(bytes);
            if !tags.matches(self.filter) { continue; }
            let time = match stamp(bytes, input.shift, self.window) {
                Some(stamp) if stamp.group == 3 => continue,
                Some(stamp) => stamp,
                None => {
                    info.untimed += 1;
                    if self.window.from.is_some() || self.window.to.is_some() { continue; }
                    Stamp { group: 2, key: 0, label: "无时间戳".into() }
                }
            };
            if info.shown == LIMIT {
                info.limited = true;
                break;
            }
            events.push(Event {
                source, number, fingerprint: fingerprint(bytes), kind: tags.kind(), stamp: time,
                text: preview(bytes, PREVIEW), clipped: bytes.len() > PREVIEW,
            });
            info.shown += 1;
        }
        Ok(info)
    }

    fn run(&self, inputs: &[Input]) -> Answer<Report> {
        let mut report = Report::default();
        for (source, input) in inputs.iter().enumerate() {
            if !(self.current)() { return Err("已取消".into()); }
            let before = report.events.len();
            let result = self.read(source, input, &mut report.events).unwrap_or_else(|e| {
                report.events.truncate(before);
                FileResult { error: Some(e), ..FileResult::default() }
            });
            report.files.push(result);
        }
        if !(self.current)() { return Err("已取消".into()); }
        report.events.sort_unstable_by_key(|e| (e.stamp.group, e.stamp.key, e.source, e.number));
        Ok(report)
    }
}

#[tauri::command]
pub async fn compare(state: tauri::State<'_, State>, id: u32, inputs: Vec<Input>, query: Query,
    window: Window, on_update: Channel<Status>) -> Answer<Report> {
    if id == 0 || !(1..=12).contains(&inputs.len()) || window.zone.unsigned_abs() > 14 * 60 ||
        window.from.unwrap_or(0) >= 86400 || window.to.unwrap_or(0) >= 86400 {
        return Err("请选择 1 至 12 份日志并检查时间范围".into());
    }
    {
        let allowed = state.allowed.lock().map_err(err)?;
        let mut unique = HashSet::new();
        if inputs.iter().any(|i| !allowed.contains(&i.path) || !unique.insert(&i.path) ||
            i.shift.unsigned_abs() > 86400) {
            return Err("日志选择或校时秒数无效".into());
        }
    }
    let pattern = query.compile()?;
    let active = state.timeline.0.clone();
    active.store(id, Ordering::Relaxed);
    tauri::async_runtime::spawn_blocking(move || {
        Scan {
            filter: query.filter, pattern, window: &window,
            current: &|| active.load(Ordering::Relaxed) == id,
            update: &|s| { let _ = on_update.send(s); },
        }.run(&inputs)
    }).await.map_err(err)?
}

#[tauri::command]
pub fn cancel_compare(state: tauri::State<State>, id: u32) {
    let _ = state.timeline.0.compare_exchange(id, 0, Ordering::Relaxed, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::NamedTempFile;

    #[test]
    fn explicit_zones_and_midnight() {
        let w = Window { zone: 480, ..Window::default() };
        let a = stamp(b"[2026.12.31-23.59.59:050][12] msg", 1, &w).unwrap();
        let b = stamp(b"2026-12-31T16:00:00.05Z text", 0, &w).unwrap();
        let c = stamp(b"2026-12-31T11:00:00.050-0500 msg", 0, &w).unwrap();
        assert_eq!(a.label, "2027-01-01 00:00:00.050");
        assert_eq!(a.key, b.key);
        assert_eq!(b.key, c.key);
        assert!(stamp(b"2026-02-29 23:01:02", 0, &w).is_none());
        assert!(stamp(b"message: 13:01:02", 0, &w).is_none());
        let w = Window { from: Some(86390), to: Some(5), zone: 0, clock:true };
        assert!(stamp(b"23:59:56", 0, &w).unwrap().key < stamp(b"00:00:02", 0, &w).unwrap().key);
        assert_eq!(stamp(b"2026-01-02 00:00:02", 0, &w).unwrap().key, stamp(b"00:00:02", 0, &w).unwrap().key);
        assert_eq!(stamp(b"14:10:43", 0, &w).unwrap().group, 3);
    }

    #[test]
    fn compare_sources_keep_lines_and_bound_results() {
        let mut a = NamedTempFile::new().unwrap();
        let mut b = NamedTempFile::new().unwrap();
        writeln!(a, "no match\n09:31:32 Error: first\nError: unknown").unwrap();
        writeln!(b, "09:31:33 Error: second\n[2026.12.01-11.00.00:100] Error: dated").unwrap();
        let input = |file: &NamedTempFile, shift| Input { path: file.path().to_string_lossy().into(), shift };
        let inputs = [input(&a, 2), input(&b, 0)];
        let scan = Scan { window:&Window::default(), pattern:None, filter:1, current:&|| true, update:&|_| {} };
        let data = scan.run(&inputs).unwrap();
        let order: Vec<_> = data.events.iter().map(|e| (e.source, e.number)).collect();
        assert_eq!(order, vec![(1,2), (1,1), (0,2), (0,3)]);
        assert_eq!(data.files[0].untimed, 1);
        writeln!(a, "{}", "Error: more\n".repeat(LIMIT)).unwrap();
        let data = scan.run(&inputs).unwrap();
        assert!(data.files[0].limited);
        assert_eq!(data.events.len(), LIMIT + 2);
        let stopped = Scan { current:&|| false, ..scan };
        assert!(stopped.run(&inputs).is_err());
    }
}
