use super::*;
use pp::{Cancel, Unit};
use std::{
    hash::{Hash, Hasher},
    sync::{Mutex, OnceLock, atomic::Ordering},
};

mod types;
pub use types::*;

#[derive(Default)]
struct Syntax {
    names: Vec<usize>,
    functions: Vec<usize>,
}

type Cell = Arc<OnceLock<Syntax>>;

#[derive(Default)]
pub struct SyntaxCache(Mutex<Map<(u64, u64, usize), Cell>>);

impl SyntaxCache {
    pub fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    pub fn gc(&self) {
        self.0
            .lock()
            .unwrap()
            .retain(|_, v| Arc::strong_count(v) > 1)
    }

    fn fragment(&self, t: &[Tok], parser: &mut Option<tree_sitter::Parser>) -> Cell {
        let mut h = rustc_hash::FxHasher::default();
        let mut check = std::hash::DefaultHasher::new();
        for x in t {
            x.t().hash(&mut h);
            x.t().hash(&mut check)
        }
        let key = (h.finish(), check.finish(), t.len());
        let slot = self.0.lock().unwrap().entry(key).or_default().clone();
        slot.get_or_init(|| {
            let parser = parser.get_or_insert_with(|| {
                let mut p = tree_sitter::Parser::new();
                p.set_language(&tree_sitter_hlsl::LANGUAGE_HLSL.into())
                    .unwrap();
                p
            });
            let mut text = String::new();
            let mut starts = vec![];
            for x in t {
                starts.push(text.len());
                text.push_str(x.t());
                text.push(' ')
            }
            let mut syntax = Syntax::default();
            if let Some(tree) = parser.parse(&text, None) {
                let mut cursor = tree.walk();
                loop {
                    let n = cursor.node();
                    if matches!(
                        n.kind(),
                        "function_declarator"
                            | "declaration"
                            | "parameter_declaration"
                            | "field_declaration"
                            | "type_definition"
                            | "init_declarator"
                    ) && let Some(d) = n.child_by_field_name("declarator")
                        && let Ok(i) = starts.binary_search(&d.start_byte())
                    {
                        syntax.names.push(i);
                        if n.kind() == "function_declarator" {
                            syntax.functions.push(i)
                        }
                    }
                    if matches!(
                        n.kind(),
                        "translation_unit"
                            | "function_definition"
                            | "function_declarator"
                            | "compound_statement"
                            | "declaration"
                            | "field_declaration_list"
                            | "struct_specifier"
                            | "cbuffer_specifier"
                            | "parameter_list"
                            | "ERROR"
                            | "if_statement"
                            | "else_clause"
                            | "for_statement"
                            | "while_statement"
                            | "switch_statement"
                            | "case_statement"
                    ) && cursor.goto_first_child()
                    {
                        continue;
                    }
                    while !cursor.goto_next_sibling() {
                        if !cursor.goto_parent() {
                            return syntax;
                        }
                    }
                }
            }
            syntax
        });
        slot
    }
}

pub const FN: u8 = 12;
pub const VAR: u8 = 13;
pub const FIELD: u8 = 8;
pub const STRUCT: u8 = 23;
pub const ALIAS: u8 = 26;
pub const BUFFER: u8 = 5;
#[derive(Default, Clone, Debug)]
pub struct Param {
    pub ty: String,
    pub name: String,
    pub dir: String,
    pub optional: bool,
}

impl Param {
    pub fn display(&self) -> String {
        format!("{}{} {}", self.dir, self.ty, self.name)
            .trim()
            .to_string()
    }
}

#[derive(Default, Clone, Debug)]
pub struct Decl {
    pub i: usize,
    pub kind: u8,
    pub ty: String,
    pub owner: String,
    pub params: Vec<Param>,
    pub scope: (usize, usize),
    pub end: usize,
    pub local: bool,
    pub readonly: bool,
}

#[derive(Default)]
pub struct Model {
    pub decls: Vec<Decl>,
    pub names: Map<Str, Vec<usize>>,
    pub pairs: Vec<u32>,
    fragments: Vec<Cell>,
}

