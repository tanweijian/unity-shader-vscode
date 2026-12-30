use super::*;

pub fn integer(ts: &[Tok]) -> i64 {
    fn parse(t: &[Tok], i: &mut usize, min: u8, depth: u32) -> i64 {
        if depth > 128 || *i >= t.len() {
            return 0;
        }
        let op = word(t, *i);
        *i += 1;
        let mut a = match op {
            "(" => {
                let n = parse(t, i, 0, depth + 1);
                if word(t, *i) == ")" {
                    *i += 1
                }
                n
            }
            "!" | "~" | "-" | "+" => {
                let n = parse(t, i, 12, depth + 1);
                match op {
                    "!" => (n == 0) as i64,
                    "~" => !n,
                    "-" => n.wrapping_neg(),
                    _ => n,
                }
            }
            _ => {
                let s = op.trim_end_matches(['u', 'U', 'l', 'L']);
                let (s, base) = if s.starts_with("0x") || s.starts_with("0X") {
                    (&s[2..], 16)
                } else if let Some(bin) = s.strip_prefix("0b") {
                    (bin, 2)
                } else if s.starts_with('0') {
                    (s, 8)
                } else {
                    (s, 10)
                };
                i64::from_str_radix(s, base).unwrap_or(0)
            }
        };
        loop {
            let op = word(t, *i);
            let prec = match op {
                "?" => 1,
                "||" => 2,
                "&&" => 3,
                "|" => 4,
                "^" => 5,
                "&" => 6,
                "==" | "!=" => 7,
                ">" | "<" | ">=" | "<=" => 8,
                "<<" | ">>" => 9,
                "+" | "-" => 10,
                "*" | "/" | "%" => 11,
                _ => break,
            };
            if prec < min {
                break;
            }
            *i += 1;
            if op == "?" {
                let y = parse(t, i, 0, depth + 1);
                if word(t, *i) == ":" {
                    *i += 1
                }
                let n = parse(t, i, 1, depth + 1);
                return if a != 0 { y } else { n };
            }
            let b = parse(t, i, prec + 1, depth + 1);
            a = match op {
                "||" => (a != 0 || b != 0) as i64,
                "&&" => (a != 0 && b != 0) as i64,
                "|" => a | b,
                "^" => a ^ b,
                "&" => a & b,
                "==" => (a == b) as i64,
                "!=" => (a != b) as i64,
                ">" => (a > b) as i64,
                "<" => (a < b) as i64,
                ">=" => (a >= b) as i64,
                "<=" => (a <= b) as i64,
                "<<" => a.wrapping_shl(b as u32),
                ">>" => a.wrapping_shr(b as u32),
                "+" => a.wrapping_add(b),
                "-" => a.wrapping_sub(b),
                "*" => a.wrapping_mul(b),
                "/" => a.checked_div(b).unwrap_or(0),
                _ => a.checked_rem(b).unwrap_or(0),
            }
        }
        a
    }
    parse(ts, &mut 0, 0, 0)
}

#[test]
fn precedence() {
    for s in [
        "1 + 2 * 3 == 7 && !MISSING",
        "(0xFu << 2) == 60",
        "0 ? 4 : (~0 & 1)",
        "010 == 8",
    ] {
        assert_eq!(integer(&lex(s, 1)), 1)
    }
}
