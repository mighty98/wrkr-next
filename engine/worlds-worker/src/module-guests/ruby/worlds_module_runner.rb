# frozen_string_literal: true

# Enters one top-level method of a Ruby module world and records what it returned.
#
#   ruby worlds_module_runner.rb ROOT ENTRY_PATH SYMBOL
#
# The guest is already installed through RUBYOPT. With a Gemfile the bundle is
# set up first; the entry file is required by its path, the method is called
# with the plan's arguments (control markers become references), and the
# result is written with the guest audit.

root, entry_path, symbol = ARGV
guest = Worlds::ModuleGuest
controls = guest.controls
result = nil
begin
  Dir.chdir(root)
  gemfile = File.join(root, 'Gemfile')
  if File.exist?(gemfile)
    ENV['BUNDLE_GEMFILE'] ||= gemfile
    require 'bundler/setup'
  end
  $LOAD_PATH.unshift(File.join(root, 'lib')) if File.directory?(File.join(root, 'lib'))
  require File.expand_path(entry_path, root)
  guest.try_install
  controls.enter('execute')
  arguments = controls.hydrate(guest::STATE[:world]['arguments'])
  value = TOPLEVEL_BINDING.receiver.__send__(symbol.to_sym, *arguments)
  text = Worlds::Controls.js_json(value)
  result = if text.equal?(Worlds::Controls::UNDEFINED)
             { 'completed' => true, 'value' => nil, 'error' => nil }
           else
             begin
               Worlds::Controls.canonical_json(value)
               { 'completed' => true, 'value' => Worlds::TinyJson.parse(text), 'error' => nil }
             rescue ArgumentError, TypeError
               { 'completed' => false, 'value' => nil, 'error' => "The entry returned a value that is not JSON: #{value.class}." }
             end
           end
rescue Exception => e # rubocop:disable Lint/RescueException - the product's failure is the observation
  result = { 'completed' => false, 'value' => nil, 'error' => "#{e.class}: #{e.message}" }
end
guest.write_audit(result)
