use super::*;
use pp::{Snapshot, Unit};
use semantics::*;
use std::collections::{BTreeMap, BTreeSet};

const COMPLETION_KEYWORDS: &str = "
    Shader SubShader Properties Pass Name Tags Cull Blend ZWrite ZTest Stencil FallBack
    CustomEditor HLSLPROGRAM HLSLINCLUDE ENDHLSL CGPROGRAM ENDCG struct typedef return
    const static half half2 half3 half4 float float2 float3 float4 float3x3 float4x4
    uint int bool if else for while discard in out inout cbuffer Texture2D SamplerState
    StructuredBuffer pragma include include_with_pragmas define ifdef endif
";

fn valid_identifier(name: &str) -> bool {
    const RESERVED: &str = "
        return struct cbuffer static typedef const void if else while for in out inout
        break continue discard
    ";
    !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c == '_' || c.is_ascii_alphanumeric())
        && shape(name).is_none()
        && !RESERVED.split_whitespace().any(|word| word == name)
}

pub type Answer = Result<V, String>;

fn outline(s: &Snapshot, f: &File) -> V {
    let mut nodes = vec![];
    let mut seen = Set::default();
    for n in &f.lab.nodes {
        if !n.name.is_empty() {
            nodes.push((n.range, n.sel, n.name.clone(), n.kind))
        }
    }
    for u in &s.units {
        for (id, d) in u.model.decls.iter().enumerate() {
            let at = u.ts[d.i].p;
            if at.f != f.id || d.local || !seen.insert(at) {
                continue;
            }
            let end = u.ts[d.end].p;
            let range = if end.f == at.f { at.through(end) } else { at };
            nodes.push((range, at, u.name(id).to_string(), d.kind));
        }
        for (p, n, on, _) in &u.macros {
            if *on && p.f == f.id && seen.insert(*p) {
                nodes.push((*p, *p, n.to_string(), 14))
            }
        }
    }
    nodes.sort_by_key(|x| (x.0.a, std::cmp::Reverse(x.0.b)));
    let mut stack: Vec<(Span, V)> = vec![];
    let mut result = vec![];
    fn pop(stack: &mut Vec<(Span, V)>, result: &mut Vec<V>) {
        let (_, v) = stack.pop().unwrap();
        if let Some((_, parent)) = stack.last_mut() {
            parent["children"].as_array_mut().unwrap().push(v)
        } else {
            result.push(v)
        }
    }
    for (r, p, name, k) in nodes {
        while stack
            .last()
            .is_some_and(|x| x.0.b < r.b || stack.len() > 64)
        {
            pop(&mut stack, &mut result)
        }
        stack.push((
            r,
            json!({
                "name": name,
                "kind": k,
                "range": f.range(r),
                "selectionRange": f.range(p),
                "children": [],
            }),
        ));
    }
    while !stack.is_empty() {
        pop(&mut stack, &mut result)
    }
    V::Array(result)
}

fn folding(f: &File) -> V {
    V::Array(
        f.lab
            .folds
            .iter()
            .filter_map(|p| {
                let a = f.line(p.a);
                let b = f.line(p.b);
                (b > a).then(|| json!({"startLine":a,"endLine":b}))
            })
            .collect(),
    )
}

pub fn inactive(s: &Snapshot, f: &File) -> V {
    let mut marks = vec![0u8; f.lines.len()];
    for p in &s.skipped {
        if p.f == f.id {
            marks[f.line(p.a)..=f.line(p.b.saturating_sub(1))].fill(1);
        }
    }
    for u in &s.units {
        for &(p, on) in &u.marks {
            if p.f != f.id {
                continue;
            }
            let a = f.line(p.a);
            let b = f.line(p.b.saturating_sub(1));
            for x in &mut marks[a..=b] {
                *x |= if on || u.limited.contains(&p) { 2 } else { 1 }
            }
        }
    }
    let mut out = vec![];
    let mut i = 0;
    while i < marks.len() {
        if marks[i] != 1 {
            i += 1;
            continue;
        }
        let a = i;
        while i < marks.len() && marks[i] == 1 {
            i += 1
        }
        out.push(json!([a, i - 1]))
    }
    V::Array(out)
}

