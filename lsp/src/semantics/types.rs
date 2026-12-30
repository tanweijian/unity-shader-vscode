use super::*;

pub const BUILTINS: &[(&str, &str, &str)] = &[
    ("normalize", "T", "T x"),
    ("saturate", "T", "T x"),
    ("abs", "T", "T x"),
    ("sign", "T", "T x"),
    ("floor", "T", "T x"),
    ("ceil", "T", "T x"),
    ("round", "T", "T x"),
    ("frac", "T", "T x"),
    ("sqrt", "T", "T x"),
    ("rsqrt", "T", "T x"),
    ("sin", "T", "T x"),
    ("cos", "T", "T x"),
    ("tan", "T", "T x"),
    ("exp", "T", "T x"),
    ("log", "T", "T x"),
    ("exp2", "T", "T x"),
    ("log2", "T", "T x"),
    ("ddx", "T", "T x"),
    ("ddy", "T", "T x"),
    ("fwidth", "T", "T x"),
    ("dot", "scalar", "T x, T y"),
    ("length", "scalar", "T x"),
    ("distance", "scalar", "T x, T y"),
    ("cross", "T", "T x, T y"),
    ("reflect", "T", "T incident, T normal"),
    ("mul", "product", "T x, U y"),
    ("lerp", "T", "T x, T y, T s"),
    ("min", "T", "T x, T y"),
    ("max", "T", "T x, T y"),
    ("pow", "T", "T x, T y"),
    ("clamp", "T", "T x, T min, T max"),
    ("step", "T", "T edge, T x"),
    ("smoothstep", "T", "T min, T max, T x"),
    ("any", "bool", "T value"),
    ("all", "bool", "T value"),
    ("tex2D", "float4", "sampler2D s, float2 uv"),
    ("texCUBE", "float4", "samplerCUBE s, float3 dir"),
];

pub fn methods(ty: &str) -> Vec<(String, String, String)> {
    let base = ty.split('<').next().unwrap_or(ty);
    let mut v = vec![];
    let item = element(ty);
    let mut add = |n: &str, r: &str, args: String| v.push((n.into(), r.into(), args));
    if base.contains("Texture") || base.ends_with("Buffer") {
        let cube = base.contains("Cube");
        let array = base.contains("Array");
        let ms = base.contains("MS");
        let dim = if base.contains("1D") {
            1
        } else if base.contains("3D") || cube {
            3
        } else {
            2
        };
        let count = dim + usize::from(array);
        let coord = vector("float", count);
        let rw = base.starts_with("RW");
        if base.starts_with("Texture") && !ms {
            let sample = format!("SamplerState s, {coord} location");
            add("Sample", &item, sample.clone());
            add("SampleLevel", &item, format!("{sample}, float lod"));
            add("SampleBias", &item, format!("{sample}, float bias"));
            add(
                "SampleGrad",
                &item,
                format!("{sample}, {0} dx, {0} dy", vector("float", dim)),
            );
            if dim != 3 || cube {
                add(
                    "SampleCmp",
                    "float",
                    format!("SamplerComparisonState s, {coord} location, float compare"),
                );
                add(
                    "SampleCmpLevelZero",
                    "float",
                    format!("SamplerComparisonState s, {coord} location, float compare"),
                )
            }
            if dim == 2 || cube {
                add(
                    "Gather",
                    &vector(shape(&item).map_or("float", |s| s.0), 4),
                    sample,
                )
            }
        }
        if !cube && !base.starts_with("Append") && !base.starts_with("Consume") {
            add(
                "Load",
                &item,
                if base.ends_with("Buffer") {
                    "int index".into()
                } else if ms {
                    format!("{} location, int sampleIndex", vector("int", count))
                } else {
                    format!("{} location", vector("int", count + usize::from(!rw)))
                },
            )
        }
        if base == "AppendStructuredBuffer" {
            add("Append", "void", format!("{item} value"))
        }
        if base == "ConsumeStructuredBuffer" {
            add("Consume", &item, String::new())
        }
        if base == "RWStructuredBuffer" {
            add("IncrementCounter", "uint", String::new());
            add("DecrementCounter", "uint", String::new())
        }
        let dims = if base.ends_with("StructuredBuffer") {
            "out uint count, out uint stride".into()
        } else if base.ends_with("Buffer") {
            "out uint count".into()
        } else {
            let mut d = vec!["out uint width"];
            if dim >= 2 {
                d.push("out uint height")
            }
            if dim == 3 && !cube {
                d.push("out uint depth")
            }
            if array {
                d.push("out uint elements")
            }
            if ms {
                d.push("out uint samples")
            }
            d.join(", ")
        };
        add("GetDimensions", "void", dims);
    }
    v
}

