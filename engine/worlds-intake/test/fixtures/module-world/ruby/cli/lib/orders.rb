require_relative 'ledger'

module Orders
  def self.close(quantity)
    entry = Ledger::Book.record('order', quantity * 5)
    "closed #{quantity} as #{entry}"
  end
end
