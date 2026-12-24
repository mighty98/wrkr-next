require 'sinatra'
require 'json'
require_relative 'lib/payments'

def charge_order(amount)
  charge = Payments::Gateway.charge(amount * 5, currency: 'usd')
  halt 402, charge['status'] unless charge['status'] == 'succeeded'

  { 'charge' => charge['id'], 'app' => Sinatra::Application.name }
end

post '/orders' do
  content_type :json
  JSON.generate(charge_order(Integer(params['amount'])))
end
