use super::*;

impl State {
    pub(super) fn start_search(&mut self, id: &V, query: &V, batch: bool, tx: &Sender<Event>) {
        let cancel = Cancel::default();
        self.search.insert(id.clone(), cancel.clone());
        let task = SearchTask {
            id: id.clone(),
            query: query.as_str().unwrap_or_default().to_owned(),
            roots: self.roots.clone(),
            opened: self.opened.clone(),
            tx: tx.clone(),
            options: self.defaults.clone(),
            configs: self.configs.clone(),
            batch,
            cancel,
        };
        search_worker().send(task).expect("search worker stopped");
    }
}

struct SearchTask {
    id: V,
    query: String,
    roots: Vec<PathBuf>,
    opened: Map<PathBuf, Arc<File>>,
    tx: Sender<Event>,
    options: Options,
    configs: Map<PathBuf, Options>,
    batch: bool,
    cancel: Cancel,
}

fn search_worker() -> &'static Sender<SearchTask> {
    static WORKER: std::sync::OnceLock<Sender<SearchTask>> = std::sync::OnceLock::new();
    WORKER.get_or_init(|| {
        let (tx, rx) = unbounded::<SearchTask>();
        thread::spawn(move || {
            let pool = rayon::ThreadPoolBuilder::new()
                .num_threads(2)
                .stack_size(8 * 1024 * 1024)
                .build()
                .unwrap();
            for task in rx {
                let id = task.id.clone();
                let tx = task.tx.clone();
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    pool.install(|| search(task))
                }))
                .is_err()
                {
                    let _ = tx.send(Event::Search(id, vec![], true));
                }
            }
        });
        tx
    })
}

fn search(task: SearchTask) {
    let SearchTask {
        id,
        query,
        roots: mut todo,
        opened,
        tx,
        options,
        configs,
        batch,
        cancel,
    } = task;
    let mut result = vec![];
    let mut seen = Set::default();
    let mut pending = vec![];
    let needle = query.to_lowercase();
    let cache = Arc::new(Cache::default());
    todo.extend(opened.values().map(|f| f.path.clone()));
    while let Some(path) = todo.pop() {
        if needle.is_empty() || cancel.load(Ordering::Relaxed) {
            break;
        }
        let key = path_key(&path);
        if !seen.insert(key.clone()) {
            continue;
        }
        if path.is_dir() {
            if let Ok(ls) = std::fs::read_dir(&path) {
                for d in ls.flatten() {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    if matches!(
                        d.file_name().to_string_lossy().to_lowercase().as_str(),
                        ".git"
                            | ".svn"
                            | "library"
                            | "temp"
                            | "node_modules"
                            | "obj"
                            | "logs"
                            | ".workspace"
                    ) || d.path().is_symlink()
                    {
                        continue;
                    }
                    todo.push(normalize(&d.path()))
                }
            }
            continue;
        }
        if !entry(&path)
            && !matches!(
                ext(&path).as_str(),
                "hlsl" | "cginc" | "hlsli" | "hlslinc" | "cg"
            )
        {
            continue;
        }
        let file = if let Some(f) = opened.get(&key) {
            f.clone()
        } else {
            let Ok(s) = std::fs::read_to_string(&path) else {
                continue;
            };
            if !s.to_lowercase().contains(&needle) {
                continue;
            }
            File::new(path.clone(), s.trim_start_matches('\u{feff}').into(), None)
        };
        let candidates: Vec<_> = file
            .ts
            .iter()
            .filter(|t| t.ident() && t.t().to_lowercase().contains(&needle))
            .collect();
        if candidates.is_empty() {
            continue;
        }
        let input = Input {
            root: project(&path, &[]),
            cache: cache.clone(),
            opened: opened.clone(),
            options: configs.get(&key).unwrap_or(&options).clone(),
            cancel: cancel.clone(),
            ..Default::default()
        };
        let Some(s) = pp::analyze(&input, file.clone()) else {
            break;
        };
        let mut defs = Map::default();
        for u in &s.units {
            for d in &u.model.decls {
                if !d.local {
                    defs.insert(u.ts[d.i].p, d.kind);
                }
            }
            for (p, _, on, _) in &u.macros {
                if *on {
                    defs.insert(*p, 14);
                }
            }
        }
        for n in &file.lab.nodes {
            defs.insert(n.sel, n.kind);
        }
        for t in candidates {
            let kind = defs.get(&t.p);
            if !batch && kind.is_none() {
                continue;
            }
            let status = if kind.is_none() {
                "未验证 · 文本匹配"
            } else if entry(&path) {
                "入口声明"
            } else {
                "文件内声明 · 入口未验证"
            };
            let item = json!({
                "name": t.t(),
                "kind": kind.copied().unwrap_or(13),
                "location": file.loc(t.p),
                "containerName": status,
            });
            if batch {
                pending.push(item);
                if pending.len() >= 32 {
                    let _ = tx.send(Event::Batch(id.clone(), std::mem::take(&mut pending)));
                }
            } else {
                result.push(item)
            }
        }
        drop(s);
        drop(input);
        cache.gc();
    }
    if !pending.is_empty() {
        let _ = tx.send(Event::Batch(id.clone(), pending));
    }
    let _ = tx.send(Event::Search(id, result, cancel.load(Ordering::Relaxed)));
}