fn paths(s: &Snapshot, f: &File, head: &str) -> Option<V> {
    let t = head
        .trim_start()
        .strip_prefix('#')?
        .trim_start()
        .strip_prefix("include")?;
    let (_, name) = t.split_once(['"', '<'])?;
    if name.contains(['"', '>']) {
        return None;
    }
    let prefix = name.rsplit_once('/').map_or("", |x| x.0);
    let mut results = BTreeSet::new();
    let mut dirs = vec![f.path.parent()?.join(prefix), s.root.join(prefix)];
    for u in &s.units {
        for (id, _, _, chain) in &u.visits {
            if *id == f.id {
                for p in chain {
                    if let Some(parent) = u.files[&p.f].path.parent() {
                        dirs.push(parent.join(prefix));
                    }
                }
            }
        }
    }
    if prefix == "Packages" || prefix.starts_with("Packages/") {
        for (name, path) in package_paths(&s.root) {
            if prefix == "Packages" {
                results.insert((format!("{name}/"), 19));
            } else if let Ok(rest) = Path::new(prefix).strip_prefix(format!("Packages/{name}")) {
                dirs.push(path.join(rest))
            }
        }
    }
    dirs.sort();
    dirs.dedup();
    for d in dirs {
        if let Ok(ls) = std::fs::read_dir(d) {
            for x in ls.flatten() {
                if x.path().is_dir() {
                    results.insert((format!("{}/", x.file_name().to_string_lossy()), 19));
                } else if matches!(
                    ext(&x.path()).as_str(),
                    "hlsl" | "cginc" | "cg" | "hlsli" | "hlslinc" | "inc" | "compute" | "shader"
                ) {
                    results.insert((x.file_name().to_string_lossy().into_owned(), 17));
                }
            }
        }
    }
    Some(V::Array(
        results
            .iter()
            .map(|(label, kind)| json!({"label":label,"kind":kind}))
            .collect(),
    ))
}

struct Cursor<'a> {
    s: &'a Snapshot,
    f: &'a File,
    pos: u32,
    params: &'a V,
}

