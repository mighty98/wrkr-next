require_relative '../lib/payments'

module Payments
  class Gateway
    def self.extra = 1
  end
end

def run(amount)
  Payments::Gateway.charge(amount)
end
