use super::*;
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicU32, Ordering},
};
use url::Url;

pub type Id = u32;
pub type Str = Arc<str>;
#[derive(Debug, Clone, Copy, Hash, Eq, PartialEq, Default)]
pub struct Span {
    pub f: Id,
    pub a: u32,
    pub b: u32,
}

impl Span {
    pub fn contains(self, pos: u32) -> bool {
        self.a <= pos && pos <= self.b
    }

    pub fn through(self, end: Span) -> Span {
        Self {
            b: end.b.max(self.a),
            ..self
        }
    }
}

#[derive(Clone, Debug)]
pub struct Tok {
    pub s: Str,
    pub p: Span,
    pub origin: u32,
}

impl Tok {
    pub fn new(s: &str, p: Span) -> Self {
        Self {
            s: s.into(),
            p,
            origin: 0,
        }
    }

    pub fn t(&self) -> &str {
        &self.s
    }

    pub fn ident(&self) -> bool {
        self.t()
            .starts_with(|c: char| c == '_' || c.is_alphabetic())
    }
}

pub fn word(ts: &[Tok], i: usize) -> &str {
    ts.get(i).map_or("", Tok::t)
}

pub fn join(ts: &[Tok]) -> String {
    ts.iter().map(Tok::t).collect::<Vec<_>>().join(" ")
}

pub fn lex(text: &str, id: Id) -> Vec<Tok> {
    let b = text.as_bytes();
    let mut ts = Vec::with_capacity(text.len() / 6);
    let mut pool = Map::<&str, Str>::default();
    let mut i = 0;
    while i < b.len() {
        let a = i;
        let c = b[i];
        i += 1;
        match c {
            b'/' if b.get(i) == Some(&b'/') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1
                }
                continue;
            }
            b'/' if b.get(i) == Some(&b'*') => {
                i += 1;
                while i + 1 < b.len() && &b[i..i + 2] != b"*/" {
                    i += 1
                }
                i = (i + 2).min(b.len());
                continue;
            }
            b'\\' if matches!(b.get(i), Some(b'\r' | b'\n')) => {
                i += 1;
                if b.get(i) == Some(&b'\n') {
                    i += 1
                }
                continue;
            }
            b'"' | b'\'' => {
                while i < b.len() && b[i] != b'\n' {
                    let d = b[i];
                    i += 1;
                    if d == c {
                        break;
                    }
                    if d == b'\\' && i < b.len() {
                        i += 1
                    }
                }
            }
            b'\xef' if b[a..].starts_with(&[239, 187, 191]) => {
                i += 2;
                continue;
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' | 128..=255 => {
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] >= 128) {
                    i += 1
                }
            }
            b'0'..=b'9' | b'.' if c != b'.' || b.get(i).is_some_and(u8::is_ascii_digit) => {
                while i < b.len()
                    && (b[i].is_ascii_alphanumeric()
                        || b[i] == b'.'
                        || (matches!(b[i], b'+' | b'-') && matches!(b[i - 1], b'e' | b'E')))
                {
                    i += 1
                }
            }
            _ if c.is_ascii_whitespace() && c != b'\n' => continue,
            _ => {
                if matches!(
                    b.get(a..a + 2),
                    Some(
                        b"##"
                            | b"&&"
                            | b"||"
                            | b"=="
                            | b"!="
                            | b"<="
                            | b">="
                            | b"<<"
                            | b">>"
                            | b"++"
                            | b"--"
                            | b"+="
                            | b"-="
                            | b"*="
                            | b"/="
                            | b"%="
                            | b"::"
                            | b"&="
                            | b"|="
                            | b"^="
                    )
                ) {
                    i += 1
                }
            }
        }
        let s = &text[a..i];
        ts.push(Tok {
            s: pool.entry(s).or_insert_with(|| s.into()).clone(),
            p: Span {
                f: id,
                a: a as u32,
                b: i as u32,
            },
            origin: 0,
        });
    }
    ts
}

pub fn uri_key(uri: &str) -> PathBuf {
    path_key(&uri_path(uri))
}

pub fn uri_path(uri: &str) -> PathBuf {
    let p = Url::parse(uri)
        .ok()
        .and_then(|u| u.to_file_path().ok())
        .unwrap_or_else(|| uri.into());
    normalize(&p)
}

pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            _ => out.push(c),
        }
    }
    out
}

pub fn path_key(p: &Path) -> PathBuf {
    #[cfg(windows)]
    return p.to_string_lossy().to_lowercase().into();
    #[cfg(not(windows))]
    p.to_owned()
}

#[cfg(any(windows, target_os = "macos"))]
pub fn disk_spelling(path: &Path) -> PathBuf {
    let Ok(real) = path.canonicalize() else {
        return path.to_owned();
    };
    let mut result = path.to_owned();
    let mut names = Vec::new();
    for (a, b) in path.iter().rev().zip(real.iter().rev()) {
        if a.to_string_lossy().to_lowercase() != b.to_string_lossy().to_lowercase() || !result.pop()
        {
            break;
        }
        names.push(b);
    }
    result.extend(names.into_iter().rev());
    result
}

pub fn uri(p: &Path) -> String {
    Url::from_file_path(p)
        .map(|v| v.to_string())
        .unwrap_or_default()
}

pub fn ext(p: &Path) -> String {
    p.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}

pub fn entry(p: &Path) -> bool {
    matches!(ext(p).as_str(), "shader" | "compute" | "raytrace")
}

pub fn package_paths(root: &Path) -> Map<String, PathBuf> {
    let mut m = Map::default();
    let manifest = root.join("Packages/manifest.json");
    if let Ok(bytes) = std::fs::read(manifest)
        && let Ok(v) = serde_json::from_slice::<V>(&bytes)
        && let Some(ds) = v["dependencies"].as_object()
    {
        for (key, v) in ds {
            if let Some(s) = v.as_str().and_then(|v| v.strip_prefix("file:")) {
                m.insert(key.to_lowercase(), root.join("Packages").join(s));
            }
        }
    }
    let cache = root.join("Library/PackageCache");
    if let Ok(bytes) = std::fs::read(root.join("Packages/packages-lock.json"))
        && let Ok(v) = serde_json::from_slice::<V>(&bytes)
        && let Some(ds) = v["dependencies"].as_object()
    {
        for (key, d) in ds {
            if let Some(ver) = d["version"].as_str() {
                let resolved = cache.join(format!("{key}@{ver}"));
                if resolved.is_dir() {
                    m.entry(key.to_lowercase()).or_insert(resolved);
                }
            }
        }
    }
    if let Ok(ls) = std::fs::read_dir(cache) {
        let mut paths: Vec<_> = ls.flatten().map(|d| d.path()).collect();
        paths.sort();
        for path in paths {
            let name = path.file_name().unwrap().to_string_lossy().to_lowercase();
            let key = name.split('@').next().unwrap();
            m.entry(key.into()).or_insert(path);
        }
    }
    m
}

pub fn project(p: &Path, roots: &[PathBuf]) -> PathBuf {
    for d in p.ancestors().skip(1) {
        if d.join("Packages/manifest.json").is_file()
            || d.join("ProjectSettings/ProjectVersion.txt").is_file()
        {
            return d.into();
        }
    }
    let key = path_key(p);
    roots
        .iter()
        .filter(|d| key.starts_with(path_key(d)))
        .max_by_key(|d| d.components().count())
        .cloned()
        .unwrap_or_else(|| p.parent().unwrap_or(p).into())
}

static NEXT: AtomicU32 = AtomicU32::new(1);

pub struct File {
    pub id: Id,
    pub key: PathBuf,
    pub path: PathBuf,
    #[cfg(windows)]
    disk_path: OnceLock<PathBuf>,
    pub version: Option<i64>,
    pub text: String,
    pub lines: Vec<u32>,
    pub ts: Vec<Tok>,
    pub lab: lab::Layout,
}

fn lines(s: &str) -> Vec<u32> {
    std::iter::once(0)
        .chain(s.match_indices('\n').map(|(i, _)| i as u32 + 1))
        .collect()
}

