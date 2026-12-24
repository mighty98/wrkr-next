# frozen_string_literal: true

# Worlds module world guest for Ruby.
#
# Installs every admitted cut at its proven constant: once the constant
# resolves (when the guest loads, whenever a class or module body closes, and
# before the entry function runs), a module
# prepended to its singleton class answers the cut's operations, but only for
# calls whose call site is in the importer file. Every other caller reaches
# the real methods. The constant is resolved the way Ruby resolves the
# importer's reference: through the lexical nesting discovery proved, then
# the innermost module's ancestors, then Object.
#
# Any other public method of the constant that the importer calls is an
# escape: it still runs for real, and the receipt names it.
#
# Loaded with RUBYOPT=-r, so it holds under the function runner, rspec,
# rackup or rails. It writes its audit when the interpreter exits. It loads
# no gem (not even json), so it cannot disturb a bundle.

require 'monitor'
require_relative 'worlds_controls'

module Worlds
  # A minimal JSON reader for the installer's world file.
  module TinyJson
    module_function

    def parse(text)
      value, index = read(text, skip(text, 0))
      raise ArgumentError, 'trailing JSON text' unless skip(text, index) == text.length

      value
    end

    def skip(text, index)
      index += 1 while index < text.length && " \t\r\n".include?(text[index])
      index
    end

    def read(text, index)
      case text[index]
      when '{'
        out = {}
        index = skip(text, index + 1)
        return [out, index + 1] if text[index] == '}'

        loop do
          key, index = read(text, skip(text, index))
          index = skip(text, index)
          raise ArgumentError, 'expected :' unless text[index] == ':'

          out[key], index = read(text, skip(text, index + 1))
          index = skip(text, index)
          return [out, index + 1] if text[index] == '}'
          raise ArgumentError, 'expected ,' unless text[index] == ','

          index += 1
        end
      when '['
        out = []
        index = skip(text, index + 1)
        return [out, index + 1] if text[index] == ']'

        loop do
          item, index = read(text, skip(text, index))
          out << item
          index = skip(text, index)
          return [out, index + 1] if text[index] == ']'
          raise ArgumentError, 'expected ,' unless text[index] == ','

          index += 1
        end
      when '"'
        out = +''
        index += 1
        while text[index] != '"'
          if text[index] == '\\'
            escape = text[index + 1]
            if escape == 'u'
              code = text[index + 2, 4].to_i(16)
              index += 6
              if code >= 0xD800 && code <= 0xDBFF && text[index] == '\\' && text[index + 1] == 'u'
                low = text[index + 2, 4].to_i(16)
                code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                index += 6
              end
              out << [code].pack('U')
            else
              out << ({ 'b' => "\b", 'f' => "\f", 'n' => "\n", 'r' => "\r", 't' => "\t" }[escape] || escape)
              index += 2
            end
          else
            out << text[index]
            index += 1
          end
        end
        [out, index + 1]
      when 't' then [true, index + 4]
      when 'f' then [false, index + 5]
      when 'n' then [nil, index + 4]
      else
        number = text[index..-1][/\A-?\d+(\.\d+)?([eE][+-]?\d+)?/]
        raise ArgumentError, 'invalid JSON' if number.nil?

        [number =~ /[.eE]/ ? number.to_f : number.to_i, index + number.length]
      end
    end
  end

  module ModuleGuest
    STATE = { world: nil, controls: nil, installed: Hash.new(0), escapes: Hash.new(0), escapes_seen: Hash.new(0), providers: {}, written: false, pending: [], references: {}, depth: 0 }
    TIER_LOCK = Monitor.new

    module_function

    def controls
      STATE[:controls]
    end

    def realpath(path)
      File.realpath(path)
    rescue StandardError
      nil
    end

    def install(world_path)
      install_world(TinyJson.parse(File.read(world_path, encoding: 'UTF-8')))
    end

    # A module tier: the host's guest plan, with the binding hints discovery proved.
    def install_tier(plan_path, bindings_path, root, audit_path)
      plan = TinyJson.parse(File.read(plan_path, encoding: 'UTF-8'))
      bindings = bindings_path && File.exist?(bindings_path) ? TinyJson.parse(File.read(bindings_path, encoding: 'UTF-8')) : {}
      cuts = plan['cuts'].map do |cut|
        coordinate = cut['coordinate']
        hint = bindings[cut['candidateId']] || {}
        { 'candidateId' => cut['candidateId'], 'importerPath' => File.join(root, coordinate['importer']), 'specifier' => coordinate['specifier'], 'exportName' => coordinate['exportName'],
          'form' => 'constant', 'absolute' => hint['absolute'] == true, 'nesting' => hint['nesting'] || [], 'controlId' => cut['controlId'], 'operations' => cut['operations'], 'coordinate' => coordinate }
      end
      install_world({ 'tier' => true, 'planDigest' => plan['planDigest'], 'auditPath' => audit_path, 'controls' => plan['controls'], 'arguments' => [], 'cuts' => cuts })
      controls.shared = ->(&work) { locked(&work) }
      write_audit(nil)
    end

    # Runs the block with the tier's one shared state: every process of the
    # world (each worker a server forks) loads it under an exclusive lock and
    # saves it, with a fresh audit, before the lock is released. Installed
    # sites are the most any process bound; escapes add up; providers merge.
    def locked
      world = STATE[:world]
      return yield if world.nil? || !world['tier']

      TIER_LOCK.synchronize do
        return yield if STATE[:depth].positive?

        locked_once(world) { yield }
      end
    end

    def locked_once(world)
      STATE[:depth] += 1
      begin
        path = world['auditPath']
        File.open("#{path}.lock", File::RDWR | File::CREAT, 0o666) do |lock|
          lock.flock(File::LOCK_EX)
          state = File.exist?("#{path}.state") ? Marshal.load(File.binread("#{path}.state")) : nil
          installed = state ? state['installed'] : {}
          escapes = state ? state['escapes'] : {}
          providers = state ? state['providers'] : {}
          controls.import_state(state['controls']) if state
          begin
            yield
          ensure
            STATE[:installed].each { |candidate, sites| installed[candidate] = [installed[candidate] || 0, sites].max }
            STATE[:escapes_seen].each { |candidate, attempts| escapes[candidate] = (escapes[candidate] || 0) + attempts }
            STATE[:escapes_seen] = Hash.new(0)
            providers = providers.merge(STATE[:providers])
            File.binwrite("#{path}.state.tmp", Marshal.dump({ 'controls' => controls.export_state, 'installed' => installed, 'escapes' => escapes, 'providers' => providers }))
            File.rename("#{path}.state.tmp", "#{path}.state")
            write_tier_audit(world, installed, escapes, providers)
          end
        end
      ensure
        STATE[:depth] -= 1
      end
    end

    def install_world(world)
      STATE[:world] = world
      STATE[:controls] = Controls.create(world['controls'], product: true)
      STATE[:pending] = world['cuts'].map { |cut| cut.merge('importer' => realpath(cut['importerPath']) || cut['importerPath']) }
      # A closing class or module body may define a cut constant or a nesting it resolves through.
      # (Wrapping require would fight the wrappers Ruby and Bundler install on it.)
      STATE[:tracer] = TracePoint.new(:end) { try_install unless STATE[:pending].empty? }
      STATE[:tracer].enable
      at_exit { write_audit(nil) }
      try_install
    end

    # Installs every pending cut whose constant now resolves.
    def try_install
      return if STATE[:installing]

      STATE[:installing] = true
      begin
        STATE[:pending] = STATE[:pending].reject { |cut| install_cut(cut) }
        STATE[:tracer]&.disable if STATE[:pending].empty?
      ensure
        STATE[:installing] = false
      end
    end

    def lookup(cut)
      segments = cut['exportName'].split('::')
      root = segments.shift
      current = if cut['absolute']
                  Object.const_defined?(root, false) ? Object.const_get(root, false) : nil
                else
                  nesting = cut['nesting'].map do |name|
                    return nil unless Object.const_defined?(name)

                    Object.const_get(name)
                  end
                  lexical = nesting.find { |scope| scope.const_defined?(root, false) }
                  if lexical
                    lexical.const_get(root, false)
                  elsif !nesting.empty?
                    nesting.first.const_defined?(root) ? nesting.first.const_get(root) : nil
                  else
                    Object.const_defined?(root) ? Object.const_get(root) : nil
                  end
                end
      segments.each do |segment|
        return nil unless current.is_a?(Module)

        owner = current.ancestors.reject { |item| [Object, Kernel, BasicObject].include?(item) }.find { |item| item.const_defined?(segment, false) }
        return nil if owner.nil?

        current = owner.const_get(segment, false)
      end
      current
    rescue NameError, LoadError
      nil
    end

    def install_cut(cut)
      target = lookup(cut)
      return false if target.nil? || target.frozen?

      reference = (STATE[:references][cut['controlId']] ||= controls.hydrate({ '$control' => cut['controlId'] }))
      importer = cut['importer']
      candidate = cut['candidateId']
      interceptor = Module.new
      cut['operations'].each do |operation|
        name = operation == '$new' ? :new : operation.to_sym
        ModuleGuest.intercept(interceptor, name, importer) do |args, keywords, block|
          reference.__pw_invoke(operation, Controls.call_arguments(args, keywords, block))
        end
      end
      observed = target.singleton_class.ancestors.take_while { |item| ![Class, Module, Object, Kernel, BasicObject].include?(item) }
                       .flat_map { |item| item.public_instance_methods(false) }.uniq
      observed.each do |name|
        next if cut['operations'].include?(name.to_s) || (name == :new && cut['operations'].include?('$new'))

        ModuleGuest.observe(interceptor, name, importer, candidate)
      end
      target.singleton_class.prepend(interceptor)
      STATE[:installed][candidate] += 1
      provider = provider_of(target)
      STATE[:providers][candidate] = provider if provider
      true
    end

    # The installed gem that defines a cut constant: the loaded gem whose
    # require paths hold the file Ruby records as the constant's definition.
    # Nil for repository code, and on a Ruby without const_source_location.
    def provider_of(target)
      name = target.name
      return nil if name.nil? || !Object.respond_to?(:const_source_location)

      file = Object.const_source_location(name)&.first
      return nil if file.nil? || file.empty?

      file = realpath(file) || file
      spec = Gem.loaded_specs.values.find do |candidate|
        candidate.full_require_paths.any? { |directory| file.start_with?(File.join(realpath(directory) || directory, '')) }
      end
      spec && { 'package' => spec.name, 'version' => spec.version.to_s }
    rescue StandardError
      nil
    end

    def escaped(candidate)
      STATE[:escapes][candidate] += 1
      STATE[:escapes_seen][candidate] += 1
      locked { nil }
    end

    def from_importer?(importer, location)
      return false if location.nil?

      path = location.absolute_path || location.path
      !path.nil? && (path == importer || realpath(path) == importer)
    end

    if RUBY_VERSION >= '3.0'
      def intercept(interceptor, name, importer, &answer)
        interceptor.send(:define_method, name) do |*args, **keywords, &block|
          if ModuleGuest.from_importer?(importer, caller_locations(1, 1).first)
            answer.call(args, keywords, block)
          else
            super(*args, **keywords, &block)
          end
        end
      end

      def observe(interceptor, name, importer, candidate)
        interceptor.send(:define_method, name) do |*args, **keywords, &block|
          ModuleGuest.escaped(candidate) if ModuleGuest.from_importer?(importer, caller_locations(1, 1).first)
          super(*args, **keywords, &block)
        end
      end
    else
      def intercept(interceptor, name, importer, &answer)
        interceptor.send(:define_method, name) do |*args, &block|
          if ModuleGuest.from_importer?(importer, caller_locations(1, 1).first)
            positional, keywords = Controls.split_keywords(args)
            answer.call(positional, keywords, block)
          else
            super(*args, &block)
          end
        end
        interceptor.send(:ruby2_keywords, name) if interceptor.respond_to?(:ruby2_keywords, true)
      end

      def observe(interceptor, name, importer, candidate)
        interceptor.send(:define_method, name) do |*args, &block|
          ModuleGuest.escaped(candidate) if ModuleGuest.from_importer?(importer, caller_locations(1, 1).first)
          super(*args, &block)
        end
      end
    end

    # A function world writes its audit once, with the result. A module tier
    # (a CLI or a long-running service) saves its shared state and audit with
    # every controlled call and at exit, so a session stopped at any point
    # leaves its latest audit.
    def write_audit(result)
      world = STATE[:world]
      return if world.nil?
      return locked { nil } if world['tier']
      return if STATE[:written]

      STATE[:written] = true
      body = { 'kind' => 'WorldsModuleGuestAudit', 'version' => 1, 'guest' => 'ruby', 'loads' => 1,
               'installed' => STATE[:installed].to_h, 'escapes' => STATE[:escapes].to_h, 'control' => controls.audit, 'result' => result }
             .merge(STATE[:providers].empty? ? {} : { 'providers' => STATE[:providers] })
      write_json(world['auditPath'], body)
    end

    # The tier audit of the shared state (the caller holds the lock).
    def write_tier_audit(world, installed, escapes, providers)
      cuts = world['cuts']
      body = { 'kind' => 'WorldsModuleGuestAudit', 'version' => 1, 'planDigest' => world['planDigest'],
               'guest' => { 'language' => 'ruby', 'mechanism' => 'module-loader', 'runtime' => "ruby-#{RUBY_VERSION}" },
               'installed' => cuts.select { |cut| (installed[cut['candidateId']] || 0).positive? }.map do |cut|
                 entry = { 'candidateId' => cut['candidateId'], 'sites' => installed[cut['candidateId']], 'method' => 'singleton-prepend' }
                 providers[cut['candidateId']] ? entry.merge('provider' => providers[cut['candidateId']]) : entry
               end,
               'refused' => cuts.reject { |cut| (installed[cut['candidateId']] || 0).positive? }.map { |cut| { 'candidateId' => cut['candidateId'], 'reason' => "The constant #{cut['exportName']} never resolved where #{cut['coordinate']['importer']} names it." } },
               'audit' => controls.audit,
               'escapes' => cuts.select { |cut| (escapes[cut['candidateId']] || 0).positive? }.map { |cut| { 'coordinate' => cut['coordinate'], 'attempts' => escapes[cut['candidateId']] } } }
      write_json(world['auditPath'], body)
    end

    def write_json(path, body)
      temporary = "#{path}.tmp"
      File.write(temporary, Controls.js_json(body))
      File.rename(temporary, path)
    end
  end
end

if ENV['WORLDS_MODULE_WORLD'] && !ENV['WORLDS_MODULE_WORLD'].empty?
  Worlds::ModuleGuest.install(ENV['WORLDS_MODULE_WORLD'])
elsif ENV['WORLDS_MODULE_PLAN'] && File.exist?(ENV['WORLDS_MODULE_PLAN'])
  Worlds::ModuleGuest.install_tier(ENV['WORLDS_MODULE_PLAN'], ENV['WORLDS_MODULE_BINDINGS'], ENV['WORLDS_MODULE_ROOT'] || Dir.pwd, ENV['WORLDS_MODULE_AUDIT'])
end
