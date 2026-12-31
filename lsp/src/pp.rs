use super::*;
use environment::{Environment, Requirements};
use rayon::prelude::*;
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};

pub type Cancel = Arc<AtomicBool>;

#[derive(Clone, Default, PartialEq)]
pub struct Options {
    pub api: String,
    pub platform: String,
    pub stage: String,
    pub keywords: Vec<String>,
    pub defines: Vec<String>,
}

#[derive(Default)]
pub struct Input {
    pub cache: Arc<Cache>,
    pub opened: Map<PathBuf, Arc<File>>,
    pub root: PathBuf,
    pub options: Options,
    pub cancel: Cancel,
    pub resolved: Mutex<Map<PathBuf, Option<Arc<File>>>>,
    pub packages: std::sync::OnceLock<Map<String, PathBuf>>,
}

impl Input {
    fn load(&self, p: &Path) -> Option<Arc<File>> {
        // macOS volumes can differ in case sensitivity. Resolve existing includes
        // to their disk spelling before matching unsaved buffers and dependencies.
        #[cfg(target_os = "macos")]
        let p = disk_spelling(p);
        #[cfg(target_os = "macos")]
        let p = p.as_path();
        let key = path_key(p);
        if let Some(f) = self.opened.get(&key) {
            return Some(f.clone());
        }
        if let Some(f) = self.resolved.lock().unwrap().get(&key) {
            return f.clone();
        }
        let f = self.cache.read(&key, p);
        self.resolved.lock().unwrap().insert(key, f.clone());
        f
    }

    fn packages(&self) -> &Map<String, PathBuf> {
        self.packages.get_or_init(|| package_paths(&self.root))
    }
}

#[derive(Clone)]
struct Macro {
    builtin: bool,
    params: Option<Vec<Str>>,
    body: Vec<Tok>,
    def: Span,
}

#[derive(Debug)]
pub struct Expansion {
    pub call: Span,
    pub def: Span,
    pub text: String,
    pub parent: u32,
    pub pasted: bool,
}

#[derive(Default)]
pub struct Unit {
    pub label: String,
    settings: UnitSettings,
    pub builtins: Vec<String>,
    pub selected: Vec<String>,
    requirements: Requirements,
    pub ts: Vec<Tok>,
    pub files: Map<Id, Arc<File>>,
    pub includes: Vec<(Span, Id)>,
    pub traces: Vec<Expansion>,
    pub macros: Vec<(Span, Str, bool, usize)>,
    pub marks: Vec<(Span, bool)>,
    pub issues: Vec<(Span, String, u8)>,
    pub groups: Vec<Vec<String>>,
    stages: Vec<(String, String, Vec<String>)>,
    pub entries: Vec<(Span, Str)>,
    pub visits: Vec<(Id, usize, usize, Vec<Span>)>,
    pub uncertain: bool,
    pub limited: Set<Span>,
    keywords: Vec<(String, String)>,
    pub model: semantics::Model,
}

pub struct Snapshot {
    pub file: Arc<File>,
    pub units: Vec<Unit>,
    pub environment: Environment,
    pub stages: Vec<String>,
    pub stage: String,
    pub skipped: Vec<Span>,
    pub attempted: Set<PathBuf>,
    pub root: PathBuf,
    pub timing: V,
}

impl Snapshot {
    pub fn file_at(&self, p: &Path) -> Option<&Arc<File>> {
        if self.file.key == p {
            return Some(&self.file);
        }
        self.units
            .iter()
            .flat_map(|u| u.files.values())
            .find(|f| f.key == p)
    }

    pub fn depends(&self, p: &Path) -> bool {
        self.attempted.contains(p)
            || self.file_at(p).is_some()
            || self.settings_files().any(|file| path_key(&file) == p)
    }
    pub fn settings_files(&self) -> impl Iterator<Item = PathBuf> + '_ {
        environment::PROJECT_FILES
            .into_iter()
            .chain(
                self.environment
                    .watch_module
                    .then_some("Packages/manifest.json"),
            )
            .map(|name| self.root.join(name))
    }
}

struct Processor<'a> {
    input: &'a Input,
    env: &'a Environment,
    u: Unit,
    defs: Map<Str, Macro>,
    stack: Vec<Arc<File>>,
    chain: Vec<Span>,
    once: Set<Id>,
    stage: String,
    discovery: bool,
    budget: usize,
    depth: usize,
    unknown: bool,
}

