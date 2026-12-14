use memchr::memchr;
use regex::bytes::{Regex, RegexBuilder, RegexSet};
use same_file::Handle;
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    hash::{DefaultHasher, Hasher},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::SystemTime,
};

pub(crate) const LINE_CAP: usize = 1024 * 1024;
const BLOCK_LINES: usize = 256;
const SCAN_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone, Default, Deserialize, PartialEq)]
pub struct Query {
    pub text: String,
    pub exact: bool,
    pub regex: bool,
    pub filter: usize,
}

// 类型可重叠，失败的回包也属于网络日志。
static TAGS: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r#"(?i-u)(?:^|[^\w"'])(error|fatal|exception|assertion failed|failed)\b|错误|异常|失败"#,
        r#"(?i-u)(?:^|[^\w"'])(warning|warn)\b|警告"#,
        r"(?i-u)\b(request|send|post|get|put|patch|delete)\b|\[out\]|请求",
        r"(?i-u)\b(response|recv|receive|reply|http/[12])\b|\[in\]|回包|返回包|响应",
        r"(?i-u)lua",
    ]).expect("日志类型规则无效")
});

#[derive(Clone, Copy)]
pub(crate) struct Tags(u8);

impl Tags {
    pub(crate) fn parse(line: &[u8]) -> Self {
        let flags = TAGS.matches(line).into_iter().fold(0, |acc, i| acc | (1 << i));
        Self(flags)
    }

    pub(crate) fn kind(self) -> &'static str {
        match self.0 {
            n if n & 1 != 0 => "ERROR",
            n if n & 2 != 0 => "WARN",
            n if n & 8 != 0 => "IN",
            n if n & 4 != 0 => "OUT",
            n if n & 16 != 0 => "LUA",
            _ => "SYS",
        }
    }

    pub(crate) fn matches(self, filter: usize) -> bool {
        match filter {
            1 => self.0 & 1 != 0,
            2 => self.0 & 2 != 0,
            3 => self.0 & 12 != 0,
            4 => self.0 & 16 != 0,
            _ => true,
        }
    }
}

#[derive(Clone, Copy, Default, Serialize, PartialEq, Debug)]
pub struct Progress {
    pub counts: [usize; 5],
    pub shown: usize,
    pub scanned: u64,
    pub size: u64,
    pub generation: u32,
    pub clipped: usize,
}

#[derive(Serialize, Debug)]
pub struct Row {
    pub number: usize,
    pub offset: u64,
    pub kind: &'static str,
    pub text: String,
    pub clipped: bool,
    pub hits: Vec<(usize, usize)>,
    pub fingerprint: String,
}

// 只用于校验跳转目标，不持久化日志正文。
pub(crate) fn fingerprint(bytes: &[u8]) -> String {
    let mut hash = DefaultHasher::new();
    hash.write(bytes);
    format!("{:016x}", hash.finish())
}

struct Block {
    offset: u64,
    number: usize,
    first: usize,
}

pub struct Summary {
    identity: Handle,
    modified: SystemTime,
    progress: Progress,
    checkpoint: Vec<u8>,
}

pub struct Log {
    path: PathBuf,
    reader: BufReader<File>,
    identity: Handle,
    modified: Option<SystemTime>,
    checkpoint: Vec<u8>,
    blocks: Vec<Block>,
    originals: Vec<(usize, u64)>,
    classified: bool,
    pending: Option<(Progress, usize, usize)>,
    pattern: Option<Regex>,
    filter: usize,
    pub progress: Progress,
}

// 长行只保留前段，仍消费到换行以维持行号。
pub(crate) fn read_line(reader: &mut impl BufRead, buffer: &mut Vec<u8>) -> io::Result<(usize, bool)> {
    buffer.clear();
    let mut total = 0;
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok((total, false));
        }
        let end = memchr(b'\n', chunk);
        let len = end.map_or(chunk.len(), |n| n + 1);
        buffer.extend_from_slice(&chunk[..len.min(LINE_CAP - buffer.len())]);
        total += len;
        reader.consume(len);
        if end.is_some() {
            return Ok((total, true));
        }
    }
}