impl Cursor<'_> {
    fn accepts(&self, u: &Unit, i: usize) -> bool {
        let Some(site) = self.params["site"].as_object() else {
            return true;
        };
        u.visits.iter().any(|(id, a, b, chain)| {
            *id == self.f.id
                && *a <= i
                && i < *b
                && chain.iter().any(|p| {
                    site["offset"] == p.a
                        && site["uri"]
                            .as_str()
                            .is_some_and(|v| uri_key(v) == u.files[&p.f].key)
                })
        })
    }

    fn raw(&self) -> Option<&Tok> {
        self.f
            .ts
            .get(self.f.at(self.pos))
            .filter(|x| x.p.contains(self.pos))
    }

    fn positions(&self, u: &Unit, p: Span) -> Vec<usize> {
        u.ts.iter()
            .enumerate()
            .filter(|(i, x)| x.p == p && self.accepts(u, *i))
            .map(|x| x.0)
            .collect()
    }

    fn before(&self) -> Option<&Tok> {
        let ts = &self.f.ts;
        ts[..ts.partition_point(|x| x.p.b <= self.pos)]
            .iter()
            .rev()
            .find(|x| x.t() != "\n")
    }

    fn completion(&self) -> V {
        let head = &self.f.text[self.f.lines[self.f.line(self.pos)] as usize..self.pos as usize];
        if let Some(v) = paths(self.s, self.f, head) {
            return v;
        }
        let prefix = head
            .trim_end_matches(|c: char| c.is_alphanumeric() || c == '_')
            .trim_end();
        let member = prefix.ends_with('.');
        let dot = self.f.lines[self.f.line(self.pos)] + prefix.len().saturating_sub(1) as u32;
        let mut items: BTreeMap<String, (u8, BTreeSet<String>, Set<usize>)> = BTreeMap::new();
        let mut count = 0;
        let mut add = |name: &str, kind: u8, detail: String, group: usize| {
            let e = items
                .entry(name.into())
                .or_insert_with(|| (kind, BTreeSet::new(), Set::default()));
            if !detail.is_empty() {
                e.1.insert(detail);
            }
            e.2.insert(group);
        };
        for u in &self.s.units {
            if !u.files.contains_key(&self.f.id) {
                continue;
            }
            if member {
                let p = Span {
                    f: self.f.id,
                    a: dot,
                    b: dot + 1,
                };
                for i in self.positions(u, p) {
                    for ty in u.infer(i, 0) {
                        count += 1;
                        for (id, d) in u.model.decls.iter().enumerate() {
                            if d.owner == ty && d.i < i {
                                add(
                                    u.name(id),
                                    if d.kind == FN { 2 } else { 5 },
                                    format!("{} · {ty} · {}", u.signature(id), u.label),
                                    count,
                                )
                            }
                        }
                        for (n, r, args) in methods(&ty) {
                            add(&n, 2, format!("{r} {n}({args}) · {ty}"), count)
                        }
                        if let Some((base, n, 1)) = shape(&ty) {
                            for set in ["xyzw", "rgba"] {
                                let mut v = vec![String::new()];
                                for len in 1..=4 {
                                    let mut more = vec![];
                                    for start in v {
                                        for c in set[..n].chars() {
                                            let name = format!("{start}{c}");
                                            add(
                                                &name,
                                                5,
                                                if len == 1 {
                                                    base.into()
                                                } else {
                                                    format!("{base}{len}")
                                                },
                                                count,
                                            );
                                            more.push(name)
                                        }
                                    }
                                    v = more
                                }
                            }
                        }
                    }
                }
            } else {
                let mut nearest = (u32::MAX, 0);
                for (i, x) in u.ts.iter().enumerate() {
                    if x.p.f == self.f.id
                        && x.p.a <= self.pos
                        && self.pos - x.p.a <= nearest.0
                        && self.accepts(u, i)
                    {
                        nearest = (self.pos - x.p.a, i + 1)
                    }
                }
                let i = nearest.1;
                for (id, d) in u.model.decls.iter().enumerate() {
                    if !u.visible(id, i) || d.kind == VAR && u.lookup(u.name(id), i, VAR) != [id] {
                        continue;
                    }
                    add(
                        u.name(id),
                        match d.kind {
                            FN => 3,
                            STRUCT => 22,
                            _ => 6,
                        },
                        u.signature(id),
                        0,
                    );
                }
                for def in &u.builtins {
                    let name = def.split('=').next().unwrap();
                    add(name, 21, format!("{def} · {}", u.label), 0);
                }
                let mut seen = Set::default();
                for (p, n, on, at) in u.macros.iter().rev() {
                    if *at <= i && (p.f != self.f.id || p.a < self.pos) && seen.insert(n) && *on {
                        add(n, 21, "宏".into(), 0)
                    }
                }
            }
        }
        if !member {
            for word in COMPLETION_KEYWORDS.split_whitespace() {
                add(word, 14, String::new(), 0);
            }
            for &(n, r, args) in BUILTINS {
                add(n, 3, format!("{r} {n}({args})"), 0)
            }
        }
        let mut result: Vec<V> = items
            .into_iter()
            .map(|(label, (kind, detail, groups))| {
                let rank = usize::from(groups.len() < count);
                json!({
                    "label": label,
                    "kind": kind,
                    "detail": detail.into_iter().collect::<Vec<_>>().join("\n"),
                    "sortText": format!("{rank}{label}"),
                })
            })
            .collect();
        result.sort_by(|a, b| a["sortText"].as_str().cmp(&b["sortText"].as_str()));
        V::Array(result)
    }

    fn signature(&self) -> V {
        let mut result = vec![];
        let mut seen = Set::default();
        let mut active = 0;
        let Some(prev) = self.before() else {
            return V::Null;
        };
        for u in &self.s.units {
            for i in self.positions(u, prev.p) {
                let mut n = i + 1;
                let mut commas = 0;
                while n > 0 {
                    n -= 1;
                    match word(&u.ts, n) {
                        ")" | "]" => {
                            if let Some(x) = u.model.pair(n) {
                                n = x
                            }
                        }
                        ";" | "{" | "}" => break,
                        "," => commas += 1,
                        "(" if n > 0 => {
                            let name = word(&u.ts, n - 1);
                            active = commas;
                            let mut push = |label: String, args: Vec<String>| {
                                if seen.insert(label.clone()) {
                                    let parameters: Vec<_> = args
                                        .into_iter()
                                        .map(|label| json!({"label": label}))
                                        .collect();
                                    result.push(json!({"label": label, "parameters": parameters}));
                                }
                            };
                            for id in u.lookup(name, n - 1, FN) {
                                push(
                                    u.signature(id),
                                    u.d(id).params.iter().map(Param::display).collect(),
                                )
                            }
                            let mut add_signature = |method: &str, result: &str, args: &str| {
                                if method == name {
                                    push(
                                        format!("{result} {name}({args})"),
                                        args.split(", ")
                                            .filter(|arg| !arg.is_empty())
                                            .map(str::to_owned)
                                            .collect(),
                                    );
                                }
                            };
                            if n > 1 && word(&u.ts, n - 2) == "." {
                                for ty in u.infer(n - 2, 0) {
                                    for (method, result, args) in methods(&ty) {
                                        add_signature(&method, &result, &args);
                                    }
                                }
                            } else {
                                for &(method, result, args) in BUILTINS {
                                    add_signature(method, result, args);
                                }
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }
        if result.is_empty() {
            V::Null
        } else {
            json!({"activeParameter":active,"activeSignature":0,"signatures":result})
        }
    }

    fn navigation(&self, method: &str) -> Answer {
        let Some(raw) = self.raw() else {
            return Ok(V::Null);
        };
        let p = raw.p;
        let mut targets = Set::default();
        let mut docs = BTreeMap::<String, BTreeSet<String>>::new();
        let mut unsafe_edit = false;
        let mut files = Map::default();
        files.insert(self.f.id, self.f);
        let mut links = vec![];
        let mut local = true;
        let mut ambiguous = false;
        for u in &self.s.units {
            if !u.files.contains_key(&p.f) {
                continue;
            }
            files.extend(u.files.iter().map(|(&k, v)| (k, v.as_ref())));
            let mut note = |line: String| {
                docs.entry(line).or_default().insert(u.label.clone());
            };
            for &(site, id) in &u.includes {
                if site.f == p.f && site.contains(self.pos) {
                    let f = &u.files[&id];
                    note(f.display_path().display().to_string());
                    links.push(f.loc(Span {
                        f: id,
                        ..Default::default()
                    }));
                }
            }
            for tr in &u.traces {
                if tr.call == p
                    && !u
                        .traces
                        .get(tr.parent.wrapping_sub(1) as usize)
                        .is_some_and(|parent| parent.call == p)
                {
                    if tr.def.f != 0 {
                        targets.insert(tr.def);
                    }
                    note(format!("{} → {}", raw.t(), tr.text));
                    unsafe_edit = true;
                }
            }
            for (pos, n, on, _) in &u.macros {
                if *pos == p && *on {
                    targets.insert(p);
                    note(format!("#define {n}"));
                    unsafe_edit = true
                }
            }
            let mut uses = vec![];
            for (pos, n) in &u.entries {
                if *pos == p {
                    uses.push(u.lookup(n, u.ts.len(), FN));
                    unsafe_edit = true
                }
            }
            for i in self.positions(u, p) {
                let t = &u.ts[i];
                if t.t() != raw.t() {
                    continue;
                }
                let ids = u.binding(i);
                if ids.is_empty() {
                    if i > 0 && word(&u.ts, i - 1) == "." {
                        for ty in u.infer(i - 1, 0) {
                            for (n, r, args) in methods(&ty) {
                                if n == t.t() {
                                    note(format!("{r} {n}({args})"))
                                }
                            }
                        }
                    }
                    for s in u.infer(i + 1, 0) {
                        note(format!("{s} {}", t.t()))
                    }
                    for &(n, r, args) in BUILTINS {
                        if n == t.t() {
                            note(format!("{r} {n}({args})"))
                        }
                    }
                    unsafe_edit = true
                }
                uses.push(ids);
            }
            for ids in uses {
                ambiguous |= ids.len() > 1;
                for id in ids {
                    let d = u.d(id);
                    local &= d.local;
                    let token = &u.ts[d.i];
                    let at = token.p;
                    targets.insert(at);
                    note(u.signature(id));
                    if d.i > 0
                        && let Some(tr) =
                            u.traces.get(u.ts[d.i - 1].origin.wrapping_sub(1) as usize)
                        && tr.def.f != 0
                        && tr.call.f != 0
                    {
                        note(format!(
                            "{} → {}",
                            &u.files[&tr.call.f].text[tr.call.a as usize..tr.call.b as usize],
                            tr.text
                        ))
                    }
                    let mut origin = token.origin;
                    while let Some(tr) = u.traces.get(origin.wrapping_sub(1) as usize) {
                        unsafe_edit = true;
                        if tr.pasted || token.p == tr.call {
                            targets.insert(tr.call);
                            if tr.def.f != 0 {
                                targets.insert(tr.def);
                            }
                        }
                        note(format!(
                            "展开自 {} · {}",
                            tr.text,
                            if tr.def.f != 0 {
                                u.files[&tr.def.f].display_path().display().to_string()
                            } else {
                                "会话宏".into()
                            }
                        ));
                        origin = tr.parent;
                    }
                }
            }
        }
        if self.f.lab.nodes.iter().any(|n| n.kind == 7 && n.sel == p) {
            targets.insert(p);
            docs.entry(format!("Property {}", raw.t())).or_default();
            unsafe_edit = true
        }
        let mut positions: Vec<_> = targets
            .iter()
            .copied()
            .filter(|x| files.contains_key(&x.f))
            .collect();
        positions.sort_by_key(|x| (x.f, x.a));
        if method == "definition" {
            links.extend(positions.iter().map(|x| files[&x.f].loc(*x)));
            links.sort_by_cached_key(V::to_string);
            links.dedup();
            return Ok(V::Array(links));
        }
        if method == "hover" {
            if docs.is_empty() {
                return Ok(V::Null);
            }
            let mut text = String::new();
            if ambiguous {
                text.push_str("重载存在歧义，实参信息不足或转换优先级相同。\n\n")
            }
            text.push_str(&format!(
                "入口 \x60{}\x60\n\n",
                self.s
                    .file
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
            ));
            for (line, labels) in docs {
                text.push_str(&format!(
                    "~~~hlsl\n{line}\n~~~\n{}\n\n",
                    labels.into_iter().collect::<Vec<_>>().join(" · ")
                ))
            }
            return Ok(
                json!({"contents":{"kind":"markdown","value":text},"range":self.f.range(p)}),
            );
        }
        if ambiguous && matches!(method, "references" | "documentHighlight") {
            return Ok(json!([]));
        }
        let rename = matches!(method, "rename" | "prepareRename");
        let new = self.params["newName"].as_str().unwrap_or("");
        if rename
            && (unsafe_edit
                || targets.len() != 1
                || !local && !entry(&self.f.path)
                || p.f != self.s.file.id
                || positions.first().is_none_or(|x| x.f != p.f))
        {
            return Err(
                "无法证明该符号在所有入口、阶段和宏展开中可安全修改。可先使用查找引用。".into(),
            );
        }
        let mut refs = Set::default();
        let mut other = Set::default();
        for u in &self.s.units {
            if rename {
                if u.uncertain
                    && u.marks.iter().any(|(x, on)| {
                        !on && x.f == p.f
                            && self.f.text[x.a as usize..x.b as usize].contains(raw.t())
                    })
                {
                    return Err("未确认的平台分支可能包含引用".into());
                }
                if !new.is_empty()
                    && (u.ts.iter().any(|x| x.t() == new)
                        || u.macros.iter().any(|(_, n, _, _)| n.as_ref() == new)
                        || self.f.ts.iter().any(|x| x.t() == new))
                {
                    return Err("新名称可能与已有声明或引用冲突".into());
                }
            }
            for tr in &u.traces {
                if targets.contains(&tr.def) {
                    refs.insert(tr.call);
                }
            }
            for (site, n) in &u.entries {
                if n.as_ref() == raw.t()
                    && u.lookup(n, u.ts.len(), FN)
                        .iter()
                        .any(|&id| targets.contains(&u.ts[u.d(id).i].p))
                {
                    refs.insert(*site);
                    if rename {
                        return Err("阶段入口仅支持只读导航".into());
                    }
                }
            }
            for (i, x) in u.ts.iter().enumerate() {
                if x.t() != raw.t() {
                    continue;
                }
                let ids = u.binding(i);
                let hit = ids
                    .iter()
                    .filter(|&&id| targets.contains(&u.ts[u.d(id).i].p))
                    .count();
                if rename && (hit > 0 && ids.len() != 1 || ids.is_empty() && x.p.f == p.f) {
                    return Err("存在未确定绑定，无法安全改名".into());
                }
                if hit == 1 && ids.len() == 1 {
                    if rename && (x.origin != 0 || x.p.f != p.f) {
                        return Err("引用来自宏或其他文件，拒绝部分修改".into());
                    }
                    refs.insert(x.p);
                } else {
                    other.insert(x.p);
                }
            }
        }
        if self.params["context"]["includeDeclaration"] == true || method != "references" {
            refs.extend(positions.iter().copied())
        } else {
            refs.retain(|x| !targets.contains(x))
        }
        let mut refs: Vec<_> = refs
            .into_iter()
            .filter(|x| files.contains_key(&x.f))
            .collect();
        refs.sort_by_key(|x| (x.f, x.a));
        if rename {
            if refs.iter().any(|x| other.contains(x))
                || self
                    .f
                    .ts
                    .iter()
                    .any(|x| x.t() == raw.t() && !refs.contains(&x.p) && !other.contains(&x.p))
            {
                return Err("存在未验证或绑定不一致的引用".into());
            }
            if method == "prepareRename" {
                return Ok(json!({"range":self.f.range(p),"placeholder":raw.t()}));
            }
            if !valid_identifier(new) {
                return Err("不是有效的 HLSL 标识符".into());
            }
            let edits: Vec<_> = refs
                .iter()
                .map(|x| json!({"range":self.f.range(*x),"newText":new}))
                .collect();
            return Ok(json!({
                "documentChanges": [{
                    "textDocument": {"uri": uri(&self.f.path), "version": self.f.version},
                    "edits": edits,
                }],
            }));
        }
        if method == "documentHighlight" {
            return Ok(V::Array(
                refs.iter()
                    .filter(|x| x.f == p.f)
                    .map(|x| json!({"range":self.f.range(*x),"kind":1}))
                    .collect(),
            ));
        }
        Ok(V::Array(refs.iter().map(|x| files[&x.f].loc(*x)).collect()))
    }
}

pub fn request(s: &Snapshot, f: &File, method: &str, p: &V) -> Answer {
    let c = Cursor {
        s,
        f,
        pos: offset(&f.text, &f.lines, &p["position"]).unwrap_or(0),
        params: p,
    };
    match method {
        "documentSymbol" => Ok(outline(s, f)),
        "foldingRange" => Ok(folding(f)),
        "inactive" => Ok(inactive(s, f)),
        "completion" => Ok(c.completion()),
        "signatureHelp" => Ok(c.signature()),
        _ => c.navigation(method),
    }
}