fn blank(text: &str) -> Vec<Tok> {
    lex(text, 0)
        .into_iter()
        .map(|mut t| {
            t.p = Span::default();
            t
        })
        .collect()
}

fn args(t: &[Tok], i: usize) -> Option<(Vec<&[Tok]>, usize)> {
    if word(t, i) != "(" {
        return None;
    }
    let mut start = i + 1;
    let mut d = 0;
    let mut out = vec![];
    for j in i + 1..t.len() {
        match word(t, j) {
            "(" => d += 1,
            ")" if d == 0 => {
                out.push(&t[start..j]);
                return Some((out, j + 1));
            }
            ")" => d -= 1,
            "," if d == 0 => {
                out.push(&t[start..j]);
                start = j + 1
            }
            _ => {}
        }
    }
    None
}

impl<'a> Processor<'a> {
    fn new(
        input: &'a Input,
        env: &'a Environment,
        stage: &str,
        extra: &[String],
        builtins: &[String],
        discovery: bool,
    ) -> Self {
        let mut p = Self {
            input,
            env,
            u: Unit::default(),
            defs: Map::default(),
            stack: vec![],
            chain: vec![],
            once: Set::default(),
            stage: stage.into(),
            discovery,
            budget: 2_000_000,
            depth: 0,
            unknown: false,
        };
        for def in env.common.iter().chain(builtins) {
            p.set(def, true)
        }
        if !stage.is_empty() {
            p.set(&format!("SHADER_STAGE_{}", stage.to_uppercase()), true)
        }
        for s in input.options.defines.iter().chain(extra) {
            p.set(s, false)
        }
        p
    }

    fn set(&mut self, define: &str, builtin: bool) {
        let (name, value) = define.split_once('=').unwrap_or((define, "1"));
        self.defs.insert(
            name.into(),
            Macro {
                builtin,
                params: None,
                body: blank(value),
                def: Span::default(),
            },
        );
    }

    fn expand(&mut self, ts: &[Tok], disabled: &mut Vec<Str>, out: &mut Vec<Tok>) {
        let mut i = 0;
        while i < ts.len() {
            if self.budget == 0 || self.depth >= 64 || out.len() > 1_500_000 {
                self.budget = 0;
                return;
            }
            let t = &ts[i];
            i += 1;
            if t.t() == "\n" {
                continue;
            }
            let Some(m) = self.defs.get(t.t()) else {
                out.push(t.clone());
                continue;
            };
            if disabled.len() >= 64 || disabled.contains(&t.s) {
                out.push(t.clone());
                continue;
            }
            let actual = if m.params.is_some() {
                let Some((a, end)) = args(ts, i) else {
                    out.push(t.clone());
                    continue;
                };
                i = end;
                a
            } else {
                vec![]
            };
            let m = m.clone();
            self.budget = self.budget.saturating_sub(1 + m.body.len());
            let origin = self.u.traces.len() as u32 + 1;
            self.u.traces.push(Expansion {
                call: t.p,
                def: m.def,
                text: String::new(),
                parent: t.origin,
                pasted: false,
            });
            let param = |s: &str| {
                m.params
                    .as_ref()?
                    .iter()
                    .position(|a| a.as_ref() == s)
                    .and_then(|n| actual.get(n).copied())
            };
            let mut repl: Vec<Tok> = vec![];
            let mut paste = false;
            let mut j = 0;
            while j < m.body.len() {
                let b = &m.body[j];
                j += 1;
                if b.t() == "##" {
                    paste = true;
                    continue;
                }
                let start = repl.len();
                if b.t() == "#"
                    && let Some(a) = param(word(&m.body, j))
                {
                    let s = join(a).replace('\\', "\\\\").replace('"', "\\\"");
                    repl.push(Tok::new(&format!("\"{s}\""), t.p));
                    j += 1;
                } else if let Some(a) = param(b.t()) {
                    if paste || word(&m.body, j) == "##" {
                        repl.extend_from_slice(a)
                    } else {
                        self.depth += 1;
                        self.expand(a, disabled, &mut repl);
                        self.depth -= 1
                    }
                } else {
                    repl.push(Tok {
                        s: b.s.clone(),
                        p: t.p,
                        origin,
                    })
                }
                for r in &mut repl[start..] {
                    if r.origin == 0 || r.origin == t.origin {
                        r.origin = origin
                    }
                }
                if paste && start > 0 && start < repl.len() {
                    let r = repl.remove(start);
                    repl[start - 1] = Tok {
                        s: format!("{}{}", repl[start - 1].t(), r.t()).into(),
                        p: t.p,
                        origin,
                    };
                    self.u.traces[origin as usize - 1].pasted = true;
                }
                paste = false;
            }
            disabled.push(t.s.clone());
            let before = out.len();
            if word(ts, i) == "("
                && repl
                    .last()
                    .is_some_and(|b| self.defs.get(b.t()).is_some_and(|d| d.params.is_some()))
                && let Some((_, end)) = args(ts, i)
            {
                repl.extend_from_slice(&ts[i..end]);
                i = end
            }
            self.expand(&repl, disabled, out);
            disabled.pop();
            if let Some(first) = out.get_mut(before)
                && first.origin == 0
            {
                first.origin = origin
            }
            if !self.discovery {
                self.u.traces[origin as usize - 1].text =
                    join(&out[before..out.len().min(before + 64)])
            }
        }
    }