pub fn shape(s: &str) -> Option<(&str, usize, usize)> {
    for name in [
        "min16float",
        "min10float",
        "min16uint",
        "min16int",
        "uint",
        "float",
        "half",
        "int",
        "double",
        "fixed",
        "bool",
    ] {
        if let Some(tail) = s.strip_prefix(name) {
            return match tail.as_bytes() {
                [] => Some((name, 1, 1)),
                [n @ b'1'..=b'4'] => Some((name, (n - b'0') as usize, 1)),
                [n @ b'1'..=b'4', b'x', m @ b'1'..=b'4'] => {
                    Some((name, (n - b'0') as usize, (m - b'0') as usize))
                }
                _ => None,
            };
        }
    }
    None
}

fn vector(s: &str, n: usize) -> String {
    if n == 1 { s.into() } else { format!("{s}{n}") }
}

pub fn element(ty: &str) -> String {
    if let Some(t) = ty.strip_suffix("[]") {
        return t.into();
    }
    if let Some((_, t)) = ty.split_once('<') {
        return t.trim_end_matches('>').split(',').next().unwrap().into();
    }
    if ty.contains("ByteAddressBuffer") {
        return "uint".into();
    }
    if ty.contains("Texture") || ty.ends_with("Buffer") {
        return "float4".into();
    }
    if let Some((s, _, m)) = shape(ty) {
        return vector(s, m);
    }
    String::new()
}

pub fn swizzle(ty: &str, s: &str) -> Option<String> {
    let (base, n, 1) = shape(ty)? else {
        return None;
    };
    if s.is_empty() || s.len() > 4 {
        return None;
    }
    ["xyzw", "rgba"]
        .iter()
        .any(|set| s.chars().all(|c| set[..n].contains(c)))
        .then(|| vector(base, s.len()))
}

fn convert(from: &str, to: &str) -> Option<u32> {
    if from.is_empty() || to.is_empty() {
        return Some(0);
    }
    if from == to {
        return Some(0);
    }
    let (a, n, m) = shape(from)?;
    let (b, x, y) = shape(to)?;
    let precision = if a == b {
        0
    } else if matches!(
        (a, b),
        ("half", "float") | ("float", "double") | ("int", "float") | ("uint", "float")
    ) {
        1
    } else {
        2
    };
    if (n, m) == (x, y) {
        Some(precision)
    } else if n * m == 1 {
        Some(4 + precision)
    } else if x <= n && y <= m {
        Some(8 + precision)
    } else {
        None
    }
}

fn common(a: &str, b: &str) -> String {
    if a == b {
        return a.into();
    }
    let (Some((a, n, m)), Some((b, x, y))) = (shape(a), shape(b)) else {
        return String::new();
    };
    let (r, c) = if n * m == 1 {
        (x, y)
    } else if x * y == 1 || (n, m) == (x, y) {
        (n, m)
    } else {
        return String::new();
    };
    let s = ["double", "float", "half", "fixed", "uint", "int", "bool"]
        .into_iter()
        .find(|&s| s == a || s == b)
        .unwrap_or(a);
    if c == 1 {
        vector(s, r)
    } else {
        format!("{s}{r}x{c}")
    }
}