impl Model {
    fn add(&mut self, t: &[Tok], d: Decl) {
        self.names
            .entry(t[d.i].s.clone())
            .or_default()
            .push(self.decls.len());
        self.decls.push(d)
    }

    pub fn ids(&self, name: &str) -> &[usize] {
        self.names.get(name).map_or(&[], Vec::as_slice)
    }

    pub fn pair(&self, i: usize) -> Option<usize> {
        self.pairs
            .get(i)
            .copied()
            .filter(|&n| n != u32::MAX)
            .map(|n| n as usize)
    }

    pub fn parts(&self, t: &[Tok], a: usize, b: usize) -> Vec<(usize, usize)> {
        if a >= b {
            return vec![];
        }
        let mut parts = vec![];
        let mut i = a;
        let mut start = a;
        while i < b {
            match word(t, i) {
                "(" | "[" | "{" => {
                    if let Some(j) = self.pair(i) {
                        i = j
                    }
                }
                "," => {
                    parts.push((start, i));
                    start = i + 1
                }
                _ => {}
            }
            i += 1
        }
        parts.push((start, b));
        parts
    }
}

fn modifier(s: &str) -> bool {
    matches!(
        s,
        "in" | "out"
            | "inout"
            | "inline"
            | "static"
            | "const"
            | "uniform"
            | "extern"
            | "precise"
            | "volatile"
            | "row_major"
            | "column_major"
            | "groupshared"
            | "linear"
            | "centroid"
            | "nointerpolation"
            | "noperspective"
            | "sample"
            | "snorm"
            | "unorm"
            | "point"
            | "line"
            | "triangle"
            | "lineadj"
            | "triangleadj"
            | "globallycoherent"
            | "typedef"
    )
}

fn type_at(t: &[Tok], mut i: usize) -> Option<(String, usize)> {
    while modifier(word(t, i)) {
        i += 1
    }
    if !t.get(i)?.ident()
        || matches!(
            word(t, i),
            "return"
                | "break"
                | "continue"
                | "else"
                | "case"
                | "discard"
                | "if"
                | "while"
                | "for"
                | "switch"
                | "struct"
                | "cbuffer"
                | "tbuffer"
                | "do"
        )
    {
        return None;
    }
    let mut ty = word(t, i).to_string();
    i += 1;
    if word(t, i) == "<" {
        let mut depth = 0;
        for _ in 0..32 {
            let w = word(t, i);
            match w {
                "<" => depth += 1,
                ">" => depth -= 1,
                ">>" => depth -= 2,
                "" | ";" | "{" | "}" => return None,
                _ => {}
            }
            ty.push_str(w);
            i += 1;
            if depth <= 0 {
                break;
            }
        }
    }
    Some((ty, i))
}

fn array(m: &Model, t: &[Tok], mut ty: String, mut i: usize) -> String {
    while word(t, i) == "[" {
        ty.push_str("[]");
        if let Some(j) = m.pair(i) {
            i = j + 1
        } else {
            break;
        }
    }
    ty
}