    fn expanded(&mut self, t: &[Tok]) -> Vec<Tok> {
        let mut v = vec![];
        self.expand(t, &mut vec![], &mut v);
        v
    }

    fn condition(&mut self, op: &str, t: &[Tok]) -> bool {
        self.unknown = t.iter().any(|x| {
            !self.env.platform_known
                && environment::known_platform_macro(x.t())
                && !self.defs.contains_key(x.t())
        });
        self.u.uncertain |= self.unknown;
        let mut s = vec![];
        let mut i = 0;
        while i < t.len() {
            if word(t, i) == "defined" || op == "ifdef" || op == "ifndef" {
                if op != "ifdef" && op != "ifndef" {
                    i += 1
                }
                let paren = word(t, i) == "(";
                if paren {
                    i += 1
                }
                let Some(x) = t.get(i) else { break };
                let m = self.defs.get(x.t());
                if let Some(m) = m {
                    self.u.traces.push(Expansion {
                        call: x.p,
                        def: m.def,
                        text: join(&m.body),
                        parent: 0,
                        pasted: false,
                    });
                }
                s.push(Tok::new(if m.is_some() { "1" } else { "0" }, x.p));
                i += 1 + usize::from(paren);
            } else {
                s.push(t[i].clone());
                i += 1
            }
        }
        (expr::integer(&self.expanded(&s)) != 0) ^ (op == "ifndef")
    }

    fn resolve(&self, name: &str) -> Option<Arc<File>> {
        let rel = Path::new(name);
        if rel.is_absolute() {
            return self.input.load(&normalize(rel));
        }
        if !name.starts_with("Packages/") && !name.starts_with("Assets/") {
            for f in self.stack.iter().rev() {
                if let Some(file) = self.input.load(&normalize(&f.path.parent()?.join(rel))) {
                    return Some(file);
                }
            }
        }
        if let Some(file) = self.input.load(&normalize(&self.input.root.join(rel))) {
            return Some(file);
        }
        if let Some((pkg, tail)) = name
            .strip_prefix("Packages/")
            .and_then(|r| r.split_once('/'))
            && let Some(base) = self.input.packages().get(&pkg.to_lowercase())
        {
            return self.input.load(&normalize(&base.join(tail)));
        }
        None
    }

