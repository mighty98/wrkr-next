require_relative "boot"
require "rails"
require "active_record/railtie"

Bundler.require(*Rails.groups)

module Accounts
  class Application < Rails::Application
    config.load_defaults 7.2
    config.eager_load = false
    config.logger = Logger.new(nil)
    config.secret_key_base = "worlds-fixture-not-a-secret"
    config.active_record.dump_schema_after_migration = false
  end
end
