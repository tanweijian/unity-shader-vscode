use super::*;
pub type Part = (usize, usize);
#[derive(Default)]
pub struct Layout {
    pub programs: Vec<Program>,
    pub nodes: Vec<Node>,
    pub folds: Vec<Span>,
    pub issues: Vec<(Span, String)>,
}

pub struct Program {
    pub name: String,
    pub parts: Vec<Part>,
}

pub struct Node {
    pub name: String,
    pub sel: Span,
    pub range: Span,
    pub kind: u8,
}

pub fn parse(ts: &[Tok], shader: bool) -> Layout {
    let mut l = Layout::default();
    let mut scopes = vec![];
    let mut shared = vec![];
    let mut pending = None;
    let mut braces = vec![];
    let mut regions = vec![];
    for (i, t) in ts.iter().enumerate() {
        match t.t() {
            "{" => braces.push(t.p),
            "}" => {
                if let Some(p) = braces.pop() {
                    l.folds.push(p.through(t.p))
                }
            }
            "if" | "ifdef" | "ifndef" | "region" if i > 0 && word(ts, i - 1) == "#" => {
                regions.push(t.p)
            }
            "endif" | "endregion" if i > 0 && word(ts, i - 1) == "#" => {
                if let Some(p) = regions.pop() {
                    l.folds.push(p.through(t.p))
                }
            }
            _ => {}
        }
    }
    if !shader {
        l.programs.push(Program {
            name: "HLSL".into(),
            parts: vec![(0, ts.len())],
        });
        return l;
    }
    let mut i = 0;
    while i < ts.len() {
        let t = &ts[i];
        let next = word(ts, i + 1);
        match t.t() {
            "Shader" | "SubShader" | "Pass" | "GrabPass" | "Properties" | "Category"
            | "Stencil" | "Tags" => {
                let name = if next.starts_with('"') {
                    format!("{} {}", t.t(), next)
                } else {
                    t.t().to_string()
                };
                pending = Some((name, t.p));
            }
            "{" => {
                let (name, sel) = pending.take().unwrap_or(("".into(), t.p));
                scopes.push(l.nodes.len());
                l.nodes.push(Node {
                    name,
                    sel,
                    range: sel,
                    kind: if sel == t.p { 19 } else { 2 },
                })
            }
            "}" => {
                if let Some(n) = scopes.pop() {
                    l.nodes[n].range.b = t.p.b;
                    shared.retain(|&(d, _)| d <= scopes.len())
                } else {
                    l.issues.push((t.p, "多余的 }".into()))
                }
            }
            "Name" if next.starts_with('"') => {
                if let Some(&n) = scopes.last() {
                    l.nodes[n].name = format!("Pass {}", next.trim_matches('"'))
                }
            }
            "HLSLINCLUDE" | "CGINCLUDE" | "HLSLPROGRAM" | "CGPROGRAM" => {
                let end = if t.t().starts_with("CG") {
                    "ENDCG"
                } else {
                    "ENDHLSL"
                };
                let j = (i + 1..ts.len())
                    .find(|&k| word(ts, k) == end)
                    .unwrap_or(ts.len());
                if j == ts.len() {
                    l.issues.push((t.p, format!("缺少 {end}")))
                }
                let part = (i + 1, j);
                if t.t().ends_with("INCLUDE") {
                    shared.push((scopes.len(), part))
                } else {
                    let name = scopes
                        .iter()
                        .rev()
                        .map(|&n| &l.nodes[n].name)
                        .find(|s| s.starts_with("Pass"))
                        .cloned()
                        .unwrap_or_default();
                    l.programs.push(Program {
                        name: format!("{} #{}", name, l.programs.len() + 1),
                        parts: shared.iter().map(|&(_, p)| p).chain([part]).collect(),
                    });
                }
                let range = t.p.through(ts[j.min(ts.len() - 1)].p);
                l.folds.push(range);
                l.nodes.push(Node {
                    name: t.t().into(),
                    sel: t.p,
                    range,
                    kind: 3,
                });
                i = j;
            }
            _ if t.ident()
                && next == "("
                && word(ts, i + 2).starts_with('"')
                && scopes.iter().any(|&n| l.nodes[n].name == "Properties") =>
            {
                l.nodes.push(Node {
                    name: t.t().into(),
                    sel: t.p,
                    range: t.p,
                    kind: 7,
                })
            }
            _ => {}
        }
        i += 1
    }
    for n in scopes {
        l.nodes[n].range.b = ts.last().unwrap().p.b;
        l.issues
            .push((l.nodes[n].sel, "未闭合的 ShaderLab 块".into()))
    }
    if l.programs.is_empty() {
        l.programs.push(Program {
            name: "ShaderLab".into(),
            parts: shared.into_iter().map(|(_, p)| p).collect(),
        })
    }
    l
}

#[test]
fn shared_scope() {
    let ts = lex(
        "Shader \"x\" { CGINCLUDE float a; ENDCG SubShader { HLSLINCLUDE float b; ENDHLSL Pass { HLSLPROGRAM ENDHLSL }} SubShader {Pass { CGPROGRAM ENDCG }} }",
        1,
    );
    let l = parse(&ts, true);
    assert_eq!(l.programs[0].parts.len(), 3);
    assert_eq!(l.programs[1].parts.len(), 2);
}