    fn pragma(&mut self, t: &[Tok]) {
        let k = word(t, 0);
        let Some(name) = t.get(1) else { return };
        if matches!(
            k,
            "vertex"
                | "fragment"
                | "hull"
                | "domain"
                | "geometry"
                | "kernel"
                | "surface"
                | "raytracing"
        ) {
            if self.discovery {
                let mut extra = vec![];
                if k == "kernel" {
                    let mut i = 2;
                    while i < t.len() {
                        if word(t, i + 1) == "=" {
                            extra.push(format!("{}={}", t[i].t(), word(t, i + 2)));
                            i += 3;
                        } else {
                            extra.push(t[i].t().into());
                            i += 1;
                        }
                    }
                }
                let stage = if k == "kernel" { "compute" } else { k };
                self.u.stages.push((stage.into(), name.t().into(), extra));
            } else {
                self.u.entries.push((name.p, name.s.clone()));
            }
        } else if k.starts_with("multi_compile") || k.starts_with("shader_feature") {
            let mut group: Vec<String> = t[1..]
                .iter()
                .filter(|x| x.ident())
                .map(|x| {
                    if x.t().trim_matches('_').is_empty() {
                        "_".into()
                    } else {
                        x.t().into()
                    }
                })
                .collect();
            let mut seen = Set::default();
            group.retain(|name| seen.insert(name.clone()));
            if group.iter().all(|name| name == "_") {
                return;
            }
            if group.len() == 1 && k.starts_with("shader_feature") {
                group.insert(0, "_".into())
            }
            let selected = group
                .iter()
                .find(|n| self.input.options.keywords.contains(n))
                .or_else(|| group.iter().find(|n| *n == "_"))
                .unwrap_or(&group[0]);
            let stage = match k.rsplit('_').next().unwrap() {
                suffix
                @ ("vertex" | "fragment" | "geometry" | "domain" | "hull" | "raytracing") => suffix,
                _ => "",
            };
            if self.discovery && selected != "_" {
                self.u.keywords.push((stage.into(), selected.clone()));
            }
            if stage.is_empty() || stage == self.stage {
                if selected != "_" {
                    self.set(selected, false);
                    self.u.selected.push(selected.clone())
                }
                if !self.discovery {
                    self.u.groups.push(group)
                }
            }
        } else if self.discovery && matches!(k, "target" | "require") {
            self.u.requirements.add(k, &t[1..]);
        }
    }

