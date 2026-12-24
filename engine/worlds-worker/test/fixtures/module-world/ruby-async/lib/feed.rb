module Feed
  class Client
    def self.fetch(id)
      raise 'the real feed must not answer the importer'
    end
  end
end
