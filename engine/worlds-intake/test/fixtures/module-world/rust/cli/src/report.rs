use billing::Gateway;

/// Prints a gateway's name and a receipt's status.
pub fn print(gateway: &impl Gateway, receipt: &billing::Receipt) {
    println!("gateway {}", gateway.name());
    println!("status {:?}", billing::status(receipt));
    let totals = billing::totals(std::slice::from_ref(receipt));
    println!("totals {}", totals.len());
}
