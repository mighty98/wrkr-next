//! Calls the adapter can see but not prove.
use billing::Gateway;

fn processor() -> Box<dyn Gateway> { Box::new(billing::gateway::Offline) }

pub fn run(receipt: &billing::Receipt) {
    let mut log = Vec::new();
    billing::record(&mut log, "start");
    println!("largest {}", billing::largest(&[3, 9, 4]));
    println!("ids {}", billing::ids(std::slice::from_ref(receipt)).count());
    println!("raw {}", unsafe { billing::raw_cents(5) });
    println!("started {:?}", billing::started().elapsed().as_secs());
    println!("cents {}", billing::cents!(5));
    let lookup = billing::status;
    println!("status {:?}", lookup(receipt));
    println!("offline {:?}", [processor()][0].authorize(1));
}
