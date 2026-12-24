require 'bundler/setup'
require 'puma'
require 'puma/configuration'
require 'puma/launcher'
require_relative 'lib/api'

# Serves the API from two puma worker processes forked from this one.
configuration = Puma::Configuration.new do |config|
  config.workers 2
  config.bind 'tcp://0.0.0.0:8080'
  config.app Api
end
Puma::Launcher.new(configuration).run
