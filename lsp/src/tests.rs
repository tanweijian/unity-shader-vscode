use super::*;
use pp::*;
fn analyze_text(src: &str) -> Snapshot {
    let file = File::new("sample.hlsl".into(), src.into(), Some(1));
    analyze(&Input::default(), file).unwrap()
}

fn last(u: &Unit, s: &str) -> usize {
    u.ts.iter().rposition(|t| t.t() == s).unwrap()
}

#[test]
fn overload_member() {
    let snap = analyze_text(
        "struct A {float3 direction;}; struct B {half2 normal;}; A light(int x); B light(float x); void f(){light(1).direction; light(0.5).normal; light(unknown). }",
    );
    let u = &snap.units[0];
    assert_eq!(u.infer(last(u, "direction") + 1, 0), ["float3"]);
    assert_eq!(u.infer(last(u, "normal") + 1, 0), ["half2"]);
    assert_eq!(u.infer(last(u, "."), 0), ["A", "B"]);
    assert_eq!(u.binding(last(u, "direction")).len(), 1)
}

#[test]
fn scope() {
    let s =
        analyze_text("float n; float f(float n){ {half n; n=1;} return n; } float g(){return n;}");
    let u = &s.units[0];
    let seen: Vec<_> =
        u.ts.iter()
            .enumerate()
            .filter(|(_, t)| t.t() == "n")
            .map(|(i, _)| u.binding(i))
            .collect();
    assert_eq!(seen[0], seen[5]);
    assert_eq!(seen[1], seen[4]);
    assert_eq!(seen[2], seen[3]);
    assert_ne!(seen[0], seen[1]);
}

#[test]
fn buffers() {
    let s = analyze_text(
        "struct A{half4 c;}; typedef A Data; StructuredBuffer<Data> v; cbuffer B {uint index;}; Texture2D<float4> tex; float4 f(){A data[2]; data[index].c; tex.Sample(s,uv).xyz; v[index].c.rgb;}",
    );
    let u = &s.units[0];
    assert_eq!(u.infer(last(u, "xyz") + 1, 0), ["float3"]);
    assert_eq!(u.infer(last(u, "rgb") + 1, 0), ["half3"]);
    assert_eq!(u.infer(last(u, "index") + 1, 0), ["uint"]);
}

#[test]
fn expansion() {
    let s = analyze_text(
        "#define TEX(name) Texture2D name\n#define WRAP(n) TEX(n)\n#define CAT(a,b) a##b\n#define STR(a) #a\nWRAP(_Color); float CAT(va,l); STR(hello);\nfloat f(){return val;}",
    );
    let u = &s.units[0];
    let x = &u.ts[last(u, "_Color")];
    assert_eq!(&s.file.text[x.p.a as usize..x.p.b as usize], "_Color");
    assert_eq!(u.infer(last(u, "val") + 1, 0), ["float"]);
    assert!(u.traces.iter().any(|t| t.pasted));
    assert!(u.traces.iter().any(|t| t.text == "\"hello\""));
}

#[test]
fn validation() {
    let s = analyze_text("half2 v; void f(){v.rr=1; v.z; v.xr; v.rg; }");
    assert_eq!(s.units[0].issues.len(), 3)
}

#[test]
fn directions_and_ties() {
    let s = analyze_text(
        "struct A{};struct B{}; A pick(out int x); B pick(float x); A mix(float x, int y); B mix(int x, float y); void f(){pick(1); mix(1,1);}",
    );
    let u = &s.units[0];
    assert_eq!(
        u.binding(last(u, "pick"))
            .iter()
            .map(|&id| u.d(id).ty.as_str())
            .collect::<Vec<_>>(),
        ["B"]
    );
    assert_eq!(u.binding(last(u, "mix")).len(), 2);
}

#[test]
fn loops_and_alias_cycles() {
    let s = analyze_text(
        "typedef B A; typedef A B; float i; void f(){for(int i=0;i<2;i++){ i++; } i=0; }",
    );
    let u = &s.units[0];
    assert_eq!(u.resolve("A", u.ts.len()), "");
    assert_eq!(u.infer(last(u, "i") + 1, 0), ["float"]);
}

#[test]
fn arithmetic_matrix_and_casts() {
    let s = analyze_text(
        "void f(){float3x4 m; (m[0]+1).xyz; ((half2)float2(1,2)).rg; (true?float3(1,2,3):0).z; }",
    );
    let u = &s.units[0];
    for (name, ty) in [("xyz", "float3"), ("rg", "half2"), ("z", "float")] {
        assert_eq!(u.infer(last(u, name) + 1, 0), [ty], "{name}")
    }
}

#[test]
fn recursive_macros_and_guards() {
    let s = analyze_text(
        "#define X Y\n#define Y X\n#define DUP(a) (a+a)\n#define V 2\n#if defined(V) && DUP(V)==4\nfloat ok;\n#endif\n#undef V\n#ifdef V\nfloat hidden;\n#endif\nX",
    );
    let u = &s.units[0];
    assert_eq!(join(&u.ts), "float ok ; X");
}

#[test]
fn partial_recovery() {
    for src in [
        "float f( {",
        "struct S { float x; }; void f(){S v;v.",
        "#if defined(\nfloat x;\n",
        "cbuffer C:register(b0){ float a[; }\n",
        "#define M(x) M(x)\nM(foo)",
        "float x; return ((x, (",
        "/* 着色器😀 */",
    ] {
        let s = analyze_text(src);
        let u = &s.units[0];
        for i in 0..u.ts.len() {
            u.binding(i);
            u.infer(i + 1, 0);
        }
    }
}
