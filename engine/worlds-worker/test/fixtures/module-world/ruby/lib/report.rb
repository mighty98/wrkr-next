require_relative 'payments'

def gateway_status
  Payments::Gateway.status
end
