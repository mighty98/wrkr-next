# A Sinatra service: env, wall clock, randomness and an outside API in one route.
require 'sinatra'
require 'json'
require 'net/http'
require 'securerandom'
require 'time'

set :bind, '0.0.0.0'
set :port, 8080

get '/quote' do
  rates = JSON.parse(Net::HTTP.get(URI('https://api.rates.example.com/v1/rates')))
  content_type :json
  { greeting: ENV['GREETING'], at: Time.now.utc.iso8601(6), id: SecureRandom.hex(8), quote: (100 * rates['rate']).round }.to_json
end
