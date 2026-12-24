/// A card processor.
pub trait Gateway {
    fn authorize(&self, cents: u64) -> Result<bool, String>;
    fn name(&self) -> String { "gateway".to_string() }
}

pub struct Stripe {
    pub key: String,
}

impl Stripe {
    pub fn new(key: &str) -> Self { Stripe { key: key.to_string() } }
    pub fn fee(&self, cents: u64) -> u64 { cents * 3 / 100 }
}

impl Gateway for Stripe {
    fn authorize(&self, cents: u64) -> Result<bool, String> { Ok(cents < 100_000 && !self.key.is_empty()) }
    fn name(&self) -> String { "stripe".to_string() }
}

pub struct Offline;

impl Gateway for Offline {
    fn authorize(&self, _cents: u64) -> Result<bool, String> { Err("offline".to_string()) }
}
