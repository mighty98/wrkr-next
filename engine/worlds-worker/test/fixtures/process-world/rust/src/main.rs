use std::env;
use std::fs;
use std::io::{self, Read};
use std::time::{SystemTime, UNIX_EPOCH};

fn main() {
    // env::var("IGNORED") in a comment is not a boundary.
    let args: Vec<String> = env::args().skip(1).collect();
    let name = env::var("PW_NAME").unwrap_or_else(|_| "-".to_string());
    let mut stdin_text = String::new();
    let _ = io::stdin().read_to_string(&mut stdin_text);
    let content = fs::read_to_string("input.txt").unwrap_or_else(|_| "-".to_string());
    let _ = fs::write("result.txt", format!("{}:{}", name, content.trim()));
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    let mut noise = [0u8; 8];
    let mut device = fs::File::open("/dev/urandom").unwrap();
    device.read_exact(&mut noise).unwrap();
    let hex: String = noise.iter().map(|byte| format!("{:02x}", byte)).collect();
    println!("args={}", args.join(","));
    println!("name={}", name);
    println!("stdin={}", stdin_text.trim());
    println!("file={}", content.trim());
    println!("now={}", now);
    println!("random={}", hex);
    eprintln!("probe done");
    if args.first().map(|value| value == "fail").unwrap_or(false) {
        std::process::exit(3);
    }
}
