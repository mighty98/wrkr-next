# Orders: every constant use discovery proves, and the uses that keep one open.
require 'json'
require 'redis'
require_relative '../lib/payments'

=begin
Payments::Gateway.drop in a block comment is not a call
=end

module Shop
  class Orders
    def self.audit(order)
      Mailer.deliver(order) # lexical lookup from Shop::Orders
    end
  end
end

def place_order(sku, quantity = 1)
  text = "Payments::Gateway.drop in a string is not a call"
  sql = <<~SQL
    select Payments::Gateway.drop
  SQL
  receipt = Payments::Gateway.charge(quantity * 5)
  client = Redis.new(url: 'redis://cache:6379')
  Metrics.increment(:orders, by: 1)
  Metrics.timing(:orders)
  ::Clock.now
  Cache.fetch(sku) { compute(sku) }
  Flags.enabled?(:new_checkout)
  Settings.timeout = 30
  Logger.info("placed #{Tracer.span(sku)}")
  Registry.public_send(:lookup, sku)
  Mailer.deliver(sku)
  JSON.generate({ 'receipt' => receipt, 'kind' => Kind })
  handlers = [Hooks]
  Hooks.run(handlers)
  { 'receipt' => receipt, 'client' => client }
end
