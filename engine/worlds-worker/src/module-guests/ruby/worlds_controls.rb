# frozen_string_literal: true

# Worlds control runtime for Ruby guests.
#
# A port of packages/contracts/src/controls.mjs. It stands in for one cut
# constant and answers the product's calls from an admitted control plan,
# then reports an audit. It must reproduce every vector in
# packages/contracts/conformance/control-runtime exactly.
#
# Ruby code has no awaitable convention a guest could honestly honour, so
# the Ruby adapter admits only sync operations. Async operations are kept for
# the vectors: they return a Worlds::Controls::Pending settled by the
# runtime's own turn loop.
#
# Only the standard library is used (Ruby >= 2.6).

require 'digest'
require 'time'

module Worlds
  module Controls
    class ControlError < StandardError; end

    # JavaScript `undefined`: an absent value that is not JSON.
    UNDEFINED = Object.new
    def UNDEFINED.inspect
      'UNDEFINED'
    end

    SEGMENT = /\A[A-Za-z_$][A-Za-z0-9_$]*\z/.freeze
    ESCAPES = { '"' => '\\"', '\\' => '\\\\', "\b" => '\\b', "\f" => '\\f', "\n" => '\\n', "\r" => '\\r', "\t" => '\\t' }.freeze

    module_function

    def number_text(value)
      raise TypeError, 'not a number' unless value.is_a?(Numeric) && !value.is_a?(Complex) && !value.is_a?(Rational)
      if value.is_a?(Integer)
        return value.to_s if value.abs <= 2**53

        value = value.to_f
      end
      raise ArgumentError, 'non-finite number' unless value.finite?
      return '0' if value.zero?

      sign = value.negative? ? '-' : ''
      text = value.abs.to_s
      mantissa, exponent = text.split('e')
      whole, fraction = mantissa.split('.')
      fraction = '' if fraction == '0'
      digits = (whole + (fraction || '')).sub(/\A0+/, '')
      leading = (whole + (fraction || '')).length - (whole + (fraction || '')).sub(/\A0+/, '').length
      digits = digits.sub(/0+\z/, '')
      n = whole.length - leading + exponent.to_i
      k = digits.length
      out = if k <= n && n <= 21
              digits + '0' * (n - k)
            elsif n.positive? && n <= 21
              "#{digits[0...n]}.#{digits[n..-1]}"
            elsif n > -6 && n <= 0
              "0.#{'0' * -n}#{digits}"
            else
              e = n - 1
              "#{digits[0]}#{k > 1 ? ".#{digits[1..-1]}" : ''}e#{e >= 0 ? '+' : '-'}#{e.abs}"
            end
      sign + out
    end

    def string_text(value)
      out = +'"'
      value.each_char do |char|
        code = char.ord
        if ESCAPES.key?(char)
          out << ESCAPES[char]
        elsif code < 0x20
          out << format('\\u%04x', code)
        else
          out << char
        end
      end
      out << '"'
    end

    def utf16_key(text)
      text.to_s.encode('UTF-16BE').bytes
    end

    def utf16_length(text)
      text.encode('UTF-16LE').bytesize / 2
    end

    # JSON.stringify(value); returns UNDEFINED where JSON.stringify returns undefined.
    def js_json(value, sort_keys = false, seen = {})
      case value
      when nil then 'null'
      when true then 'true'
      when false then 'false'
      when Integer, Float
        value.is_a?(Float) && !value.finite? ? 'null' : number_text(value)
      when String then string_text(value)
      when Array
        raise TypeError, 'cyclic value' if seen[value.object_id]

        seen[value.object_id] = true
        parts = value.map do |item|
          text = js_json(item, sort_keys, seen)
          text.equal?(UNDEFINED) ? 'null' : text
        end
        seen.delete(value.object_id)
        "[#{parts.join(',')}]"
      when Hash
        raise TypeError, 'cyclic value' if seen[value.object_id]

        seen[value.object_id] = true
        keys = value.keys
        keys = keys.sort_by { |key| utf16_key(key) } if sort_keys
        parts = []
        keys.each do |key|
          text = js_json(value[key], sort_keys, seen)
          parts << "#{string_text(key.to_s)}:#{text}" unless text.equal?(UNDEFINED)
        end
        seen.delete(value.object_id)
        "{#{parts.join(',')}}"
      else
        return UNDEFINED if value.equal?(UNDEFINED) || value.is_a?(Proc) || value.is_a?(Method) || value.is_a?(Reference)

        raise TypeError, 'value is not JSON'
      end
    end

    # Canonical JSON: sorted keys, ECMAScript numbers; raises for anything that is not JSON.
    def canonical_json(value)
      seen = {}
      visit = lambda do |item|
        case item
        when nil, true, false, String then item
        when Integer then item
        when Float
          raise ArgumentError, 'replay input is not canonical JSON' unless item.finite?

          item
        when Array, Hash
          raise ArgumentError, 'replay input contains a cycle' if seen[item.object_id]

          seen[item.object_id] = true
          result = if item.is_a?(Array)
                     item.map { |element| visit.call(element) }
                   else
                     item.keys.each { |key| raise ArgumentError, 'replay input is not canonical JSON' unless key.is_a?(String) }
                     item.keys.sort_by { |key| utf16_key(key) }.each_with_object({}) { |key, out| out[key] = visit.call(item[key]) }
                   end
          seen.delete(item.object_id)
          result
        else
          raise ArgumentError, 'replay input is not canonical JSON'
        end
      end
      encoded = js_json(visit.call(value), true)
      raise ArgumentError, 'replay input is not canonical JSON' if encoded.equal?(UNDEFINED)

      encoded
    end

    def digest(value)
      Digest::SHA256.hexdigest(canonical_json(value).encode('UTF-8'))
    end

    def shape(value, depth = 0)
      return 'depth-limit' if depth >= 8

      case value
      when nil then 'null'
      when Array then { 'type' => 'array', 'length' => value.length, 'items' => value.map { |item| shape(item, depth + 1) } }
      when Hash then { 'type' => 'object', 'fields' => value.keys.sort_by { |key| utf16_key(key) }.map { |name| { 'name' => name, 'shape' => shape(value[name], depth + 1) } } }
      when String then { 'type' => 'string', 'length' => utf16_length(value) }
      when true, false then 'boolean'
      when Integer then 'number'
      when Float then value.finite? ? 'number' : 'non-finite-number'
      else value.equal?(UNDEFINED) ? 'undefined' : 'object'
      end
    end

    def clone(value)
      case value
      when Array then value.map { |item| clone(item) }
      when Hash then value.each_with_object({}) { |(key, item), out| out[key] = clone(item) }
      when String then value.dup
      else value
      end
    end

    def iso_ms(text)
      (Time.iso8601(text).to_r * 1000).to_f
    rescue ArgumentError
      Float::NAN
    end

    # A deterministic turn loop: a turn runs every callback queued before it began.
    class Loop
      def initialize
        @queue = []
      end

      def call_soon(&block)
        @queue << block
      end

      def run_once
        batch = @queue
        @queue = []
        batch.each(&:call)
      end

      def idle?
        @queue.empty?
      end
    end

    # An awaitable settled by the turn loop.
    class Pending
      attr_reader :error, :value

      def initialize(loop)
        @loop = loop
        @state = :pending
        @callbacks = []
      end

      def settled?
        @state != :pending
      end

      def resolve(value)
        return if settled?

        @state = :resolved
        @value = value
        notify
      end

      def reject(error)
        return if settled?

        @state = :rejected
        @error = error
        notify
      end

      def on_settle(&block)
        if settled?
          @loop.call_soon(&block)
        else
          @callbacks << block
        end
      end

      # Runs turns until settled, then returns the value or raises the error.
      def wait
        until settled?
          raise ControlError, 'a controlled call never settles' if @loop.idle?

          @loop.run_once
        end
        raise @error if @state == :rejected

        @value
      end

      private

      def notify
        callbacks = @callbacks
        @callbacks = []
        callbacks.each { |callback| @loop.call_soon(&callback) }
      end
    end

    # A stand-in for one cut constant or a value under it.
    class Reference < BasicObject
      def initialize(runtime, control_id, path, bound)
        @pw_runtime = runtime
        @pw_id = control_id
        @pw_path = path
        @pw_bound = bound
      end

      # An explicit path segment: never a call.
      def [](name)
        @pw_runtime.child(@pw_id, @pw_path, @pw_bound, name.to_s)
      end

      # Ruby 3 keeps keyword arguments apart from a trailing Hash; Ruby 2 cannot,
      # so there a keyword call passes a Hash with Symbol keys, which is not JSON.
      if ::RUBY_VERSION >= '3.0'
        # Calls the reference itself, or the operation its path names.
        def call(*args, **keywords, &block)
          @pw_runtime.invoke(@pw_id, @pw_path.empty? ? '$call' : @pw_path.join('.'), ::Worlds::Controls.call_arguments(args, keywords, block), @pw_bound)
        end

        # Constructs through the reference: its path plus `$new`.
        def new(*args, **keywords, &block)
          @pw_runtime.invoke(@pw_id, (@pw_path + ['$new']).join('.'), ::Worlds::Controls.call_arguments(args, keywords, block), @pw_bound)
        end

        def method_missing(name, *args, **keywords, &block)
          __pw_dispatch(name, args, keywords, block)
        end
      else
        def call(*args, &block)
          @pw_runtime.invoke(@pw_id, @pw_path.empty? ? '$call' : @pw_path.join('.'), ::Worlds::Controls.call_arguments(*::Worlds::Controls.split_keywords(args), block), @pw_bound)
        end

        def new(*args, &block)
          @pw_runtime.invoke(@pw_id, (@pw_path + ['$new']).join('.'), ::Worlds::Controls.call_arguments(*::Worlds::Controls.split_keywords(args), block), @pw_bound)
        end

        def method_missing(name, *args, &block)
          positional, keywords = ::Worlds::Controls.split_keywords(args)
          __pw_dispatch(name, positional, keywords, block)
        end
        # Ruby 2.7 flags a hash that was passed as keywords; Ruby 2.6 binds a trailing Symbol-keyed hash as keywords.
        ruby2_keywords(:call, :new, :method_missing) if respond_to?(:ruby2_keywords, true)
      end

      def respond_to_missing?(_name, _private = false)
        true
      end

      # `ref.name(args)` calls `name`; a bare `ref.name` calls it too when it is a
      # declared operation or leads to none, and otherwise reads a path segment.
      def __pw_dispatch(name, args, keywords, block)
        text = name.to_s
        child = @pw_runtime.child(@pw_id, @pw_path, @pw_bound, text)
        if args.empty? && keywords.empty? && block.nil? && !@pw_runtime.declared?(@pw_id, @pw_path + [text]) && @pw_runtime.prefix?(@pw_id, @pw_path + [text])
          return child
        end

        @pw_runtime.invoke(@pw_id, (@pw_path + [text]).join('.'), ::Worlds::Controls.call_arguments(args, keywords, block), @pw_bound)
      end

      def inspect
        "#<worlds control #{@pw_id}#{@pw_path.empty? ? '' : ".#{@pw_path.join('.')}"}>"
      end

      def __pw_reference?
        true
      end

      # Invokes one operation of this reference's port with an argument list.
      def __pw_invoke(operation_name, list)
        @pw_runtime.invoke(@pw_id, operation_name, list, @pw_bound)
      end
    end

    # Ruby keyword arguments travel as one trailing object {"$keywords": {...}}; a block is not JSON.
    # Ruby 2 has no separate keyword arguments at a splat: the hash 2.7 flagged
    # as keywords, or else (2.6) a trailing hash whose keys are all Symbols,
    # which is exactly the hash Ruby 2.6 itself binds to keyword parameters.
    def split_keywords(args)
      last = args.last
      return [args, {}] unless last.is_a?(Hash) && !last.empty?

      flagged = Hash.respond_to?(:ruby2_keywords_hash?) ? Hash.ruby2_keywords_hash?(last) : last.keys.all? { |key| key.is_a?(Symbol) }
      flagged ? [args[0...-1], last] : [args, {}]
    end

    def call_arguments(args, keywords, block)
      list = args.dup
      list << { '$keywords' => keywords.each_with_object({}) { |(key, value), out| out[key.to_s] = value } } unless keywords.empty?
      list << block unless block.nil?
      list
    end

    def reference?(value)
      Reference === value
    end

    class Runtime
      attr_reader :events, :unexpected

      # `product`: the runtime answers product code, where an async operation is
      # awaited the way Ruby awaits: the calling fiber yields once per tick (to
      # the Fiber scheduler when one runs, as under the async gem) and the call
      # returns its value. Without it (the conformance vectors) an async
      # operation returns a Pending settled by the runtime's own turn loop.
      # Called after every recorded call, so a long-running guest can persist its audit.
      attr_accessor :on_record
      # A guest whose world runs in several processes (a server's forked
      # workers) sets `shared`: it runs each call and each later completion
      # with the one shared state loaded and saves it after, under one lock,
      # so every process answers from one plan and one call sequence.
      attr_accessor :shared

      # The runtime's data, for a guest that shares it between processes.
      def export_state
        { 'attempts' => @attempts.to_a, 'events' => @events, 'unexpected' => @unexpected, 'states' => @states, 'queues' => @queues, 'local' => @local }
      end

      def import_state(state)
        @attempts = Hash.new(0).merge(state['attempts'].to_h)
        @events = state['events']
        @unexpected = state['unexpected']
        @states = state['states']
        @queues = state['queues']
        @local = state['local']
      end

      def initialize(plan, next_sequence = nil, temporal = nil, now_ms = nil, loop = nil, product: false)
        @product = product
        @plan = plan.is_a?(Hash) ? plan : nil
        @ports = {}
        (@plan ? @plan['ports'] || [] : []).each { |port| @ports[port['id']] = port }
        @attempts = Hash.new(0)
        @events = []
        @unexpected = []
        @states = {}
        @queues = {}
        @local = 0
        @next_sequence = next_sequence
        @temporal = temporal
        @now_ms = now_ms || -> { Time.now.to_f * 1000 }
        @loop = loop || Loop.new
        @context = { 'stageId' => 'execute', 'causes' => [] }
      end

      attr_reader :loop

      def sequence
        return @next_sequence.call if @next_sequence

        value = @local
        @local += 1
        value
      end

      def kind_of_port(id)
        port = @ports[id]
        port ? port['kind'] : 'unknown'
      end

      def declared?(id, path)
        port = @ports[id]
        port && port['operations'].is_a?(Hash) && port['operations'].key?(path.join('.'))
      end

      def prefix?(id, path)
        port = @ports[id]
        return false unless port && port['operations'].is_a?(Hash)

        lead = "#{path.join('.')}."
        port['operations'].keys.any? { |name| name.start_with?(lead) }
      end

      def child(id, path, bound, name)
        unless name.is_a?(String) && SEGMENT.match?(name) && path.length < 6
          seq = sequence
          @unexpected << { 'callSequence' => seq, 'completionSequence' => sequence, 'stageId' => bound['stageId'], 'causes' => Controls.clone(bound['causes']),
                           'controlId' => id, 'kind' => kind_of_port(id), 'operation' => (path + [name.to_s]).join('.'), 'error' => 'invalid operation path' }
          raise ControlError, "Invalid controlled operation path for #{id}."
        end
        Reference.new(self, id, path + [name], bound)
      end

      def record_unexpected(entry)
        seq = sequence
        @unexpected << { 'callSequence' => seq, 'completionSequence' => sequence }.merge(entry)
      end

      def invoke(id, operation_name, args, bound)
        return @shared.call { invoke_recorded(id, operation_name, args, bound) } if @shared

        begin
          invoke_recorded(id, operation_name, args, bound)
        ensure
          @on_record&.call
        end
      end

      def invoke_recorded(id, operation_name, args, bound)
        base = { 'stageId' => bound['stageId'], 'causes' => Controls.clone(bound['causes']), 'controlId' => id }
        begin
          argument_digest = Controls.digest(args)
        rescue ArgumentError, TypeError, SystemStackError
          record_unexpected(base.merge('operation' => operation_name, 'error' => 'arguments not canonical JSON'))
          raise ControlError, "Controlled operation arguments are not canonical JSON: #{id}.#{operation_name}."
        end
        port = @ports[id]
        operations = port && port['operations'].is_a?(Hash) ? port['operations'] : nil
        operation = operations && operations.key?(operation_name) ? operations[operation_name] : nil
        if port.nil? || operation.nil? || operation_name.empty?
          record_unexpected(base.merge('kind' => port ? port['kind'] : 'unknown', 'operation' => operation_name, 'argumentDigest' => argument_digest, 'argumentShape' => Controls.shape(args), 'error' => 'operation not declared'))
          raise ControlError, "Unexpected controlled operation: #{id}.#{operation_name.empty? ? '<root>' : operation_name}"
        end
        key = [id, operation_name]
        attempt = @attempts[key] + 1
        @attempts[key] = attempt
        outcomes = operation['outcomes'] || []
        outcome = outcomes[attempt - 1]
        calibration = nil
        mode = operation['mode']
        blocked = base.merge('kind' => port['kind'], 'operation' => operation_name, 'attempt' => attempt, 'argumentDigest' => argument_digest, 'argumentShape' => Controls.shape(args))
        if operation['replay']
          replay = operation['replay']
          begin
            raise ArgumentError, 'calibrated replay expired' if Controls.iso_ms(replay['validUntil']) <= @now_ms.call

            matches = replay['tape']['entries'].select { |entry| entry['inputDigest'] == argument_digest }
            raise ArgumentError, 'no exact calibrated replay input' if matches.empty?
            raise ArgumentError, 'calibrated replay is ambiguous' if matches.any? { |entry| Controls.canonical_json(entry['outcome']) != Controls.canonical_json(matches[0]['outcome']) }

            recorded = matches[0]['outcome']
            outcome = if recorded['kind'] == 'return'
                        { 'kind' => 'return', 'value' => Controls.clone(recorded['value']), 'committed' => true, 'ticks' => 0 }
                      else
                        value = recorded['value']
                        { 'kind' => 'throw', 'error' => value.is_a?(String) ? value : Controls.js_json(value), 'ambiguity' => 'clear-failure', 'ticks' => 0 }
                      end
            calibration = { 'profileId' => replay['tape']['profileId'], 'receiptDigest' => replay['receiptDigest'], 'inputDigest' => argument_digest, 'validUntil' => replay['validUntil'] }
          rescue StandardError => e
            message = e.is_a?(ArgumentError) ? e.message : 'calibrated replay failed'
            record_unexpected(blocked.merge('error' => message))
            return fail(mode, ControlError.new("Calibrated boundary #{id}.#{operation_name} blocked: #{message}."))
          end
        end
        if outcome.nil?
          record_unexpected(blocked.merge('error' => 'control plan exhausted'))
          return fail(mode, ControlError.new("Control plan exhausted for #{id}.#{operation_name}."))
        end
        deferred = outcome['kind'] == 'defer' ? outcome : nil
        if deferred
          inner = deferred['outcome']
          if mode != 'async' || @temporal.nil? || !deferred['gate'].is_a?(String) || !inner.is_a?(Hash) || !%w[return throw].include?(inner['kind'])
            raise ControlError, 'Deferred control requires the owned temporal runtime'
          end

          outcome = inner
        end
        kind = outcome['kind']
        committed = case kind
                    when 'return' then outcome['committed']
                    when 'throw' then outcome['ambiguity'] == 'commit-with-response-lost'
                    when 'state' then outcome['action'] != 'get'
                    else true
                    end
        event = { 'callSequence' => sequence, 'completionSequence' => nil, 'stageId' => base['stageId'], 'causes' => base['causes'], 'controlId' => id, 'kind' => port['kind'],
                  'operation' => operation_name, 'attempt' => attempt, 'argumentDigest' => argument_digest, 'argumentShape' => Controls.shape(args), 'outcome' => kind,
                  'ambiguity' => outcome.key?('ambiguity') ? outcome['ambiguity'] : nil, 'committed' => committed, 'value' => kind == 'return' ? Controls.clone(outcome['value']) : nil,
                  'error' => kind == 'throw' ? outcome['error'] : nil, 'calibration' => calibration }
        event['deferredGate'] = deferred['gate'] if deferred
        @events << event
        index = @events.length - 1
        # The event by its index: a shared state is reloaded between the call and its completion.
        complete_here = lambda do
          begin
            apply(id, operation_name, outcome, args, bound, @events[index])
          rescue StandardError
            record_unexpected(base.merge('kind' => port['kind'], 'operation' => operation_name, 'attempt' => attempt, 'argumentDigest' => argument_digest, 'error' => 'controlled outcome could not be applied')) unless kind == 'throw'
            raise
          end
        end
        complete = @shared ? -> { @shared.call { complete_here.call } } : complete_here
        return complete.call if mode == 'sync'
        return Controls.cooperate(complete, (outcome['ticks'] || 0).to_i) if @product && deferred.nil?

        schedule(complete, (outcome['ticks'] || 0).to_i, deferred ? deferred['gate'] : nil)
      end

      def fail(mode, error)
        raise error if mode == 'sync' || @product

        pending = Pending.new(@loop)
        pending.reject(error)
        pending
      end

      def schedule(complete, ticks, gate)
        pending = Pending.new(@loop)
        finish = lambda do
          begin
            pending.resolve(complete.call)
          rescue StandardError => e
            pending.reject(e)
          end
        end
        step = nil
        step = lambda do |remaining|
          if remaining <= 0
            finish.call
          else
            @loop.call_soon { step.call(remaining - 1) }
          end
        end
        if gate
          @temporal.wait(gate).on_settle { step.call(ticks) }
        else
          step.call(ticks)
        end
        pending
      end

      def apply(id, operation_name, outcome, args, bound, event)
        event['completionSequence'] = sequence
        kind = outcome['kind']
        raise ControlError, outcome['error'] if kind == 'throw'

        if kind == 'state'
          state = (@states[id] ||= {})
          key = Controls.js_json(resolve(outcome.key?('key') ? outcome['key'] : UNDEFINED, args))
          raise ControlError, "Controlled state key is invalid for #{id}.#{operation_name}." if key.equal?(UNDEFINED) || Controls.utf16_length(key) > 8192

          case outcome['action']
          when 'put'
            value = resolve(outcome.key?('value') ? outcome['value'] : UNDEFINED, args)
            state[key] = Controls.clone(value)
            event['value'] = Controls.clone(value)
            return Controls.clone(value)
          when 'get'
            value = state.key?(key) ? Controls.clone(state[key]) : nil
            event['value'] = Controls.clone(value)
            return value
          else
            existed = state.key?(key)
            state.delete(key)
            event['value'] = existed
            return existed
          end
        end
        if kind == 'queue'
          channels = (@queues[id] ||= {})
          channel = Controls.js_json(resolve(outcome.key?('channel') ? outcome['channel'] : UNDEFINED, args))
          raise ControlError, "Controlled queue channel is invalid for #{id}.#{operation_name}." if channel.equal?(UNDEFINED) || Controls.utf16_length(channel) > 8192

          messages = (channels[channel] ||= [])
          if outcome['action'] == 'publish'
            value = resolve(outcome.key?('value') ? outcome['value'] : UNDEFINED, args)
            outcome['copies'].to_i.times { messages << Controls.clone(value) }
            event['value'] = Controls.clone(value)
            return Controls.clone(value)
          end
          value = messages.empty? ? nil : messages.shift
          event['value'] = Controls.clone(value)
          return Controls.clone(value)
        end
        hydrate_value(Controls.clone(outcome['value']), bound)
      end

      def resolve(value, args)
        return value.map { |item| resolve(item, args) } if value.is_a?(Array)
        return value unless value.is_a?(Hash)

        index = value['$arg']
        if value.key?('$arg') && Controls.js_integer?(index) && value.keys.all? { |key| %w[$arg path].include?(key) }
          index = index.to_i
          selected = index >= 0 && index < args.length ? args[index] : UNDEFINED
          (value['path'] || []).each { |part| selected = Controls.select(selected, part) }
          return Controls.clone(selected)
        end
        value.each_with_object({}) { |(key, item), out| out[key] = resolve(item, args) }
      end

      def hydrate_value(value, bound)
        return value.map { |item| hydrate_value(item, bound) } if value.is_a?(Array)
        return value unless value.is_a?(Hash)

        if value.length == 1 && value['$control'].is_a?(String)
          raise ControlError, "Unknown controlled port: #{value['$control']}" unless @ports.key?(value['$control'])

          return Reference.new(self, value['$control'], [], bound)
        end
        value.each_with_object({}) { |(key, item), out| out[key] = hydrate_value(item, bound) }
      end

      def hydrate(value, stage_id = nil, causes = nil)
        if stage_id.nil?
          stage_id = @context['stageId']
          causes = @context['causes']
        end
        hydrate_value(value, { 'stageId' => stage_id, 'causes' => Controls.clone(causes || []) })
      end

      def enter(stage_id, causes = [])
        @context = { 'stageId' => stage_id, 'causes' => Controls.clone(causes || []) }
      end

      def audit
        unused = []
        (@plan ? @plan['ports'] || [] : []).each do |port|
          port['operations'].each do |name, operation|
            next if operation['replay']

            used = @attempts[[port['id'], name]]
            count = (operation['outcomes'] || []).length
            unused << { 'controlId' => port['id'], 'operation' => name, 'remainingOutcomes' => count - used } if used < count
          end
        end
        pending = @events.select { |event| event['completionSequence'].nil? }.map do |event|
          { 'controlId' => event['controlId'], 'operation' => event['operation'], 'attempt' => event['attempt'], 'stageId' => event['stageId'], 'callSequence' => event['callSequence'] }
        end
        { 'events' => Controls.clone(@events), 'unused' => unused, 'unexpected' => Controls.clone(@unexpected), 'pending' => pending }
      end
    end

    # Awaits an async outcome in product code: one cooperative yield per tick.
    # Kernel#sleep(0) is the Fiber scheduler's kernel_sleep under a scheduler
    # (another fiber may run) and a no-op without one.
    def cooperate(complete, ticks)
      ticks.times { Kernel.sleep(0) }
      complete.call
    end

    def js_integer?(value)
      return false if value == true || value == false
      return true if value.is_a?(Integer)

      value.is_a?(Float) && value.finite? && value == value.to_i
    end

    # JavaScript `part in selected` followed by `selected[part]`.
    def select(selected, part)
      text = part.is_a?(String) ? part : (part.is_a?(Numeric) && part != true && part != false ? number_text(part) : nil)
      if selected.is_a?(Hash)
        return selected[text] if !text.nil? && selected.key?(text)
      elsif selected.is_a?(Array)
        return selected.length if text == 'length'
        return selected[text.to_i] if !text.nil? && text.match?(/\A(0|[1-9][0-9]*)\z/) && text.to_i < selected.length
      end
      raise ControlError, 'Controlled state argument reference is invalid.'
    end

    def create(plan, next_sequence = nil, temporal = nil, now_ms = nil, loop = nil, product: false)
      Runtime.new(plan, next_sequence, temporal, now_ms, loop, product: product)
    end
  end
end
