require 'bundler/setup'
require 'sinatra'
require 'json'
require_relative 'lib/checkout'

set :bind, '0.0.0.0'
set :port, 4567
set :server, 'webrick'

post '/orders' do
  content_type :json
  charge = Checkout.charge(Integer(params['quantity']))
  halt 402, charge['status'] unless charge['status'] == 'succeeded'
  JSON.generate({ 'charge' => charge['id'], 'app' => Sinatra::Application.name })
end
