use billing::gateway::Gateway;
use billing::{charge, Receipt, Stripe};

mod legacy;
mod report;

fn authorize(gateway: &dyn Gateway, cents: u64) -> String {
    match gateway.authorize(cents) {
        Ok(true) => "approved".to_string(),
        Ok(false) => "declined".to_string(),
        Err(error) => format!("failed: {error}"),
    }
}

fn main() {
    let card = std::env::args().nth(1).unwrap_or_else(|| "tok_visa".to_string());
    let stripe = Stripe::new("sk_test");
    match charge(500, &card) {
        Ok(receipt) => println!("charged {} {} {:?}", receipt.id, receipt.cents, receipt.card),
        Err(error) => println!("charge failed: {error}"),
    }
    println!("authorize {}", authorize(&stripe, 500));
    println!("fee {}", stripe.fee(500));
    let receipt = Receipt { id: "r1".to_string(), cents: 500, card: None };
    match billing::refund(&receipt) {
        Ok(cents) => println!("refunded {cents}"),
        Err(error) => println!("refund failed: {error}"),
    }
    report::print(&stripe, &receipt);
    legacy::run(&receipt);
}
