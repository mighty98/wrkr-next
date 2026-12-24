require 'sinatra/base'
require 'json'
require_relative 'checkout'

class Api < Sinatra::Base
  post '/orders' do
    content_type :json
    charge = Checkout.charge(Integer(params['quantity']))
    JSON.generate({ 'charge' => charge['id'], 'worker' => Process.pid })
  end
end
