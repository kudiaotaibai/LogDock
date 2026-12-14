use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{path::{Path, PathBuf}, time::Duration};

pub type Answer<T> = Result<T, String>;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Rule {
    pub label: String,
    pub text: String,
    pub exact: bool,
    pub regex: bool,
}

#[derive(Serialize, Clone)]
pub struct Source {
    pub path: String,
    pub name: String,
    pub origin: String,
    pub sender: String,
}

#[derive(Serialize)]
pub struct Library {
    saved: Vec<Rule>,
    history: Vec<Rule>,
    pub editor: String,
    days: i32,
}

pub struct Store(pub Connection);

impl Store {
    pub fn open(dir: &Path) -> rusqlite::Result<Self> {
        let db = Connection::open(dir.join("library.sqlite3"))?;
        db.busy_timeout(Duration::from_secs(2))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS sender (path TEXT PRIMARY KEY, name TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS rules (
                 saved INTEGER, label TEXT, query TEXT, exact INTEGER, regex INTEGER,
                 updated INTEGER NOT NULL, PRIMARY KEY(saved,query,exact,regex)
             );"
        )?;
        let store = Self(db);
        store.cleanup()?;
        Ok(store)
    }

    pub fn get(&self, key: &str) -> rusqlite::Result<Option<String>> {
        self.0.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0)).optional()
    }

    pub fn set(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        self.0.execute("INSERT OR REPLACE INTO settings VALUES (?1,?2)", [key,value])?;
        Ok(())
    }

    fn days(&self) -> rusqlite::Result<i32> {
        Ok(self.get("days")?.and_then(|v| v.parse().ok()).unwrap_or(30))
    }

    pub fn cleanup(&self) -> rusqlite::Result<()> {
        let days = self.days()?;
        self.0.execute(
            "DELETE FROM rules WHERE saved=0 AND
             (?1=0 OR updated<unixepoch()-?1*86400 OR rowid NOT IN
               (SELECT rowid FROM rules WHERE saved=0 ORDER BY updated DESC,rowid DESC LIMIT 50))", [days])?;
        Ok(())
    }

    pub fn update_rule(&self, r: &Rule, saved: bool, remove: bool) -> Answer<()> {
        if r.text.is_empty() || r.text.len() > 2048 || r.label.len() > 256 {
            return Err("搜索内容或名称长度不合适".into());
        }
        if remove {
            self.0.execute("DELETE FROM rules WHERE saved=?1 AND query=?2 AND exact=?3 AND regex=?4",
                params![saved, r.text, r.exact, r.regex]).map_err(err)?;
        } else if saved || self.days().map_err(err)? > 0 {
            self.0.execute("INSERT OR REPLACE INTO rules VALUES (?1,?2,?3,?4,?5,unixepoch())",
                params![saved,r.label,r.text,r.exact,r.regex]).map_err(err)?;
        }
        self.cleanup().map_err(err)
    }

    fn rules(&self, saved: bool) -> rusqlite::Result<Vec<Rule>> {
        let mut stmt = self.0.prepare("SELECT label,query,exact,regex FROM rules WHERE saved=?1 ORDER BY updated DESC,rowid DESC")?;
        let items = stmt.query_map([saved], |r| Ok(Rule {
            label: r.get(0)?, text: r.get(1)?, exact: r.get(2)?, regex: r.get(3)?,
        }))?;
        items.collect()
    }

    pub fn library(&self) -> rusqlite::Result<Library> {
        Ok(Library {
            saved: self.rules(true)?, history: self.rules(false)?,
            editor: self.get("editor")?.unwrap_or_default(), days: self.days()?,
        })
    }

    pub fn describe(&self, path: &str) -> rusqlite::Result<Source> {
        let wx = path.split(['\\','/']).any(|s| matches!(s.to_ascii_lowercase().as_str(),
            "xwechat_files" | "wechat files" | "wechat_files" | "wechatfiles"));
        let sender = self.0.query_row("SELECT name FROM sender WHERE path=?1", [path], |r| r.get(0))
            .optional()?.unwrap_or_default();
        let origin = if self.get("editor")?.as_deref() == Some(path) { "live" }
            else if wx { "wx" } else { "disk" };
        Ok(Source {
            path: path.to_owned(),
            name: Path::new(path).file_name().unwrap_or_default().to_string_lossy().into_owned(),
            origin: origin.into(), sender,
        })
    }
}

pub fn err(e: impl std::fmt::Display) -> String { e.to_string() }

pub fn log_path(path: PathBuf) -> Answer<String> {
    let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    if !matches!(ext.as_str(), "log" | "txt" | "jsonl" | "ndjson" | "out") {
        return Err("仅支持 log、txt、jsonl、ndjson 和 out 文件".into());
    }
    if !path.is_absolute() || path.to_string_lossy().starts_with(r"\\") || !path.is_file() {
        return Err("找不到本地日志文件".into());
    }
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_library_shared_without_copying_contents() {
        let dir = tempfile::tempdir().unwrap();
        let a = Store::open(dir.path()).unwrap();
        let b = Store::open(dir.path()).unwrap();
        let rule = Rule { label:"接口".into(), text:"/example".into(), regex:false, exact:false };
        a.update_rule(&rule, true, false).unwrap();
        a.update_rule(&rule, false, false).unwrap();
        b.set("days","0").unwrap();
        b.cleanup().unwrap();
        a.update_rule(&rule, false, false).unwrap();
        assert_eq!(b.library().unwrap().saved, vec![rule]);
        assert!(a.library().unwrap().history.is_empty());
        assert_eq!(b.describe("xwechat_files/user/file/a.log").unwrap().origin,"wx");
        assert_eq!(b.describe("folder/a.log").unwrap().origin,"disk");
    }
}