pub fn build(u: &mut Unit, cache: &SyntaxCache, cancel: &Cancel) -> u64 {
    let t = &u.ts;
    let mut model = Model {
        pairs: vec![u32::MAX; t.len()],
        ..Default::default()
    };
    let mut stacks: [Vec<usize>; 3] = Default::default();
    let mut start = 0;
    let mut parser = None;
    let mut declared = Set::default();
    let mut functions = Set::default();
    let now = std::time::Instant::now();
    for (i, x) in t.iter().enumerate() {
        let s = x.t();
        if let Some(k) = ["{", "(", "["].iter().position(|&q| q == s) {
            stacks[k].push(i)
        }
        if let Some(k) = ["}", ")", "]"].iter().position(|&q| q == s)
            && let Some(j) = stacks[k].pop()
        {
            model.pairs[j] = i as u32;
            model.pairs[i] = j as u32;
        }
        if (matches!(s, ";" | "}") && stacks[0].is_empty()) || i + 1 == t.len() {
            if cancel.load(Ordering::Relaxed) {
                return 0;
            }
            if i > start {
                let cell = cache.fragment(&t[start..=i], &mut parser);
                let syntax = cell.get().unwrap();
                declared.extend(syntax.names.iter().map(|n| n + start));
                functions.extend(syntax.functions.iter().map(|n| n + start));
                model.fragments.push(cell);
            }
            start = i + 1;
        }
    }
    if u.issues.is_empty() && !u.uncertain {
        for (stack, close) in stacks.iter().zip(["}", ")", "]"]) {
            if let Some(&i) = stack.last()
                && t[i].origin == 0
            {
                u.issues.push((t[i].p, format!("缺少 {close}"), 1));
            }
        }
    }
    let syn = now.elapsed().as_micros() as u64;
    let mut blocks = vec![(0, t.len(), String::new())];
    let mut owners = Map::default();
    let mut loop_ends = Map::default();
    for (k, x) in t.iter().enumerate() {
        if x.t() == "for"
            && word(t, k + 1) == "("
            && let Some(close) = model.pair(k + 1)
        {
            let end = if word(t, close + 1) == "{" {
                model.pair(close + 1)
            } else {
                (close + 1..t.len()).find(|&j| word(t, j) == ";")
            };
            if let Some(end) = end {
                loop_ends.insert(k + 2, end);
            }
        }
    }
    let mut i = 0;
    while i < t.len() {
        let w = word(t, i);
        if w == "{" {
            blocks.push((
                i + 1,
                model.pair(i).unwrap_or(t.len()),
                owners.remove(&i).unwrap_or_default(),
            ));
            i += 1;
            continue;
        }
        if w == "}" {
            if blocks.len() > 1 {
                blocks.pop();
            }
            i += 1;
            continue;
        }
        if matches!(w, "struct" | "cbuffer" | "tbuffer") && t.get(i + 1).is_some_and(Tok::ident) {
            let body = (i + 2..t.len())
                .take_while(|&j| word(t, j) != ";")
                .find(|&j| word(t, j) == "{");
            let ty = word(t, i + 1).to_string();
            if let Some(b) = body {
                owners.insert(
                    b,
                    if w == "struct" {
                        ty.clone()
                    } else {
                        "$buffer".into()
                    },
                );
            }
            model.add(
                t,
                Decl {
                    i: i + 1,
                    kind: if w == "struct" { STRUCT } else { BUFFER },
                    ty,
                    scope: (0, t.len()),
                    end: body.and_then(|b| model.pair(b)).unwrap_or(i + 1),
                    ..Default::default()
                },
            );
            i = body.unwrap_or(i + 2);
            continue;
        }
        if !t[i].ident()
            || i > 0
                && (!matches!(word(t, i - 1), ";" | "{" | "}" | "(" | "]" | ":")
                    && !declared.contains(&(i + 1)))
        {
            i += 1;
            continue;
        }
        let Some((ty, n)) = type_at(t, i) else {
            i += 1;
            continue;
        };
        if !t.get(n).is_some_and(Tok::ident) {
            i += 1;
            continue;
        }
        let (mut a, mut b, owner) = blocks.last().unwrap().clone();
        if let Some(&end) = loop_ends.get(&i) {
            a = i;
            b = end
        }
        let local = blocks.len() > 1 && owner.is_empty();
        let next = word(t, n + 1);
        if next == "("
            && !local
            && (functions.contains(&n)
                || declared.contains(&n)
                || i == 0
                || matches!(word(t, i - 1), ";" | "}" | "]" | "{"))
            && let Some(close) = model.pair(n + 1)
        {
            let body = (close + 1..t.len())
                .find(|&j| matches!(word(t, j), "{" | ";" | "}"))
                .unwrap_or(t.len());
            let end = model.pair(body).unwrap_or(body.min(t.len() - 1));
            let mut params = vec![];
            for (x, y) in model.parts(t, n + 2, close) {
                if let Some((pt, k)) = type_at(t, x)
                    && k <= y
                    && pt != "void"
                {
                    let named = k < y && t[k].ident();
                    let pt = if named {
                        array(&model, t, pt, k + 1)
                    } else {
                        pt
                    };
                    let dir = t[x..k]
                        .iter()
                        .find(|x| matches!(x.t(), "out" | "inout" | "in"))
                        .map(|x| format!("{} ", x.t()))
                        .unwrap_or_default();
                    params.push(Param {
                        ty: pt.clone(),
                        name: if named {
                            word(t, k).into()
                        } else {
                            String::new()
                        },
                        dir,
                        optional: t[x..y].iter().any(|x| x.t() == "="),
                    });
                    if named {
                        model.add(
                            t,
                            Decl {
                                i: k,
                                kind: VAR,
                                ty: pt,
                                scope: (n, end),
                                end: k,
                                local: true,
                                readonly: t[x..k].iter().any(|x| x.t() == "const"),
                                ..Default::default()
                            },
                        )
                    }
                }
            }
            model.add(
                t,
                Decl {
                    i: n,
                    kind: FN,
                    ty,
                    owner,
                    params,
                    scope: (a, b),
                    end,
                    ..Default::default()
                },
            );
            i = close + 1;
            continue;
        }
        if !matches!(next, ";" | "[" | ":" | "=" | "," | ")" | "") && !declared.contains(&n) {
            i += 1;
            continue;
        }
        let kind = if w == "typedef" {
            ALIAS
        } else if !owner.is_empty() && owner != "$buffer" {
            FIELD
        } else {
            VAR
        };
        let mut k = n;
        loop {
            let arr = array(&model, t, ty.clone(), k + 1);
            model.add(
                t,
                Decl {
                    i: k,
                    kind,
                    ty: arr,
                    owner: owner.clone(),
                    scope: if owner == "$buffer" {
                        (0, t.len())
                    } else {
                        (a, b)
                    },
                    end: k,
                    local,
                    readonly: t[i..n].iter().any(|x| x.t() == "const"),
                    ..Default::default()
                },
            );
            let mut j = k + 1;
            while j < t.len() && !matches!(word(t, j), "," | ";" | ")" | "}" | "{") {
                if matches!(word(t, j), "(" | "[")
                    && let Some(z) = model.pair(j)
                {
                    j = z
                }
                j += 1;
            }
            if word(t, j) != "," || !t.get(j + 1).is_some_and(Tok::ident) {
                break;
            }
            k = j + 1
        }
        i = n + 1;
    }
    u.model = model;
    validate(u);
    syn
}

