# Request-scoped entries in compiled, byte-identical committed Ruby.
# Only paths are emitted; request values and source text remain local.
require 'json'
require 'digest'
require 'net/http'
require 'uri'
require 'thread'

module WorldsRequestSource
  ROOT = File.dirname(__FILE__)
  CONTEXT = :__worlds_request_source_v1
  MANIFEST = JSON.parse(File.read(File.join(ROOT, 'manifest.json'))).freeze
  ENDPOINT = URI(JSON.parse(File.read(File.join(ROOT, 'config.json'))).fetch('endpoint'))
  @traces = []
  @ordinal = 0
  @lock = Mutex.new

  class << self
    def within(current)
      prior = Thread.current[CONTEXT]
      Thread.current[CONTEXT] = current
      yield
    ensure
      Thread.current[CONTEXT] = prior
    end

    def begin_request(parent)
      match = /\A00-([a-fA-F0-9]{32})-([a-fA-F0-9]{16})-01\z/.match(parent.to_s)
      return nil unless match && match[1].to_i(16) != 0 && match[2].to_i(16) != 0
      ordinal = @lock.synchronize { value = @ordinal; @ordinal += 1; value }
      {trace: match[1].downcase, parent: match[2].downcase, ordinal: ordinal,
       paths: {}, closed: false, start: Process.clock_gettime(Process::CLOCK_REALTIME, :nanosecond)}
    end

    def finish(current)
      return unless current && !current[:closed]
      current[:closed] = true
      return if current[:paths].empty?
      within(nil) do
        span_id = ->(name) { Digest::SHA256.hexdigest("#{current[:trace]}:#{current[:parent]}:#{current[:ordinal]}:#{name}")[0, 16] }
        request_id = span_id.call('request')
        times = {startTimeUnixNano: current[:start].to_s, endTimeUnixNano: Process.clock_gettime(Process::CLOCK_REALTIME, :nanosecond).to_s}
        spans = [{traceId: current[:trace], parentSpanId: current[:parent], spanId: request_id,
                  name: 'observed-http-request', kind: 2, **times}]
        current[:paths].keys.sort.each do |path|
          spans << {traceId: current[:trace], parentSpanId: request_id, spanId: span_id.call(path),
                    name: 'observed-source-entry', kind: 1, **times,
                    attributes: [{key: 'code.file.path', value: {stringValue: path}}]}
        end
        packet = {resourceSpans: [{resource: {attributes: [{key: 'service.name', value: {stringValue: 'worlds-observed-ruby'}}]},
                                  scopeSpans: [{scope: {name: 'worlds.request-source'}, spans: spans}]}]}
        # Explicitly bypass proxy environment variables for the owned receiver.
        connection = Net::HTTP.new(ENDPOINT.host, ENDPOINT.port, nil)
        connection.open_timeout = 1
        connection.read_timeout = 1
        connection.write_timeout = 1 if connection.respond_to?(:write_timeout=)
        connection.post(ENDPOINT.request_uri, JSON.generate(packet), 'content-type' => 'application/json')
      end
    rescue StandardError
      # Missing telemetry remains a coverage gap, never an application error.
      nil
    end

    def observe(env)
      return yield if Thread.current[CONTEXT]
      current = begin_request(env['HTTP_TRACEPARENT'])
      return yield unless current
      returned = false
      response = within(current) { yield }
      if response.is_a?(Array) && response.length == 3 && response[2].respond_to?(:each)
        response = [response[0], response[1], Body.new(response[2], current)]
      else
        finish(current)
      end
      returned = true
      response
    ensure
      finish(current) if current && !returned
    end

    def compiled(point)
      return unless point.eval_script.nil? && @traces.length < 2048
      sequence = point.instruction_sequence
      filename = sequence.absolute_path || sequence.path
      return unless filename && File.file?(filename) && File.size(filename) <= 1024 * 1024
      entry = MANIFEST[Digest::SHA256.file(filename).hexdigest]
      return unless entry
      # Target the loaded code object, not a filename/line approximation. An
      # eval with the same filename is a different target and gets no credit.
      trace = TracePoint.new(:call, :b_call) do |event|
        current = Thread.current[CONTEXT]
        if current && !current[:closed] && current[:paths].length < 256
          current[:paths][entry.fetch('path')] = true
        end
      end
      trace.enable(target: sequence)
      @traces << trace
    rescue StandardError
      nil
    end

    def patch(klass)
      return unless klass.is_a?(Class)
      case klass.name
      when 'Rack::Builder'
        klass.prepend(Builder) if klass.method_defined?(:to_app) && !klass.ancestors.include?(Builder)
      when 'Sinatra::Base', 'Rails::Engine'
        klass.prepend(Application) if klass.method_defined?(:call) && !klass.ancestors.include?(Application)
      end
    rescue StandardError
      nil
    end

    def install
      return unless defined?(RubyVM::InstructionSequence) && RUBY_ENGINE == 'ruby' && RUBY_VERSION.split('.').first.to_i >= 3
      @compiled = TracePoint.new(:script_compiled) { |point| compiled(point) }
      @definitions = TracePoint.new(:end) { |point| patch(point.self) }
      @compiled.enable
      @definitions.enable
      # Do not force autoloads to run while inspecting prior startup options.
      [['Rack', 'Builder'], ['Sinatra', 'Base'], ['Rails', 'Engine']].each do |outer, inner|
        next unless Object.const_defined?(outer, false) && !Object.autoload?(outer)
        owner = Object.const_get(outer, false)
        patch(owner.const_get(inner, false)) if owner.is_a?(Module) && owner.const_defined?(inner, false) && !owner.autoload?(inner)
      end
    end
  end

  module Builder
    def to_app
      RackApplication.new(super)
    end
  end

  module Application
    def call(env)
      WorldsRequestSource.observe(env) { super }
    end
  end

  class RackApplication
    def initialize(app)
      @app = app
    end
    def call(env)
      WorldsRequestSource.observe(env) { @app.call(env) }
    end
  end

  class Body
    def initialize(body, current)
      @body, @current = body, current
    end
    def each(&block)
      return enum_for(:each) unless block
      WorldsRequestSource.within(@current) { @body.each(&block) }
    ensure
      WorldsRequestSource.finish(@current) if block
    end
    def close
      WorldsRequestSource.finish(@current)
      @body.close if @body.respond_to?(:close)
    end
    def method_missing(name, *arguments, &block)
      @body.public_send(name, *arguments, &block)
    end
    def respond_to_missing?(name, include_private = false)
      @body.respond_to?(name, include_private) || super
    end
  end
end

WorldsRequestSource.install
