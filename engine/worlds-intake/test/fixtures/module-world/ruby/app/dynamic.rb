require_relative '../lib/payments'

def run(name)
  Object.const_get(name)
  Payments::Gateway.charge(1)
end