impl Unit {
    pub fn d(&self, id: usize) -> &Decl {
        &self.model.decls[id]
    }

    pub fn name(&self, id: usize) -> &str {
        self.ts[self.d(id).i].t()
    }

    pub fn signature(&self, id: usize) -> String {
        let d = self.d(id);
        let name = self.name(id);
        match d.kind {
            STRUCT => format!("struct {name}"),
            BUFFER => format!("cbuffer {name}"),
            ALIAS => format!("typedef {} {name}", d.ty),
            FN => format!(
                "{} {}({})",
                d.ty,
                name,
                d.params
                    .iter()
                    .map(Param::display)
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            _ => format!("{} {name}", d.ty),
        }
    }

    pub fn visible(&self, id: usize, i: usize) -> bool {
        let d = self.d(id);
        d.kind != FIELD && d.i <= i && d.scope.0 <= i && i <= d.scope.1
    }

    pub fn resolve(&self, ty: &str, i: usize) -> String {
        let mut s = ty;
        for _ in 0..32 {
            if let Some(&id) = self
                .model
                .ids(s)
                .iter()
                .rev()
                .find(|&&id| self.d(id).kind == ALIAS && self.visible(id, i))
            {
                s = &self.d(id).ty
            } else {
                return s.into();
            }
        }
        String::new()
    }
}
