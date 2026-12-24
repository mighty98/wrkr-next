require_relative 'lib/billing'

# The entry never names the payment gem; lib/billing.rb calls it.
puts Billing.charge(Integer(ARGV.fetch(0, '1')))
