use super::*;
use crossbeam_channel::{Sender, unbounded};
use pp::{Cancel, Input, Options, Snapshot};
use std::{
    io::{self, BufRead, Write},
    sync::atomic::Ordering,
    thread,
};

mod search;

enum Event {
    Rpc(V),
    Done(PathBuf, u64, Option<Box<Snapshot>>),
    Search(V, Vec<V>, bool),
    Batch(V, Vec<V>),
    Quit,
}

fn send(v: V) {
    let data = v.to_string();
    let mut w = io::stdout().lock();
    if write!(w, "Content-Length: {}\r\n\r\n{}", data.len(), data)
        .and_then(|_| w.flush())
        .is_err()
    {
        std::process::exit(0)
    }
}

fn reply(id: &V, v: V) {
    send(json!({"jsonrpc":"2.0","id":id,"result":v}))
}

fn error(id: &V, code: i32, message: &str) {
    send(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
}

fn notify(method: &str, p: V) {
    send(json!({"jsonrpc":"2.0","method":method,"params":p}))
}

fn read(tx: Sender<Event>) {
    let mut r = io::stdin().lock();
    loop {
        let mut n = 0;
        loop {
            let mut line = String::new();
            if !matches!(r.read_line(&mut line), Ok(1..)) {
                return;
            }
            if line.trim().is_empty() {
                break;
            }
            if let Some((k, v)) = line.split_once(':')
                && k.eq_ignore_ascii_case("content-length")
            {
                n = v.trim().parse().unwrap_or_default()
            }
        }
        if n == 0 || n > 128 * 1024 * 1024 {
            return;
        }
        let mut bytes = vec![0; n];
        if io::Read::read_exact(&mut r, &mut bytes).is_err() {
            return;
        }
        if let Ok(v) = serde_json::from_slice(&bytes)
            && tx.send(Event::Rpc(v)).is_err()
        {
            return;
        }
    }
}

#[derive(Default)]
struct State {
    roots: Vec<PathBuf>,
    cache: Arc<Cache>,
    opened: Map<PathBuf, Arc<File>>,
    jobs: Map<PathBuf, (u64, Cancel)>,
    ready: Map<PathBuf, Snapshot>,
    configs: Map<PathBuf, Options>,
    defaults: Options,
    epoch: u64,
    pending: Vec<V>,
    published: Map<PathBuf, String>,
    search: Map<V, Cancel>,
    busy: usize,
    sequence: u64,
}

fn strings(v: &V) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|n| n.as_str().map(str::to_owned))
        .collect()
}

impl Options {
    fn apply(&mut self, v: &V) {
        if let Some(api) = v["api"].as_str() {
            self.api = api.to_ascii_uppercase()
        }
        if let Some(platform) = v["platform"].as_str() {
            self.platform = platform.to_ascii_uppercase()
        }
        if let Some(stage) = v["stage"].as_str() {
            self.stage = stage.to_ascii_lowercase()
        }
        if v["defines"].is_array() {
            self.defines = strings(&v["defines"])
        }
        if v["keywords"].is_array() {
            self.keywords = strings(&v["keywords"])
        }
    }
}

fn variant_info(s: &Snapshot) -> V {
    let mut common = s
        .units
        .first()
        .map(|u| u.builtins.clone())
        .unwrap_or_default();
    common.retain(|d| s.units.iter().all(|u| u.builtins.binary_search(d).is_ok()));
    let mut selected = std::collections::BTreeSet::new();
    let mut scoped = vec![];
    for u in &s.units {
        selected.extend(&u.selected);
        let defs: Vec<_> = u
            .builtins
            .iter()
            .filter(|d| common.binary_search(d).is_err())
            .collect();
        if !defs.is_empty() {
            scoped.push(json!({"label":u.label,"defines":defs}));
        }
    }
    json!({
        "platform": s.environment.platform,
        "api": s.environment.api,
        "stages":s.stages,
        "stage":s.stage,
        "apis":s.environment.apis,
        "keywords":selected,
        "common":common,
        "scoped":scoped,
    })
}

