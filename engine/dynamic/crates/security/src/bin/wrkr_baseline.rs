//! Score wrkr's original taint engine (crates/proof dataflow.rs +
//! interprocedural.rs, `benchmark_taint_config`) on the OWASP Benchmark, as-is,
//! with the same scorer as wrkr-security. Build with `--features wrkr-compare`.
use std::path::PathBuf;
use wrkr_security::{bench, lang};

fn main() {
    let dir = PathBuf::from(std::env::args().nth(1).expect("usage: wrkr-baseline <BenchmarkJava dir>"));
    let exp = bench::load_expected(&dir.join("expectedresults-1.2.csv")).unwrap();
    let tc = dir.join("src/main/java/org/owasp/benchmark/testcode");
    let cfg = wrkr_proof::dataflow::benchmark_taint_config();
    let mut det = Vec::new();
    let t0 = std::time::Instant::now();
    for e in std::fs::read_dir(&tc).unwrap().flatten() {
        let p = e.path();
        let Ok(src) = std::fs::read_to_string(&p) else { continue };
        let Some(tree) = lang::parse(lang::Lang::Java, &src) else { continue };
        // every method as its own unit, analysed together (interprocedural)
        let mut methods: Vec<(String, String)> = Vec::new();
        let mut stack = vec![tree.root_node()];
        while let Some(n) = stack.pop() {
            if n.kind() == "method_declaration" {
                let name = n.child_by_field_name("name").map(|x| src[x.byte_range()].to_string()).unwrap_or_default();
                methods.push((name, src[n.byte_range()].to_string()));
            }
            let mut c = n.walk();
            for ch in n.named_children(&mut c) {
                stack.push(ch);
            }
        }
        let refs: Vec<(&str, &str)> = methods.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        let flows = wrkr_proof::dataflow::analyze_interproc(&refs, wrkr_parser::Language::Java, &cfg);
        for f in flows {
            for c in f.cwes {
                det.push((p.to_string_lossy().to_string(), c));
            }
        }
    }
    let s = bench::score("wrkr-proof (original)", &exp, &det);
    println!("elapsed {} ms", t0.elapsed().as_millis());
    println!("{}", bench::table(&[s]));
}
