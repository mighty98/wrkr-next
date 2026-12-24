require_relative 'lib/payments'
require_relative 'lib/report'

def charge_order(amount)
  charge = Payments::Gateway.charge(amount * 5, currency: 'usd')
  return { 'error' => charge['status'] } unless charge['status'] == 'succeeded'

  { 'charge' => charge['id'], 'gateway' => gateway_status }
end