    fn process(&mut self, file: Arc<File>, (start, end): lab::Part, pragmas: bool) {
        if self.once.contains(&file.id) || self.input.cancel.load(Ordering::Relaxed) {
            return;
        }
        let first = self.u.ts.len();
        self.u.files.insert(file.id, file.clone());
        self.stack.push(file.clone());
        let ts = &file.ts;
        let mut i = start;
        let mut active = true;
        let mut cond: Vec<(bool, bool, Span)> = vec![];
        let mut limited = vec![];
        while i < end {
            if self.input.cancel.load(Ordering::Relaxed) {
                break;
            }
            if self.budget == 0 || self.u.ts.len() > 1_500_000 {
                self.u.issues.push((ts[i].p, "已达到宏展开上限".into(), 2));
                break;
            }
            if ts[i].t() == "\n" {
                i += 1;
                continue;
            }
            let begin = i;
            if word(ts, i) != "#" {
                while i < end && word(ts, i) != "#" {
                    i += 1
                }
                let span = ts[begin].p.through(ts[i - 1].p);
                self.u.marks.push((span, active));
                if limited.contains(&true) {
                    self.u.limited.insert(span);
                }
                if active && !self.discovery {
                    let mut out = std::mem::take(&mut self.u.ts);
                    self.expand(&ts[begin..i], &mut vec![], &mut out);
                    self.u.ts = out;
                }
                continue;
            }
            while i < end && word(ts, i) != "\n" {
                i += 1
            }
            if i <= begin + 1 {
                continue;
            }
            let op = word(ts, begin + 1);
            let t = &ts[begin + 2..i];
            let p = ts[begin].p.through(ts[i - 1].p);
            // A directive can be active in one stage and inactive in another.
            if !matches!(op, "if" | "ifdef" | "ifndef" | "elif" | "else" | "endif") {
                self.u.marks.push((p, active));
                if limited.contains(&true) {
                    self.u.limited.insert(p);
                }
            }
            match op {
                "if" | "ifdef" | "ifndef" => {
                    let on = active && self.condition(op, t);
                    limited.push(active && self.unknown);
                    cond.push((active, on, p));
                    active = on
                }
                "elif" | "else" => {
                    if let Some((parent, taken, _)) = cond.last_mut() {
                        active = *parent && !*taken && (op == "else" || self.condition(op, t));
                        if op == "elif" && *parent && !*taken && self.unknown {
                            *limited.last_mut().unwrap() = true
                        }
                        *taken |= active
                    } else {
                        self.u.issues.push((p, format!("孤立的 #{op}"), 1))
                    }
                }
                "endif" => {
                    if let Some((parent, _, _)) = cond.pop() {
                        limited.pop();
                        active = parent
                    } else {
                        self.u.issues.push((p, "孤立的 #endif".into(), 1))
                    }
                }
                _ if !active => {}
                "define" | "undef" if !t.is_empty() => {
                    let n = &t[0];
                    let mut j = 1;
                    self.u
                        .macros
                        .push((n.p, n.s.clone(), op == "define", self.u.ts.len()));
                    if op == "undef" {
                        self.defs.remove(n.t());
                        continue;
                    }
                    let params = if word(t, 1) == "("
                        && t[1].p.a == n.p.b
                        && let Some((_, end)) = args(t, 1)
                    {
                        j = end;
                        Some(
                            t[2..j - 1]
                                .iter()
                                .filter(|x| x.ident())
                                .map(|x| x.s.clone())
                                .collect(),
                        )
                    } else {
                        None
                    };
                    self.defs.insert(
                        n.s.clone(),
                        Macro {
                            builtin: matches!(
                                n.t(),
                                "UNITY_REVERSED_Z"
                                    | "UNITY_UV_STARTS_AT_TOP"
                                    | "UNITY_NEAR_CLIP_VALUE"
                                    | "UNITY_RAW_FAR_CLIP_VALUE"
                            ),
                            def: n.p,
                            params,
                            body: t[j..].to_vec(),
                        },
                    );
                }
                "pragma" if word(t, 0) == "once" => {
                    self.once.insert(file.id);
                }
                "pragma" if pragmas => self.pragma(t),
                "include" | "include_with_pragmas" if !t.is_empty() => {
                    let expanded = self.expanded(t);
                    let raw = expanded.iter().map(Tok::t).collect::<String>();
                    let name = raw.trim_matches(['<', '>', '"']).replace('\\', "/");
                    let site = t[0].p.through(t.last().unwrap().p);
                    if let Some(child) = self.resolve(&name) {
                        self.u.includes.push((site, child.id));
                        self.u.files.insert(child.id, child.clone());
                        if self.once.contains(&child.id) {
                            continue;
                        }
                        if self.stack.iter().any(|f| f.id == child.id) {
                            let mut head = child.ts.iter().filter(|x| x.t() != "\n").map(Tok::t);
                            if head.next() == Some("#")
                                && head.next() == Some("ifndef")
                                && head.next().is_some_and(|n| self.defs.contains_key(n))
                            {
                                continue;
                            }
                            self.u.issues.push((site, format!("循环引入 {name}"), 2));
                            continue;
                        }
                        if self.stack.len() >= 96 {
                            self.u.issues.push((site, "引入层级过深".into(), 2));
                            continue;
                        }
                        let len = child.ts.len();
                        self.chain.push(site);
                        self.process(child, (0, len), pragmas && op == "include_with_pragmas");
                        self.chain.pop();
                    } else {
                        self.u.issues.push((site, format!("无法读取 {name}"), 2))
                    }
                }
                "error" if !self.u.uncertain && self.u.issues.is_empty() => {
                    self.u.issues.push((p, join(t), 2))
                }
                _ => {}
            }
        }
        for (_, _, p) in cond {
            self.u.issues.push((p, "缺少 #endif".into(), 1))
        }
        self.u
            .visits
            .push((file.id, first, self.u.ts.len(), self.chain.clone()));
        self.stack.pop();
    }

    fn program(mut self, f: &Arc<File>, program: &lab::Program) -> Unit {
        self.u.files.insert(f.id, f.clone());
        for part in &program.parts {
            self.process(f.clone(), *part, true)
        }
        if !self.discovery {
            for (name, definition) in &self.defs {
                if definition.builtin {
                    let value = join(&definition.body);
                    self.u.builtins.push(if value == "1" || value.is_empty() {
                        name.to_string()
                    } else {
                        format!("{name}={value}")
                    });
                }
            }
            self.u.builtins.sort();
        }
        self.u
    }
}

pub fn analyze(input: &Input, file: Arc<File>) -> Option<Snapshot> {
    rebuild(input, file, vec![])
}

#[derive(Default, PartialEq)]
struct UnitSettings {
    extra: Vec<String>,
    builtins: Vec<String>,
}

