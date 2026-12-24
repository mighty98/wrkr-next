module Payments
  class Gateway
    def self.charge(amount, currency:)
      raise 'the real gateway must not answer the importer'
    end
  end
end
