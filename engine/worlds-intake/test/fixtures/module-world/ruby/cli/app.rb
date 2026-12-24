require_relative 'lib/orders'

# The entry never names the ledger; only lib/orders.rb calls it.
puts Orders.close(Integer(ARGV.fetch(0, '1')))
