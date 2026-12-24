module Ledger
  class Book
    def self.record(kind, cents)
      raise 'the real ledger must not answer the importer'
    end
  end
end
