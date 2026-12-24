require_relative 'payments'

module Checkout
  def self.charge(quantity)
    Payments::Gateway.charge(quantity * 5, currency: 'usd')
  end
end
