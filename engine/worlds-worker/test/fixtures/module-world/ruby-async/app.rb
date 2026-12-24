require 'async'
require_relative 'lib/feed'

# Fetches every id concurrently in fibers and returns the results in id order.
def gather(ids)
  Async do |task|
    ids.map { |id| task.async { Feed::Client.fetch(id) } }.map(&:wait)
  end.wait
end
