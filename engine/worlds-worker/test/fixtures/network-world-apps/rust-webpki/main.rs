// A Rust service using rustls with the webpki-roots compiled into the binary:
// it reads no trust store at run time.
fn main() {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(10)).build();
    match agent.get("https://api.rates.example.com/v1/rates").call() {
        Ok(response) => { let status = response.status(); println!("RATES {} {}", status, response.into_string().unwrap_or_default()); }
        Err(error) => println!("RATES-ERROR {}", error),
    }
    match agent.get("https://telemetry.vendor.example.io/collect").call() {
        Ok(_) => { println!("ESCAPE-ANSWERED"); std::process::exit(1); }
        Err(_) => println!("ESCAPE-REFUSED"),
    }
}