pub fn offset(text: &str, ls: &[u32], pos: &V) -> Option<u32> {
    let l = pos["line"].as_u64()? as usize;
    let mut col = pos["character"].as_u64()? as usize;
    let mut i = *ls.get(l)? as usize;
    for c in text[i..].chars() {
        if col == 0 {
            break;
        }
        if matches!(c, '\n' | '\r') {
            return None;
        }
        col = col.checked_sub(c.len_utf16())?;
        i += c.len_utf8();
    }
    (col == 0).then_some(i as u32)
}

impl File {
    pub fn new(path: PathBuf, text: String, version: Option<i64>) -> Arc<Self> {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let ts = lex(&text, id);
        let lab = lab::parse(&ts, ext(&path) == "shader");
        Arc::new(Self {
            id,
            key: path_key(&path),
            path,
            #[cfg(windows)]
            disk_path: OnceLock::new(),
            version,
            lines: lines(&text),
            text,
            ts,
            lab,
        })
    }

    pub fn pos(&self, i: u32) -> V {
        let l = self.line(i);
        json!({"line":l,"character":self.text[self.lines[l] as usize..i as usize].encode_utf16().count()})
    }

    pub fn line(&self, i: u32) -> usize {
        self.lines.partition_point(|&a| a <= i) - 1
    }

    pub fn range(&self, p: Span) -> V {
        json!({"start":self.pos(p.a),"end":self.pos(p.b)})
    }

    pub fn display_path(&self) -> &Path {
        #[cfg(windows)]
        if self.version.is_none() {
            return self.disk_path.get_or_init(|| disk_spelling(&self.path));
        }
        &self.path
    }

    pub fn loc(&self, p: Span) -> V {
        json!({"uri":uri(self.display_path()),"range":self.range(p)})
    }

    pub fn at(&self, i: u32) -> usize {
        self.ts
            .partition_point(|t| t.p.b < i || (t.p.b == i && !t.ident()))
    }

    pub fn changed(&self, changes: &V, v: i64) -> Option<Arc<Self>> {
        if self.version.is_some_and(|old| v <= old) {
            return None;
        }
        let mut text = self.text.clone();
        for c in changes.as_array()? {
            if c["range"].is_null() {
                text = c["text"].as_str()?.into();
                continue;
            }
            let ls = lines(&text);
            let a = offset(&text, &ls, &c["range"]["start"])?;
            let b = offset(&text, &ls, &c["range"]["end"])?;
            if b < a {
                return None;
            }
            text.replace_range(a as usize..b as usize, c["text"].as_str()?);
        }
        Some(Self::new(self.path.clone(), text, Some(v)))
    }
}

type Slot = Arc<OnceLock<Option<Arc<File>>>>;
#[derive(Default)]
pub struct Cache {
    slots: Mutex<Map<PathBuf, Slot>>,
    pub syntax: semantics::SyntaxCache,
}

impl Cache {
    pub fn read(&self, key: &Path, p: &Path) -> Option<Arc<File>> {
        let slot = self
            .slots
            .lock()
            .unwrap()
            .entry(key.into())
            .or_default()
            .clone();
        slot.get_or_init(|| {
            let bytes = std::fs::read(p).ok()?;
            let text =
                String::from_utf8_lossy(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))
                    .into_owned();
            Some(File::new(p.into(), text, None))
        })
        .clone()
    }

    pub fn invalidate(&self, p: &Path) {
        self.slots.lock().unwrap().remove(p);
    }

    pub fn gc(&self) {
        self.slots.lock().unwrap().retain(|_, s| {
            Arc::strong_count(s) > 1
                || s.get()
                    .is_some_and(|f| f.as_ref().is_some_and(|f| Arc::strong_count(f) > 1))
        });
        self.syntax.gc()
    }

    pub fn count(&self) -> usize {
        self.slots.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utf16_changes() {
        let f = File::new("x.hlsl".into(), "中😀abc\r\nxx".into(), Some(1));
        assert_eq!(f.pos(7), json!({"line":0,"character":3}));
        assert_eq!(
            offset(&f.text, &f.lines, &json!({"line":0,"character":2})),
            None
        );
        let next = f
            .changed(
                &json!([{"range":{"start":f.pos(7),"end":f.pos(10)},"text":"🙂"}]),
                2,
            )
            .unwrap();
        assert_eq!(next.text, "中😀🙂\r\nxx");
        assert!(next.changed(&json!([]), 1).is_none());
    }
}