fn unique(v: Vec<String>) -> Vec<String> {
    let mut r = vec![];
    for s in v {
        if !s.is_empty() && !r.contains(&s) {
            r.push(s)
        }
    }
    r
}

impl Unit {
    pub fn lookup(&self, name: &str, i: usize, kind: u8) -> Vec<usize> {
        let ids = self.model.ids(name).iter().copied().filter(|&id| {
            self.visible(id, i)
                && match kind {
                    FN => self.d(id).kind == FN,
                    STRUCT => matches!(self.d(id).kind, STRUCT | ALIAS),
                    _ => self.d(id).kind == VAR,
                }
        });
        if kind == FN {
            let mut functions: Vec<usize> = vec![];
            for id in ids {
                let d = self.d(id);
                if let Some(prior) = functions.iter_mut().find(|prev| {
                    let p = self.d(**prev);
                    p.ty == d.ty
                        && p.params.len() == d.params.len()
                        && p.params
                            .iter()
                            .zip(&d.params)
                            .all(|(a, b)| a.ty == b.ty && a.dir == b.dir)
                        && (word(&self.ts, p.end) == ";" || word(&self.ts, d.end) == ";")
                }) {
                    if word(&self.ts, d.end) != ";" {
                        *prior = id
                    }
                } else {
                    functions.push(id)
                }
            }
            functions
        } else {
            ids.max_by_key(|&id| (self.d(id).scope.0, self.d(id).i))
                .into_iter()
                .collect()
        }
    }

    pub fn binding(&self, i: usize) -> Vec<usize> {
        self.bind(i, 0)
    }

    fn bind(&self, i: usize, depth: usize) -> Vec<usize> {
        if depth > 48 || i >= self.ts.len() {
            return vec![];
        }
        let t = &self.ts;
        let name = word(t, i);
        if let Some(&id) = self.model.ids(name).iter().find(|&&id| self.d(id).i == i) {
            return vec![id];
        }
        if i > 0 && word(t, i - 1) == "." {
            let types = self.infer(i - 1, depth + 1);
            return self
                .model
                .ids(name)
                .iter()
                .copied()
                .filter(|&id| self.d(id).i < i && types.contains(&self.d(id).owner))
                .collect();
        }
        if word(t, i + 1) == "(" {
            let ids = self.lookup(name, i, FN);
            if !ids.is_empty() {
                return self.overloads(i, ids, depth + 1);
            }
        } else if !t.get(i + 1).is_some_and(Tok::ident) {
            let vars = self.lookup(name, i, VAR);
            if !vars.is_empty() {
                return vars;
            }
        }
        self.lookup(name, i, STRUCT)
    }

