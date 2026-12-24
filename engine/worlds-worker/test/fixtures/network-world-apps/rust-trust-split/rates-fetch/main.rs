// A helper program the service execs: rustls with webpki-roots compiled in.
fn main() {
    let url = std::env::args().nth(1).expect("a URL");
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(10)).build();
    match agent.get(&url).call() {
        Ok(response) => { let status = response.status(); println!("{} {}", status, response.into_string().unwrap_or_default()); }
        Err(error) => { println!("{}", error); std::process::exit(1); }
    }
}
