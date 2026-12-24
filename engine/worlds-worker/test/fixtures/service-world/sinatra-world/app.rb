# A Sinatra service; the checkout file it requires owns the payment call, beside the env, clock, randomness, an outside rates API and a cache.
require 'sinatra'
require 'json'
require 'net/http'
require 'securerandom'
require 'socket'
require 'time'
require 'uri'
require_relative 'lib/checkout'

set :bind, '0.0.0.0'
set :port, 8080

# INCR visits on the cache REDIS_URL names, in the cache's own protocol.
def visits
  cache = URI(ENV.fetch('REDIS_URL'))
  connection = TCPSocket.new(cache.host, cache.port || 6379)
  connection.write("*2\r\n$4\r\nINCR\r\n$6\r\nvisits\r\n")
  Integer(connection.gets.strip[1..])
ensure
  connection&.close
end

post '/orders' do
  charge = Checkout.charge(Integer(params['quantity']))
  halt 402, charge['status'] unless charge['status'] == 'succeeded'
  rates = JSON.parse(Net::HTTP.get(URI('https://api.rates.example.com/v1/rates')))
  content_type :json
  { sku: params['sku'], charge: charge['id'], greeting: ENV['GREETING'], at: Time.now.utc.iso8601(6), id: SecureRandom.hex(8), quote: (100 * rates['rate']).round, visits: visits }.to_json
end