    fn overloads(&self, i: usize, ids: Vec<usize>, depth: usize) -> Vec<usize> {
        let Some(end) = self.model.pair(i + 1) else {
            return ids;
        };
        let args = self.model.parts(&self.ts, i + 2, end);
        let types: Vec<_> = args
            .iter()
            .map(|&(a, b)| self.expression(a, b, depth + 1))
            .collect();
        let unknown = types.iter().any(|x| x.len() != 1);
        let mut scored = vec![];
        'candidates: for id in ids {
            let d = self.d(id);
            if d.params.len() < args.len()
                || d.params.iter().filter(|p| !p.optional).count() > args.len()
            {
                continue;
            }
            let mut score = vec![];
            for ((p, types), &(a, b)) in d.params.iter().zip(&types).zip(&args) {
                let expected = self.resolve(&p.ty, d.i);
                let out = matches!(p.dir.as_str(), "out " | "inout ");
                if out && a < b {
                    let x = &self.ts[a];
                    if b >= a + 3 && word(&self.ts, b - 2) == "." {
                        let sw = word(&self.ts, b - 1);
                        if self
                            .infer(b - 2, depth + 1)
                            .iter()
                            .any(|ty| swizzle(ty, sw).is_some())
                            && sw.chars().collect::<Set<_>>().len() != sw.len()
                        {
                            continue 'candidates;
                        }
                    }
                    if !x.ident()
                        || word(&self.ts, b - 1) == ")"
                        || self
                            .lookup(x.t(), a, VAR)
                            .iter()
                            .any(|&id| self.d(id).readonly)
                    {
                        continue 'candidates;
                    }
                }
                if types.is_empty() {
                    score.push(0);
                    continue;
                }
                let Some(cost) = types
                    .iter()
                    .filter_map(|s| {
                        if out && s != &expected {
                            None
                        } else {
                            convert(s, &expected)
                        }
                    })
                    .min()
                else {
                    continue 'candidates;
                };
                score.push(cost);
            }
            scored.push((score, id))
        }
        scored
            .iter()
            .filter(|(score, _)| {
                unknown
                    || !scored.iter().any(|(other, _)| {
                        other != score && other.iter().zip(score).all(|(a, b)| a <= b)
                    })
            })
            .map(|x| x.1)
            .collect()
    }

    pub fn expression(&self, a: usize, b: usize, depth: usize) -> Vec<String> {
        if depth > 48 || a >= b || b > self.ts.len() {
            return vec![];
        }
        let t = &self.ts;
        let mut j = b;
        let mut split = None;
        let mut rank = 100;
        while j > a {
            j -= 1;
            let op = word(t, j);
            if matches!(op, ")" | "]") {
                if let Some(n) = self.model.pair(j) {
                    j = n
                }
                continue;
            }
            let r = match op {
                ":" => 1,
                "||" | "&&" | "==" | "!=" | ">" | "<" | ">=" | "<=" => 2,
                "+" | "-" => 3,
                "*" | "/" | "%" => 4,
                _ => continue,
            };
            if r < rank && j > a {
                split = Some(j);
                rank = r
            }
        }
        if let Some(i) = split {
            if rank == 2 {
                return vec!["bool".into()];
            }
            let a = if rank == 1 {
                (a..i).rfind(|&n| word(t, n) == "?").map_or(a, |n| n + 1)
            } else {
                a
            };
            let l = self.expression(a, i, depth + 1);
            let r = self.expression(i + 1, b, depth + 1);
            if rank == 1 {
                if l.len() == 1 && r.len() == 1 {
                    let promoted = common(&l[0], &r[0]);
                    if !promoted.is_empty() {
                        return vec![promoted];
                    }
                }
                return unique([l, r].concat());
            }
            if l.len() == 1 && r.len() == 1 {
                return unique(vec![common(&l[0], &r[0])]);
            }
            return vec![];
        }
        if word(t, a) == "("
            && let Some(n) = self.model.pair(a)
            && n + 1 < b
            && n == a + 2
        {
            let name = word(t, a + 1);
            if shape(name).is_some() || !self.lookup(name, a, STRUCT).is_empty() {
                return vec![self.resolve(name, a)];
            }
        }
        self.infer(b, depth + 1)
    }

    pub fn infer(&self, end: usize, depth: usize) -> Vec<String> {
        if end == 0 || depth > 48 || end > self.ts.len() {
            return vec![];
        }
        let t = &self.ts;
        let i = end - 1;
        let s = word(t, i);
        if s == "]"
            && let Some(n) = self.model.pair(i)
        {
            return unique(
                self.infer(n, depth + 1)
                    .iter()
                    .map(|x| self.resolve(&element(x), i))
                    .collect(),
            );
        }
        if s == ")"
            && let Some(n) = self.model.pair(i)
        {
            if n == 0
                || !t[n - 1].ident()
                || matches!(word(t, n - 1), "return" | "if" | "for" | "while")
            {
                return self.expression(n + 1, i, depth + 1);
            }
            let name = word(t, n - 1);
            if n >= 2 && word(t, n - 2) == "." {
                let mut result = vec![];
                for ty in self.infer(n - 2, depth + 1) {
                    for (method, r, _) in methods(&ty) {
                        if name == method {
                            result.push(r)
                        }
                    }
                }
                if !result.is_empty() {
                    return unique(result);
                }
            }
            if shape(name).is_some() {
                return vec![name.into()];
            }
            let ids = self.bind(n - 1, depth + 1);
            if ids.is_empty()
                && let Some((_, r, _)) = BUILTINS.iter().find(|x| x.0 == name)
            {
                let args = self.model.parts(t, n + 1, i);
                let arg = |k: usize| {
                    args.get(k)
                        .and_then(|&(a, b)| self.expression(a, b, depth + 1).into_iter().next())
                        .unwrap_or_default()
                };
                let a = arg(0);
                return unique(vec![match *r {
                    "T" => a,
                    "scalar" => shape(&a).map_or(String::new(), |x| x.0.into()),
                    "product" => {
                        let b = arg(1);
                        match (shape(&a), shape(&b)) {
                            (Some((s, n, m)), Some((_, x, 1))) if m == x => vector(s, n),
                            (Some((s, n, 1)), Some((_, x, y))) if n == x => vector(s, y),
                            _ => common(&a, &b),
                        }
                    }
                    _ => r.to_string(),
                }]);
            }
            return unique(
                ids.iter()
                    .map(|&id| self.resolve(&self.d(id).ty, i))
                    .collect(),
            );
        }
        if s.starts_with(|c: char| c.is_ascii_digit()) || s.starts_with('.') && s.len() > 1 {
            let s = s.to_lowercase();
            return vec![
                if s.ends_with('u') {
                    "uint"
                } else if s.starts_with("0x") {
                    "int"
                } else if s.ends_with('h') {
                    "half"
                } else if s.contains(['.', 'e', 'f']) {
                    "float"
                } else {
                    "int"
                }
                .into(),
            ];
        }
        if matches!(s, "true" | "false") {
            return vec!["bool".into()];
        }
        if !t[i].ident() {
            return vec![];
        }
        if i > 0 && word(t, i - 1) == "." {
            let recv = self.infer(i - 1, depth + 1);
            let mut types = vec![];
            for ty in recv {
                if let Some(sw) = swizzle(&ty, s) {
                    types.push(sw)
                } else {
                    for &id in self.model.ids(s) {
                        if self.d(id).owner == ty && self.d(id).i < i {
                            types.push(self.resolve(&self.d(id).ty, i))
                        }
                    }
                }
            }
            return unique(types);
        }
        unique(
            self.bind(i, depth + 1)
                .into_iter()
                .map(|id| self.resolve(&self.d(id).ty, i))
                .collect(),
        )
    }
}

pub fn validate(u: &mut Unit) {
    for (i, t) in u.ts.iter().enumerate() {
        if t.origin != 0
            || i < 2
            || word(&u.ts, i - 1) != "."
            || !t.ident()
            || t.t().len() > 4
            || !t.t().chars().all(|c| "xyzwrgba".contains(c))
        {
            continue;
        }
        let recv = u.infer(i - 1, 0);
        if recv.len() != 1 || !matches!(shape(&recv[0]), Some((_, _, 1))) {
            continue;
        }
        let write = matches!(
            word(&u.ts, i + 1),
            "=" | "+=" | "-=" | "*=" | "/=" | "++" | "--"
        );
        if swizzle(&recv[0], t.t()).is_none() {
            u.issues
                .push((t.p, format!("{} 没有分量 {}", recv[0], t.t()), 1))
        } else if write && t.t().chars().collect::<Set<_>>().len() != t.t().len() {
            u.issues.push((t.p, "写入分量不能重复".into(), 1))
        }
    }
}