pub(crate) fn clean(bytes: &[u8]) -> &[u8] {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

impl Query {
    pub fn compile(&self) -> Result<Option<Regex>, String> {
        if self.text.len() > 2048 || self.filter > 4 {
            return Err("搜索条件过长或类型无效".into());
        }
        if self.text.is_empty() { return Ok(None); }
        let text = if self.regex { self.text.clone() } else { regex::escape(&self.text) };
        RegexBuilder::new(&text)
            .case_insensitive(!self.exact)
            .size_limit(2 * 1024 * 1024)
            .build()
            .map(Some)
            .map_err(|_| "正则表达式无效或过于复杂".into())
    }
}

impl Log {
    pub fn open(path: &Path, query: &Query) -> Result<Self, String> {
        let pattern = query.compile()?;
        let file = File::open(path).map_err(|e| format!("打开失败：{e}"))?;
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() {
            return Err("请选择本地日志文件".into());
        }
        let identity = Handle::from_file(file.try_clone().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        Ok(Self {
            path: path.to_owned(),
            reader: BufReader::with_capacity(128 * 1024, file),
            identity,
            modified: metadata.modified().ok(),
            checkpoint: Vec::new(),
            blocks: Vec::new(),
            originals: Vec::new(),
            classified: false,
            pending: None,
            pattern,
            filter: query.filter,
            progress: Progress { size: metadata.len(), ..Progress::default() },
        })
    }

    fn matches(&self, line: &[u8], tags: Tags) -> bool {
        tags.matches(self.filter) && self.pattern.as_ref().is_none_or(|p| p.is_match(line))
    }

    pub fn summary(&self) -> Option<Summary> {
        // 未收齐的最后一行可能改变分类，不复用其统计。
        if self.pending.is_some() || self.progress.scanned != self.progress.size || self.progress.size == 0 {
            return None;
        }
        Some(Summary {
            identity: Handle::from_file(self.reader.get_ref().try_clone().ok()?).ok()?,
            modified:self.modified?, progress:self.progress, checkpoint:self.checkpoint.clone(),
        })
    }

    pub fn reuse(&mut self, summary: Summary) -> io::Result<()> {
        if summary.identity != self.identity || Some(summary.modified) != self.modified ||
            self.progress.size != summary.progress.size || self.progress.scanned != 0 {
            return Ok(());
        }
        let tail = Self::suffix(&mut self.reader, self.progress.size)?;
        self.reader.seek(SeekFrom::Start(0))?;
        if tail == summary.checkpoint {
            self.classified = true;
            self.progress.counts[1..].copy_from_slice(&summary.progress.counts[1..]);
        }
        Ok(())
    }

    pub fn scan(&mut self) -> io::Result<()> {
        let end = (self.progress.scanned + SCAN_BYTES).min(self.progress.size);
        let mut line = Vec::with_capacity(1024);
        while self.progress.scanned < end {
            let remaining = self.progress.size - self.progress.scanned;
            let (len, complete) = read_line(&mut (&mut self.reader).take(remaining), &mut line)?;
            if len == 0 {
                self.progress.size = self.progress.scanned;
                break;
            }
            if !complete {
                self.pending = Some((self.progress, self.blocks.len(), self.originals.len()));
            }
            // 无筛选时可直接复用命中索引。
            let number = self.progress.counts[0] + 1;
            if (self.filter != 0 || self.pattern.is_some()) &&
                self.originals.last().is_none_or(|&(n, pos)| number - n >= BLOCK_LINES ||
                    self.progress.scanned - pos >= 256 * 1024) {
                self.originals.push((number, self.progress.scanned));
            }
            let bytes = clean(&line);
            // 只换关键词时，未命中行无需再运行分类正则。
            let matched = if self.classified {
                self.progress.counts[0] += 1;
                self.pattern.as_ref().is_none_or(|p| p.is_match(bytes)) &&
                    (self.filter == 0 || Tags::parse(bytes).matches(self.filter))
            } else {
                let tags = Tags::parse(bytes);
                for (i, n) in self.progress.counts.iter_mut().enumerate() {
                    *n += usize::from(tags.matches(i));
                }
                self.matches(bytes, tags)
            };
            if matched {
                // 仅给含命中的区段建索引，稀疏搜索可跨段跳读。
                if self.blocks.last().is_none_or(|b| number - b.number >= BLOCK_LINES ||
                    self.progress.scanned - b.offset >= 256 * 1024) {
                    self.blocks.push(Block { offset: self.progress.scanned, number, first: self.progress.shown });
                }
                self.progress.shown += 1;
            }
            self.progress.scanned += len as u64;
            self.progress.clipped += usize::from(len > LINE_CAP);
        }
        if self.progress.scanned == self.progress.size {
            self.classified = false;
            self.checkpoint = Self::suffix(&mut self.reader, self.progress.scanned)?;
        }
        Ok(())
    }

    fn suffix(file: &mut (impl Read + Seek), end: u64) -> io::Result<Vec<u8>> {
        let len = end.min(96);
        file.seek(SeekFrom::Start(end - len))?;
        let mut bytes = vec![0; len as usize];
        file.read_exact(&mut bytes)?;
        Ok(bytes)
    }

    // 同路径可能换了文件，也可能原地清空后立刻写满。
    pub fn refresh(&mut self) -> io::Result<bool> {
        let mut file = File::open(&self.path)?;
        let meta = file.metadata()?;
        let identity = Handle::from_file(file.try_clone()?)?;
        let changed = identity != self.identity || meta.len() < self.progress.scanned;
        let modified = meta.modified().ok();
        if !changed && meta.len() == self.progress.scanned && modified == self.modified {
            return Ok(false);
        }
        // 同长度重写时，末尾可能完全相同。
        if changed || meta.len() == self.progress.scanned ||
            Self::suffix(&mut file, self.progress.scanned)? != self.checkpoint {
            self.progress = Progress { generation: self.progress.generation + 1, ..Progress::default() };
            self.blocks.clear();
            self.originals.clear();
            self.pending = None;
            self.checkpoint.clear();
        } else if let Some((before, block_count, original_count)) = self.pending.take() {
            // 上次未收齐的末行随本次新增字节重新处理。
            self.progress = before;
            self.blocks.truncate(block_count);
            self.originals.truncate(original_count);
        }
        self.identity = identity;
        self.modified = modified;
        self.progress.size = meta.len();
        file.seek(SeekFrom::Start(self.progress.scanned))?;
        self.reader = BufReader::with_capacity(128 * 1024, file);
        Ok(true)
    }

    pub fn page(&self, start: usize, count: usize, detail: bool) -> io::Result<Vec<Row>> {
        self.read_rows(start, count, if detail { LINE_CAP } else { 1024 }, false)
    }

    pub fn read_rows(&self, start: usize, count: usize, cap: usize, original: bool) -> io::Result<Vec<Row>> {
        let mut rows = Vec::new();
        let total = if original { self.progress.counts[0] } else { self.progress.shown };
        if start >= total || count == 0 {
            return Ok(rows);
        }
        let anchor;
        let blocks = if original && !self.originals.is_empty() {
            let index = self.originals.partition_point(|&(n, _)| n <= start + 1) - 1;
            let (number, offset) = self.originals[index];
            anchor = [Block { number, offset, first: number - 1 }];
            &anchor[..]
        } else {
            let begin = self.blocks.partition_point(|b| b.first <= start) - 1;
            &self.blocks[begin..]
        };
        let mut reader = BufReader::new(File::open(&self.path)?);
        if Handle::from_file(reader.get_ref().try_clone()?)? != self.identity {
            return Ok(rows);
        }
        let mut line = Vec::new();
        for (i, block) in blocks.iter().enumerate() {
            reader.seek(SeekFrom::Start(block.offset))?;
            let (mut offset, mut number, mut found) = (block.offset, block.number, block.first);
            let next = blocks.get(i + 1).map_or(total, |b| b.first);
            while found < next && offset < self.progress.scanned {
                let remaining = self.progress.scanned - offset;
                let (len, _) = read_line(&mut (&mut reader).take(remaining), &mut line)?;
                if len == 0 { return Ok(rows); }
                let bytes = clean(&line);
                let tags = Tags::parse(bytes);
                if original || self.matches(bytes, tags) {
                    if found >= start {
                        let text = preview(bytes, cap);
                        let mut hits = Vec::new();
                        if let Some(pattern) = self.pattern.as_ref().filter(|_| cap == 1024) {
                            for m in pattern.find_iter(text.as_bytes()).take(32) {
                                if !m.is_empty() && text.is_char_boundary(m.start()) && text.is_char_boundary(m.end()) {
                                    hits.push((text[..m.start()].encode_utf16().count(), text[..m.end()].encode_utf16().count()));
                                }
                            }
                        }
                        rows.push(Row { number, offset, text, hits, kind: tags.kind(),
                            fingerprint: fingerprint(bytes), clipped: len > LINE_CAP || bytes.len() > cap });
                        if rows.len() >= count { return Ok(rows); }
                    }
                    found += 1;
                }
                offset += len as u64;
                number += 1;
            }
        }
        Ok(rows)
    }

    pub fn index_bytes(&self) -> usize {
        self.blocks.capacity() * std::mem::size_of::<Block>() +
            self.originals.capacity() * std::mem::size_of::<(usize, u64)>()
    }

    pub fn context(&self, offset: u64) -> io::Result<String> {
        let mut file = File::open(&self.path)?;
        if Handle::from_file(file.try_clone()?)? != self.identity {
            return Ok(String::new());
        }
        let start = offset.saturating_sub(128 * 1024);
        file.seek(SeekFrom::Start(start))?;
        let mut buf = Vec::new();
        file.take(256 * 1024).read_to_end(&mut buf)?;
        Ok(String::from_utf8_lossy(&buf).into_owned())
    }
}

pub(crate) fn preview(bytes: &[u8], cap: usize) -> String {
    let mut end = bytes.len().min(cap);
    // 预览截断点不拆开中文字符。
    if end < bytes.len() {
        while end > cap.saturating_sub(3) && bytes[end] & 0xc0 == 0x80 { end -= 1; }
    }
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::NamedTempFile;

    fn index(path: &Path, query: Query) -> Log {
        let mut log = Log::open(path, &query).unwrap();
        while log.progress.scanned < log.progress.size {
            log.scan().unwrap();
        }
        log
    }

    #[test]
    fn json_keys_are_not_levels() {
        assert_eq!(Tags::parse(br#"[IN] Response {"error":null,"warning":false}"#).kind(), "IN");
        assert_eq!(Tags::parse(b"LogLua: Error: bad result").kind(), "ERROR");
    }

    #[test]
    fn split_utf8_and_partial_row() {
        let mut f = NamedTempFile::new().unwrap();
        f.write_all(b"\xef\xbb\xbfLogLua: Warning: msg\r\nError: \xe6").unwrap();
        let mut log = index(f.path(), Query::default());
        f.write_all(b"\x97\xa5\r\nGET /example\n").unwrap();
        assert!(log.refresh().unwrap());
        log.scan().unwrap();
        let rows = log.page(0, 20, false).unwrap();
        assert_eq!(rows[0].text, "LogLua: Warning: msg");
        assert_eq!(rows[1].text, "Error: 日");
        assert_eq!(log.progress.counts, [3, 1, 1, 1, 1]);
        assert!(!log.refresh().unwrap());
    }

    #[test]
    fn rotate_truncate_and_regrow() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("client.log");
        std::fs::write(&path, "old\n").unwrap();
        let mut log = index(&path, Query::default());
        std::fs::write(&path, "new log\n").unwrap();
        assert!(log.refresh().unwrap());
        log.scan().unwrap();
        assert_eq!(log.page(0, 2, false).unwrap()[0].text, "new log");
        std::fs::rename(&path, dir.path().join("backup.log")).unwrap();
        assert!(log.refresh().is_err());
        std::fs::write(&path, "relabel\n").unwrap();
        assert!(log.refresh().unwrap());
        log.scan().unwrap();
        assert_eq!(log.progress.generation, 2);
        assert_eq!(log.page(0, 2, false).unwrap()[0].text, "relabel");
        std::fs::write(&path, "").unwrap();
        assert!(log.refresh().unwrap());
        assert_eq!(log.progress.shown, 0);
    }

    #[test]
    fn sparse_pages_and_layered_filters() {
        let mut f = NamedTempFile::new().unwrap();
        for i in 0..5000 {
            writeln!(f, "{}", if i % 499 == 0 { "Lua: Error: 测试ABC" } else { "abc" }).unwrap();
        }
        let log = index(f.path(), Query { text: "测试a.c".into(), regex: true, filter: 1, exact: false });
        assert_eq!(log.progress.shown, 11);
        let page = log.page(3, 6, false).unwrap();
        assert_eq!(page.len(), 6);
        assert_eq!(page[5].number, 8 * 499 + 1);
        assert_eq!(page[0].hits, [(12, 17)]);
        let dense = index(f.path(), Query::default());
        assert_eq!(dense.page(255, 4, false).unwrap()[3].number, 259);
        assert!(Log::open(f.path(), &Query { text: "(".into(), regex: true, ..Query::default() }).is_err());
    }

    #[test]
    fn clipped_lines_keep_numbers() {
        let mut f = NamedTempFile::new().unwrap();
        f.write_all(&vec![b'x'; LINE_CAP * 3]).unwrap();
        f.write_all(b"\nnext\n").unwrap();
        let log = index(f.path(), Query::default());
        assert_eq!(log.progress.clipped, 1);
        assert_eq!(log.page(1, 1, false).unwrap()[0].text, "next");
    }

    #[test]
    fn jump_to_original_even_without_results() {
        let mut f = NamedTempFile::new().unwrap();
        for i in 1..=512 { writeln!(f, "第{i}行").unwrap(); }
        f.write_all("错误".as_bytes()).unwrap();
        let mut log = index(f.path(), Query { text: "错误码".into(), ..Query::default() });
        assert_eq!(log.progress.shown, 0);
        assert_eq!(log.read_rows(255, 3, 128, true).unwrap()[2].text, "第258行");
        f.write_all("码：42\n下一行".as_bytes()).unwrap();
        assert!(log.refresh().unwrap());
        log.scan().unwrap();
        let hit = &log.page(0, 1, true).unwrap()[0];
        let rows = log.read_rows(511, 5, 128, true).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(hit.number, 513);
        assert_eq!(rows[1].fingerprint, hit.fingerprint);
        assert_eq!(rows[2].text, "下一行");
        assert_eq!(preview("日志".as_bytes(), 4), "日");
    }

    #[test]
    fn reuse_only_unchanged_complete_files() {
        let mut f = NamedTempFile::new().unwrap();
        writeln!(f, "Error: a\nWarning: a\nError: b\nGET /demo").unwrap();
        let first = index(f.path(), Query::default());
        let q = Query { text:"a".into(), filter:1, ..Query::default() };
        let mut second = Log::open(f.path(), &q).unwrap();
        second.reuse(first.summary().unwrap()).unwrap();
        assert!(second.classified);
        second.scan().unwrap();
        assert_eq!(second.progress.counts, first.progress.counts);
        assert_eq!(second.progress.shown, 1);
        f.write_all(b"Error: a").unwrap();
        assert!(second.refresh().unwrap());
        second.scan().unwrap();
        assert_eq!(second.progress.shown, 2);
        assert_eq!(second.progress.counts[1], 3);
        assert!(second.summary().is_none());
        let mut third = Log::open(f.path(), &q).unwrap();
        third.reuse(first.summary().unwrap()).unwrap();
        assert!(!third.classified);
    }

    #[test]
    #[ignore = "显式运行大文件测试"]
    fn throughput() {
        use std::time::Instant;
        let mut f = NamedTempFile::new().unwrap();
        let batch = "12:34:56.789 LogLua: [Scene] example log entry 0123456789 abcde\n".repeat(1023) +
            "12:34:56.790 LogHttp: Error: response requestId=1234 failed 409\n";
        for _ in 0..16384 { f.write_all(batch.as_bytes()).unwrap(); }
        let mut log = Log::open(f.path(), &Query::default()).unwrap();
        let t = Instant::now();
        log.scan().unwrap();
        assert_eq!(log.page(0, 50, false).unwrap().len(), 50);
        let first = t.elapsed();
        while log.progress.scanned < log.progress.size { log.scan().unwrap(); }
        let all = t.elapsed();
        let t = Instant::now();
        let filtered = index(f.path(), Query { text: "requestId".into(), ..Query::default() });
        let search = t.elapsed();
        assert_eq!(filtered.progress.shown, 16384);
        let t = Instant::now();
        let mut warm = Log::open(f.path(), &Query { text:"requestId".into(), ..Query::default() }).unwrap();
        warm.reuse(log.summary().unwrap()).unwrap();
        while warm.progress.scanned < warm.progress.size { warm.scan().unwrap(); }
        assert_eq!(warm.progress, filtered.progress);
        println!("复用分类搜索 {:?}，筛选索引容量 {} 字节", t.elapsed(), warm.index_bytes());
        f.write_all(b"12:34:56.810 appended\n").unwrap();
        let t = Instant::now();
        assert!(log.refresh().unwrap());
        log.scan().unwrap();
        assert_eq!(log.page(log.progress.shown - 1, 1, true).unwrap()[0].text, "12:34:56.810 appended");
        println!("字节 {}，行 {}，首批 {:?}，全部 {:?}，搜索 {:?}，追加 {:?}，索引容量 {} 字节",
            log.progress.size, log.progress.shown, first, all, search, t.elapsed(), log.blocks.capacity() * std::mem::size_of::<Block>());
    }
}
