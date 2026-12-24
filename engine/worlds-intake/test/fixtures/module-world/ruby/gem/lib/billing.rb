require 'stripe'

module Billing
  def self.charge(quantity)
    charge = Stripe::Charge.create(amount: quantity * 500, currency: 'usd', source: 'tok_visa')
    "charged #{charge['id']} for #{quantity}"
  end
end
