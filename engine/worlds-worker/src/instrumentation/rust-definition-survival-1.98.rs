#![feature(rustc_private)]
extern crate rustc_driver;
extern crate rustc_interface;
extern crate rustc_middle;
extern crate rustc_span;
use rustc_span::{SourceFileHashAlgorithm,def_id::CRATE_DEF_ID};
use rustc_driver::{Callbacks,Compilation};
use rustc_interface::interface;
use rustc_middle::ty::TyCtxt;
use std::io::Write;
use rustc_span::SourceFileHash;
fn hash(bytes:impl AsRef<[u8]>)->String{SourceFileHash::new_in_memory(SourceFileHashAlgorithm::Sha256,bytes).to_string()}
fn json(s:&str)->String{let mut o=String::from("\"");for c in s.chars(){match c{'"'=>o.push_str("\\\""),'\\'=>o.push_str("\\\\"),'\n'=>o.push_str("\\n"),'\r'=>o.push_str("\\r"),'\t'=>o.push_str("\\t"),c if c<' '=>o.push_str(&format!("\\u{:04x}",c as u32)),c=>o.push(c)}}o.push('"');o}
struct HashOnly;
impl Callbacks for HashOnly {fn config(&mut self,config:&mut interface::Config){config.opts.unstable_opts.src_hash_algorithm=Some(SourceFileHashAlgorithm::Sha256);}}
struct Probe;
impl Callbacks for Probe{
 fn config(&mut self,config:&mut interface::Config){config.opts.unstable_opts.src_hash_algorithm=Some(SourceFileHashAlgorithm::Sha256);}
 fn after_analysis<'tcx>(&mut self,_:&interface::Compiler,tcx:TyCtxt<'tcx>)->Compilation{
  let mut out=std::fs::OpenOptions::new().write(true).create_new(true).open(std::env::var("PW_RUST_DEFINITION_OUTPUT").expect("owned output required")).unwrap();
  let args:Vec<String>=std::env::args().skip(1).collect();
  let argument_json=format!("[{}]",args.iter().map(|s|json(s)).collect::<Vec<_>>().join(","));
  let mut environment:Vec<(String,String)>=std::env::vars().collect();environment.sort();
  let environment_json=format!("[{}]",environment.iter().map(|(k,v)|format!("[{},{}]",json(k),json(v))).collect::<Vec<_>>().join(","));
  writeln!(out,"{{\"row\":\"context\",\"packageName\":{},\"crateName\":{},\"argumentsHash\":{},\"environmentHash\":{}}}",json(&std::env::var("CARGO_PKG_NAME").expect("Cargo package identity required")),json(&tcx.crate_name(rustc_span::def_id::LOCAL_CRATE).to_string()),json(&hash(argument_json)),json(&hash(environment_json))).unwrap();
  for pair in args.windows(2){if pair[0]=="--extern"{let (name,path)=pair[1].split_once('=').expect("extern artifact path required");let file=std::fs::File::open(path).expect("extern artifact readable");let digest=SourceFileHash::new(SourceFileHashAlgorithm::Sha256,file).expect("extern artifact digest");writeln!(out,"{{\"row\":\"extern\",\"name\":{},\"digest\":{},\"procMacro\":{}}}",json(name),json(&digest.to_string()),path.ends_with(".so")).unwrap();}}
  for file in tcx.sess.source_map().files().iter(){if file.name.is_real(){writeln!(out,"{{\"row\":\"file\",\"path\":{},\"byteLength\":{},\"digest\":{}}}",json(&file.name.prefer_local_unconditionally().to_string()),file.unnormalized_source_len,json(&file.src_hash.to_string())).unwrap();}}
  for id in tcx.hir_crate_items(()).free_items(){
   let def=id.owner_id.def_id;let span=tcx.def_span(def);let sm=tcx.sess.source_map();let file=sm.lookup_source_file(span.lo());
   if !file.name.is_real(){continue}
   if span.hi().0<file.start_pos.0||span.hi().0>file.end_position().0{continue}
   let exp=span.ctxt().outer_expn_data();
   writeln!(out,"{{\"row\":\"definition\",\"id\":{},\"definition\":{},\"kind\":{},\"public\":{},\"file\":{},\"fileHash\":{},\"lo\":{},\"hi\":{},\"fromExpansion\":{},\"expansionKind\":{},\"macroDefinition\":{}}}",json(&format!("{:?}",tcx.def_path_hash(def.to_def_id()))),json(&tcx.def_path_str(def.to_def_id())),json(&format!("{:?}",tcx.def_kind(def))),tcx.visibility(def).is_public(),json(&file.name.prefer_local_unconditionally().to_string()),json(&file.src_hash.to_string()),file.original_relative_byte_pos(span.lo()).0,file.original_relative_byte_pos(span.hi()).0,span.from_expansion(),json(&format!("{:?}",exp.kind)),exp.macro_def_id.map(|d|json(&format!("{:?}",tcx.def_path_hash(d)))).unwrap_or_else(||"null".into())).unwrap();
  }
  for child in tcx.resolutions(()).module_children.get(&CRATE_DEF_ID).expect("resolved root module required") {
   if !child.vis.is_public(){continue}
   let id=child.res.opt_def_id().map(|d|json(&format!("{:?}",tcx.def_path_hash(d)))).unwrap_or_else(||"null".into());
   writeln!(out,"{{\"row\":\"export\",\"name\":{},\"definitionId\":{}}}",json(&child.ident.name.to_string()),id).unwrap();
  }
  for (name,value) in &tcx.sess.config {
   writeln!(out,"{{\"row\":\"cfg\",\"name\":{},\"value\":{}}}",json(&name.to_string()),value.map(|v|json(&v.to_string())).unwrap_or_else(||"null".into())).unwrap();
  }
  Compilation::Continue
 }
}
fn main(){let args:Vec<String>=std::env::args().skip(1).collect();let selected=args.windows(2).any(|a|a[0]=="--crate-name"&&Some(&a[1])==std::env::var("PW_RUST_SELECTED_CRATE").ok().as_ref());if selected{rustc_driver::run_compiler(&args,&mut Probe)}else{rustc_driver::run_compiler(&args,&mut HashOnly)}}
