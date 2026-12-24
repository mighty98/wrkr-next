# A users report: signs up one user and lists every user. Its database is
# ActiveRecord's DATABASE_URL, which a storage world binds to an owned
# postgres migrated by this application's own `bin/rails db:migrate`.
require_relative "config/environment"
require_relative "app/models/user"

User.create!(email: ARGV[0] || "new@example.test", created_at: Time.utc(2024, 1, 2), updated_at: Time.utc(2024, 1, 2))
User.order(:id).each { |user| puts user.email }