struct Job<'a> {
    program: &'a lab::Program,
    stage: String,
    label: String,
    settings: UnitSettings,
    previous: Option<Unit>,
}

pub fn rebuild(input: &Input, file: Arc<File>, mut reusable: Vec<Unit>) -> Option<Snapshot> {
    use std::time::Instant;
    let start = Instant::now();
    let environment = Environment::read(&input.root, &input.options);
    let mut jobs = vec![];
    let mut stages = vec![];
    for program in &file.lab.programs {
        if input.cancel.load(Ordering::Relaxed) {
            return None;
        }
        let disc = Processor::new(input, &environment, "", &[], &[], true).program(&file, program);
        let names: Vec<_> = disc
            .stages
            .iter()
            .map(|(stage, _, _)| stage.clone())
            .collect();
        for name in &names {
            if !stages.contains(name) {
                stages.push(name.clone())
            }
        }
        let mut entries = disc.stages;
        if entries.is_empty() {
            entries.push(Default::default())
        }
        for (stage, name, mut extra) in entries {
            extra.extend(
                disc.keywords
                    .iter()
                    .filter(|(key, _)| key.is_empty() || key == &stage)
                    .map(|(_, s)| s.clone()),
            );
            let builtins = disc.requirements.defines(&names, &extra);
            let label = format!("{} {} {}", program.name, stage, name)
                .trim()
                .to_string();
            jobs.push(Job {
                program,
                stage,
                label,
                settings: UnitSettings { extra, builtins },
                previous: None,
            })
        }
    }
    let stage = stages
        .iter()
        .find(|s| **s == input.options.stage)
        .cloned()
        .unwrap_or_default();
    let mut skipped = vec![];
    if !stage.is_empty() {
        jobs.retain(|job| job.stage == stage);
        let included: Set<_> = jobs
            .iter()
            .filter_map(|job| job.program.parts.last())
            .collect();
        for program in &file.lab.programs {
            if let Some(&(a, b)) = program.parts.last()
                && !included.contains(&(a, b))
                && a < b
            {
                skipped.push(file.ts[a].p.through(file.ts[b - 1].p));
            }
        }
    }
    // A changed include_with_pragmas can change the requirements of another unit.
    for job in &mut jobs {
        job.previous = reusable
            .iter()
            .position(|u| u.label == job.label && u.settings == job.settings)
            .map(|i| reusable.swap_remove(i));
    }
    let discovery = start.elapsed().as_micros() as u64;
    let reused = jobs.iter().filter(|job| job.previous.is_some()).count();
    let work = jobs
        .into_par_iter()
        .map(|job| {
            if let Some(unit) = job.previous {
                return Some((unit, 0, 0, 0));
            }
            let now = Instant::now();
            let mut u = Processor::new(
                input,
                &environment,
                &job.stage,
                &job.settings.extra,
                &job.settings.builtins,
                false,
            )
            .program(&file, job.program);
            u.label = job.label;
            u.settings = job.settings;
            u.issues
                .extend(file.lab.issues.iter().map(|(p, s)| (*p, s.clone(), 1)));
            let pp = now.elapsed().as_micros() as u64;
            if input.cancel.load(Ordering::Relaxed) {
                return None;
            }
            let syntax = semantics::build(&mut u, &input.cache.syntax, &input.cancel);
            Some((u, pp, syntax, now.elapsed().as_micros() as u64))
        })
        .collect::<Option<Vec<_>>>()?;
    if input.cancel.load(Ordering::Relaxed) {
        return None;
    }
    let mut times = [0u64; 3];
    let mut units = vec![];
    for (u, pp, syn, total) in work {
        times[0] += pp;
        times[1] += syn;
        times[2] += total.saturating_sub(pp + syn);
        units.push(u)
    }
    let timing = json!({
        "reusedUnits": reused,
        "wallUs": start.elapsed().as_micros() as u64,
        "discoveryUs": discovery,
        "preprocessSumUs": times[0],
        "syntaxSumUs": times[1],
        "bindSumUs": times[2],
    });
    Some(Snapshot {
        file,
        units,
        environment,
        stages,
        stage,
        skipped,
        root: input.root.clone(),
        attempted: input.resolved.lock().unwrap().keys().cloned().collect(),
        timing,
    })
}