fn doc(p: &V) -> PathBuf {
    uri_key(p["textDocument"]["uri"].as_str().unwrap_or_default())
}

impl State {
    fn stop(&mut self, k: &Path) {
        if let Some((_, cancel)) = self.jobs.remove(k) {
            cancel.store(true, Ordering::Release)
        }
        if let Some(snapshot) = self.ready.remove(k) {
            use rayon::prelude::*;
            if snapshot.units.len() > 2 {
                snapshot.units.into_par_iter().for_each(drop);
            }
        }
    }

    fn start(&mut self, k: &Path, tx: &Sender<Event>, changed: Option<&Path>) {
        let reusable = if let Some(path) = changed
            && path != k
            && let Some(old) = self.ready.remove(k)
            && old.file_at(path).is_some()
        {
            old.units
                .into_iter()
                .filter(|u| !u.files.values().any(|f| f.key == path) && u.issues.is_empty())
                .collect()
        } else {
            vec![]
        };
        self.stop(k);
        let Some(f) = self.opened.get(k).cloned() else {
            return;
        };
        self.epoch += 1;
        let epoch = self.epoch;
        let input = Input {
            cache: self.cache.clone(),
            opened: self.opened.clone(),
            root: project(&f.path, &self.roots),
            options: self.configs.get(k).unwrap_or(&self.defaults).clone(),
            ..Default::default()
        };
        self.jobs
            .insert(k.to_owned(), (epoch, input.cancel.clone()));
        self.busy += 1;
        let tx = tx.clone();
        let k = k.to_owned();
        notify(
            "shaderlab/status",
            json!({"uri":uri(&f.path),"version":f.version,"state":"analyzing","epoch":epoch}),
        );
        rayon::spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                pp::rebuild(&input, f, reusable)
            }))
            .unwrap_or_default();
            drop(input);
            let _ = tx.send(Event::Done(k, epoch, result.map(Box::new)));
        });
    }

    fn invalidate(&mut self, k: &Path, tx: &Sender<Event>) {
        self.cache.invalidate(k);
        let mut todo = Set::default();
        for (key, s) in &self.ready {
            if s.depends(k) {
                todo.insert(key.clone());
            }
        }
        if self.opened.contains_key(k) {
            todo.insert(k.to_owned());
        }
        if !entry(k) && !self.opened.contains_key(k) {
            for key in self.jobs.keys() {
                todo.insert(key.clone());
            }
        }
        for key in todo {
            self.start(&key, tx, Some(k))
        }
        self.cancel_searches();
    }

    fn cancel_searches(&self) {
        for cancel in self.search.values() {
            cancel.store(true, Ordering::Release);
        }
    }

    fn publish(&mut self) {
        type FileIssues<'a> = (&'a File, Map<(Span, String, u8), Vec<&'a str>>);
        let mut by_file: Map<PathBuf, FileIssues> = Map::default();
        for (k, s) in &self.ready {
            if !entry(k)
                && self
                    .ready
                    .iter()
                    .any(|(other, v)| entry(other) && v.file_at(k).is_some())
            {
                continue;
            }
            for u in &s.units {
                for (p, msg, level) in &u.issues {
                    let Some(f) = u
                        .files
                        .get(&p.f)
                        .or_else(|| (p.f == s.file.id).then_some(&s.file))
                    else {
                        continue;
                    };
                    let e = by_file.entry(f.key.clone()).or_insert((f, Map::default()));
                    e.1.entry((*p, msg.clone(), *level))
                        .or_default()
                        .push(&u.label)
                }
            }
        }
        for (k, file_uri) in self.published.drain() {
            if !by_file.contains_key(&k) {
                notify(
                    "textDocument/publishDiagnostics",
                    json!({
                        "sequence": self.sequence,
                        "uri": file_uri,
                        "version": self.opened.get(&k).and_then(|f| f.version),
                        "diagnostics": [],
                    }),
                )
            }
        }
        for (k, (f, issues)) in by_file {
            let file_uri = uri(f.display_path());
            let mut ds = vec![];
            for ((p, msg, level), labels) in issues {
                if f.id == p.f {
                    ds.push(json!({
                        "range": f.range(p),
                        "severity": level,
                        "source": "ShaderLab",
                        "message": format!("{} [{}]", msg, labels.join(", ")),
                    }));
                }
            }
            notify(
                "textDocument/publishDiagnostics",
                json!({"sequence":self.sequence,"uri":file_uri,"version":f.version,"diagnostics":ds}),
            );
            self.published.insert(k, file_uri);
        }
    }

    fn done(&mut self, k: PathBuf, epoch: u64, s: Option<Snapshot>, tx: &Sender<Event>) {
        self.busy -= 1;
        if self.jobs.get(&k).is_some_and(|x| x.0 == epoch) {
            self.jobs.remove(&k);
            if let Some(s) = s {
                if s.units
                    .iter()
                    .flat_map(|u| u.files.values())
                    .any(|f| self.opened.get(&f.key).map(|x| x.id) != f.version.map(|_| f.id))
                {
                    self.start(&k, tx, None);
                    return;
                }
                let count = s.units.len();
                let mut groups = vec![];
                let mut files = Set::default();
                let mut limited = false;
                let mut issues = 0;
                for u in &s.units {
                    for g in &u.groups {
                        if !groups.contains(g) {
                            groups.push(g.clone())
                        }
                    }
                    files.extend(u.files.keys().copied());
                    limited |= u.uncertain;
                    issues += u.issues.len()
                }
                let mut dependencies: Set<_> = s
                    .units
                    .iter()
                    .flat_map(|u| {
                        u.files
                            .values()
                            .filter(|f| f.version.is_none())
                            .map(|f| uri(&f.path))
                    })
                    .collect();
                if issues > 0 {
                    dependencies.extend(s.attempted.iter().map(|p| uri(p)));
                }
                dependencies.extend(s.settings_files().map(|p| uri(&p)));
                let info = json!({
                    "variant": variant_info(&s),
                    "reason": s.units.iter().flat_map(|u| &u.issues).next().map(|(_,message,_)|message),
                    "dependencies": dependencies,
                    "uri": uri(&s.file.path),
                    "version": s.file.version,
                    "epoch": epoch,
                    "state": if limited || issues > 0 { "partial" } else { "ready" },
                    "platformLimited": limited,
                    "issues": issues,
                    "units": count,
                    "files": files.len(),
                    "groups": groups,
                    "timing": s.timing,
                    "sequence": self.sequence,
                });
                self.ready.insert(k.clone(), s);
                self.publish();
                notify("shaderlab/status", info);
            } else {
                notify(
                    "shaderlab/status",
                    json!({"uri":uri(&self.opened[&k].path),"state":"failed","epoch":epoch}),
                )
            }
        }
        self.cache.gc();
    }

    fn configure(&mut self, p: &V, tx: &Sender<Event>) {
        self.defaults = Options::default();
        self.defaults.apply(p);
        let entries: Map<_, _> = p["entries"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(uri, keywords)| (uri_key(uri), keywords))
            .collect();
        let mut changed = vec![];
        for k in self.opened.keys() {
            let mut opt = self.defaults.clone();
            if let Some(config) = entries.get(k) {
                if config.is_array() {
                    opt.keywords = strings(config)
                } else {
                    opt.apply(config)
                }
            }
            if self.configs.get(k) != Some(&opt) {
                changed.push(k.clone());
            }
            self.configs.insert(k.clone(), opt);
        }
        if !changed.is_empty() {
            self.cancel_searches();
        }
        for k in changed {
            self.start(&k, tx, None)
        }
    }

    fn request(&self, v: &V) -> bool {
        let id = &v["id"];
        let p = &v["params"];
        let m = v["method"].as_str().unwrap_or_default();
        let k = doc(p);
        let version = p["textDocument"]["version"].as_i64();
        if !self.opened.contains_key(&k) || version.is_some() && self.opened[&k].version != version
        {
            error(id, -32801, "文档已变更");
            return true;
        }
        let explicit = p["entry"]
            .as_str()
            .map(uri_key)
            .filter(|k| self.opened.contains_key(k));
        if explicit.as_ref().is_some_and(|x| self.jobs.contains_key(x)) {
            return false;
        }
        let mut candidates: Vec<_> = self
            .ready
            .iter()
            .filter(|(key, s)| entry(key) && s.file_at(&k).is_some())
            .map(|(key, _)| key)
            .collect();
        candidates.sort();
        if (m == "shaderlab/entries" || !entry(&k) && explicit.is_none())
            && self.jobs.keys().any(|x| entry(x))
        {
            return false;
        }
        if m == "shaderlab/entries" {
            reply(
                id,
                json!(
                    candidates
                        .iter()
                        .map(|x| uri(&self.ready[*x].file.path))
                        .collect::<Vec<_>>()
                ),
            );
            return true;
        }
        let key = explicit
            .as_ref()
            .filter(|x| self.ready.get(*x).is_some_and(|s| s.file_at(&k).is_some()))
            .or_else(|| (candidates.len() == 1).then(|| candidates[0]))
            .unwrap_or(&k);
        if self.jobs.contains_key(key) {
            return false;
        }
        if let Some(s) = self.ready.get(key)
            && let Some(f) = s.file_at(&k)
        {
            if m == "shaderlab/context" {
                let mut sites = vec![];
                for unit in &s.units {
                    for (site, id) in &unit.includes {
                        if site.f == f.id {
                            sites.push(json!({
                                "range": f.range(*site),
                                "offset": site.a,
                                "uri": uri(&unit.files[id].path),
                            }));
                        }
                    }
                }
                reply(
                    id,
                    json!({"entry":uri(&s.file.path),"sites":sites,"inactive":query::inactive(s,f)}),
                );
                return true;
            }
            match query::request(s, f, m.rsplit('/').next().unwrap(), p) {
                Ok(r) => reply(id, r),
                Err(e) => error(id, -32602, &e),
            }
        } else {
            reply(id, V::Null)
        }
        true
    }

    fn drain(&mut self) {
        for v in std::mem::take(&mut self.pending) {
            if !self.request(&v) {
                self.pending.push(v)
            }
        }
    }

    fn rpc(&mut self, v: V, tx: &Sender<Event>) -> bool {
        let id = &v["id"];
        let p = &v["params"];
        let m = v["method"].as_str().unwrap_or_default();
        if let Some(n) = p["sequence"].as_u64() {
            self.sequence = n
        }
        match m {
            "initialize" => {
                self.roots = p["workspaceFolders"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|w| w["uri"].as_str().map(uri_path))
                    .collect();
                if self.roots.is_empty()
                    && let Some(root) = p["rootUri"].as_str()
                {
                    self.roots.push(uri_path(root))
                }
                reply(
                    id,
                    json!({
                        "serverInfo": {"name": "ShaderLab", "version": env!("CARGO_PKG_VERSION")},
                        "capabilities": {
                            "positionEncoding": "utf-16",
                            "textDocumentSync": 2,
                            "definitionProvider": true,
                            "hoverProvider": true,
                            "documentSymbolProvider": true,
                            "documentHighlightProvider": true,
                            "foldingRangeProvider": true,
                            "referencesProvider": true,
                            "workspaceSymbolProvider": true,
                            "renameProvider": {"prepareProvider": true},
                            "completionProvider": {"triggerCharacters": [".", "\"", "/", "#"]},
                            "signatureHelpProvider": {"triggerCharacters": ["(", ","]},
                        },
                    }),
                )
            }
            "shutdown" => {
                for c in self.jobs.values() {
                    c.1.store(true, Ordering::Release)
                }
                reply(id, V::Null)
            }
            "exit" => return false,
            "textDocument/didOpen" => {
                let d = &p["textDocument"];
                let file = File::new(
                    uri_path(d["uri"].as_str().unwrap_or_default()),
                    d["text"].as_str().unwrap_or_default().into(),
                    d["version"].as_i64(),
                );
                let k = file.key.clone();
                self.opened.insert(k.clone(), file);
                let mut opt = self.defaults.clone();
                opt.apply(p);
                self.configs.insert(k.clone(), opt);
                self.invalidate(&k, tx);
                self.publish()
            }
            "textDocument/didChange" => {
                let k = doc(p);
                if let Some(f) = self.opened.get(&k).and_then(|f| {
                    f.changed(&p["contentChanges"], p["textDocument"]["version"].as_i64()?)
                }) {
                    self.opened.insert(k.clone(), f);
                    self.invalidate(&k, tx);
                    self.publish()
                }
            }
            "textDocument/didClose" => {
                let k = doc(p);
                self.stop(&k);
                self.opened.remove(&k);
                self.configs.remove(&k);
                self.invalidate(&k, tx);
                self.cache.gc();
                self.publish();
                notify(
                    "shaderlab/status",
                    json!({"uri":p["textDocument"]["uri"],"state":"closed"}),
                );
            }
            "workspace/didChangeWatchedFiles" => {
                for change in p["changes"].as_array().into_iter().flatten() {
                    if let Some(u) = change["uri"].as_str() {
                        let k = uri_key(u);
                        if !self.opened.contains_key(&k) {
                            self.invalidate(&k, tx)
                        }
                    }
                }
                self.publish()
            }
            "shaderlab/configure" | "workspace/didChangeConfiguration" => {
                self.configure(
                    if m == "shaderlab/configure" {
                        p
                    } else {
                        &p["settings"]
                    },
                    tx,
                );
                self.publish()
            }
            "shaderlab/stats" => {
                self.cache.gc();
                reply(
                    id,
                    json!({
                        "syntaxFragments": self.cache.syntax.len(),
                        "opened": self.opened.len(),
                        "snapshots": self.ready.len(),
                        "jobs": self.busy,
                        "files": self.cache.count(),
                        "queries": self.search.len(),
                        "units": self.ready.values().map(|s| s.units.len()).sum::<usize>(),
                    }),
                )
            }
            "$/cancelRequest" => {
                let key = &p["id"];
                if let Some(c) = self.search.get(key) {
                    c.store(true, Ordering::Release)
                }
                self.pending.retain(|v| {
                    if &v["id"] == key {
                        error(key, -32800, "请求已取消");
                        false
                    } else {
                        true
                    }
                })
            }
            "workspace/symbol" | "shaderlab/search" => {
                self.start_search(id, &p["query"], m == "shaderlab/search", tx);
            }
            _ if id.is_null() => {}
            _ if m.starts_with("textDocument/") || m.starts_with("shaderlab/") => {
                if !self.request(&v) {
                    self.pending.push(v)
                }
            }
            _ => error(id, -32601, "Unsupported method"),
        }
        true
    }
}

pub fn run() {
    let _ = rayon::ThreadPoolBuilder::new()
        .num_threads(std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8)))
        .stack_size(8 * 1024 * 1024)
        .build_global();
    let (tx, rx) = unbounded();
    let reader = tx.clone();
    thread::spawn(move || {
        read(reader.clone());
        let _ = reader.send(Event::Quit);
    });
    let mut state = State::default();
    for event in rx {
        match event {
            Event::Quit => break,
            Event::Rpc(v) => {
                if !state.rpc(v, &tx) {
                    break;
                }
            }
            Event::Done(k, e, s) => state.done(k, e, s.map(|s| *s), &tx),
            Event::Batch(id, items) => {
                if state
                    .search
                    .get(&id)
                    .is_some_and(|c| !c.load(Ordering::Relaxed))
                {
                    notify("shaderlab/searchBatch", json!({"id":id,"items":items}))
                }
            }
            Event::Search(id, result, cancelled) => {
                let flag = state.search.remove(&id);
                if cancelled || flag.is_some_and(|x| x.load(Ordering::Relaxed)) {
                    error(&id, -32800, "搜索已取消")
                } else {
                    reply(&id, V::Array(result))
                }
            }
        }
        state.drain();
    }
}
