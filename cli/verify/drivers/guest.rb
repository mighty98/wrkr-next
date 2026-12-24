# frozen_string_literal: false

# The Ruby guest of the call protocol (guests.js says what it is asked and what it answers).
#
# It loads one file of a checked-out tree, watches what its methods read, gives them functions, calls them, and writes
# what came back. It decides nothing: which inputs, which sequences and what a difference means is worked out in
# JavaScript. The clock stands still, chance is seeded, files are written only in the temp folder, no connection leaves
# this machine and no program starts. A library that is not there is replaced by a stand-in.
#
# A symbol is written as a text that begins with a colon (":paid"), as a key of a hash too.
# Standard library only, Ruby 2.7 or later.

require 'json'
require 'time'
require 'date'
require 'set'
require 'socket'
require 'stringio'
require 'tmpdir'
require 'fileutils'
require 'securerandom'
require 'timeout'
require 'bigdecimal' rescue nil

module Wrkr
  IN = $stdin.dup
  OUT = $stdout.dup
  OUT.sync = true
  TROUBLE = $stderr.dup
  JOB = JSON.parse(IN.gets)
  ROOT = File.realpath(JOB['root'])
  TEMP = File.realpath(Dir.tmpdir)
  WORK = File.realpath(Dir.mktmpdir('wrkr-calls-'))
  START = 1_736_942_400 # 2025-01-15 12:00 UTC
  SEED = 0x2f6b3a1d
  REAL_CLOCK = Process.method(:clock_gettime)

  class Refused < StandardError; end

  class << self
    attr_accessor :clock, :asked, :handed, :watching, :said, :dice, :stood_in

    def write(row)
      OUT.write(JSON.generate(row) + "\n")
    end

    def again
      self.clock = START
      self.asked = []
      self.dice = Random.new(SEED)
      Kernel.srand(SEED)
    end

    def note(name, args)
      asked << { call: name, with: args.map { |a| ser(a) } } if !watching && asked.size < 5000
    end

    # ---- what the code may not do

    def inside?(path)
      at = File.expand_path(path.respond_to?(:to_path) ? path.to_path : path.to_s, WORK)
      return true if at == File::NULL
      up = File.dirname(at)
      up = File.dirname(up) until File.exist?(up)
      real = File.realpath(up)
      real == TEMP || real.start_with?("#{TEMP}/")
    end

    def may(path)
      raise Errno::EACCES, "#{path} (the wrkr lets called code write only in its temp folder)" unless inside?(path)
    end

    def leave(host, port)
      return if [nil, '', 'localhost', '127.0.0.1', '::1', '0.0.0.0'].include?(host)
      note('connect', [host.to_s, port])
      raise Errno::ECONNREFUSED, 'no network while the wrkr calls code'
    end

    def program(args)
      note('start a program', args.reject { |a| a.is_a?(Hash) })
      raise Errno::ENOENT, 'the wrkr starts no program for called code'
    end

    # ---- what came back

    def clean(text) = text.dup.force_encoding('UTF-8').scrub

    def ser(v, stack = [], d = 0)
      return { '$' => 'stand-in' } if StandIn === v
      return { '$' => 'probe' } if Probe === v
      case v
      when nil, true, false then return v
      when Integer then return v.abs <= 2**53 ? v : { '$' => 'bigint', v: v.to_s }
      when Float then return v.finite? ? v : { '$' => v.to_s }
      when String then return v.encoding == Encoding::BINARY && !v.ascii_only? ? { '$' => 'bytes', v: [v[0, 6000]].pack('m0') } : clean(v.size > 20_000 ? "#{v[0, 20_000]}...(#{v.size})" : v)
      when Symbol then return ":#{v}"
      when Proc, Method, UnboundMethod then return { '$' => 'function', name: v.is_a?(Proc) ? '' : v.name.to_s }
      when Module then return { '$' => 'class', name: v.name.to_s }
      end
      @parts = d.zero? ? 0 : @parts + 1
      return { '$' => 'deep' } if d > 10 || @parts > 2000 # (things that point at each other have no end)
      return { '$' => 'circular' } if stack.any? { |x| x.equal?(v) }
      stack += [v]
      case v
      when Array then v.first(500).map { |x| ser(x, stack, d + 1) }
      when Given then v.fields.sort.to_h.transform_values { |x| ser(x, stack, d + 1) }
      when Hash then v.first(300).to_h { |k, x| [k.is_a?(String) ? k : k.is_a?(Symbol) ? ":#{k}" : k.inspect, ser(x, stack, d + 1)] }
      when Set then { '$' => 'Set', v: v.first(300).map { |x| ser(x, stack, d + 1) }.sort_by(&:to_json) }
      when Range then { '$' => 'Range', v: v.inspect }
      when Exception then { '$' => 'Error', name: v.class.name, message: clean(v.message.to_s) }
      when Time then { '$' => 'Date', v: v.utc.iso8601(3) }
      when Date then { '$' => 'Date', v: v.iso8601 }
      when Regexp then { '$' => 'RegExp', v: v.source }
      when Enumerator then { '$' => 'iterator', v: v.first(300).map { |x| ser(x, stack, d + 1) } }
      when Struct then { '$' => v.class.name.to_s, v: v.to_h.to_h { |k, x| [k.to_s, ser(x, stack, d + 1)] } }
      else shown(v, stack, d)
      end
    rescue StandardError
      { '$' => v.class.name.to_s, v: 'unreadable' }
    end

    # What an object shows: its variables that it has a reader for.
    def shown(v, stack, d)
      own = v.class.instance_method(:to_s).owner != Kernel || !v.instance_variables.any?
      fields = v.instance_variables.sort.select { |i| v.respond_to?(i.to_s.delete('@')) && v.method(i.to_s.delete('@')).arity.zero? }
      return { '$' => v.class.name.to_s, v: clean(v.to_s) } if fields.empty? && own && !v.to_s.start_with?('#<')
      { '$' => v.class.name.to_s, v: fields.to_h { |i| [i.to_s.delete('@'), ser(v.instance_variable_get(i), stack, d + 1)] } }
    end

    def fault(e)
      message = e.message.to_s.lines.first.to_s.strip
      { name: e.class.name, message: clean(message)[0, 2000] }
    end

    # ---- what the code is given

    def given(spec)
      name, answers, used = spec['$f'], spec['a'] || [], 0
      lambda do |*args, **kw, &block|
        x = answers[[used, answers.size - 1].min] unless answers.empty?
        used += 1
        raise "#{name} was called more than 1000 times" if used > 1000
        args += [kw] unless kw.empty?
        note(name, args)
        (args + [block]).each_with_index do |v, i|
          next unless v.is_a?(Proc) || v.is_a?(Method)
          key, n = "#{name}##{i + 1}", 2
          (key, n = "#{name}##{i + 1}.#{n}", n + 1) while handed.key?(key)
          handed[key] = v
        end
        x = x['$later'] if x.is_a?(Hash) && x.key?('$later')
        raise "#{name} failed" if x.is_a?(Hash) && x['$throw'] == 1
        revive(x)
      end
    end

    def symbol(text) = text =~ /\A:[A-Za-z_]\w*[?!=]?\z/ ? text[1..].to_sym : text

    def revive(x)
      case x
      when String then symbol(x)
      when Array then x.map { |v| (r = revive(v)) == ABSENT ? nil : r }
      when Hash
        return ABSENT if x == { '$u' => 1 }
        return given(x) if x['$f'].is_a?(String)
        return x['$t'].map { |v| revive(v) } if x.key?('$t')
        return Set.new(x['$s'].map { |v| revive(v) }) if x.key?('$s')
        return x['$m'].to_h { |k, v| [revive(k), revive(v)] } if x.key?('$m')
        return an(x['$is'], (x['$o'] || {}).transform_values { |v| revive(v) }) if x.key?('$o') || x.key?('$is')
        x.to_h { |k, v| [symbol(k), revive(v)] }.reject { |_, v| v.equal?(ABSENT) }
      else x
      end
    end

    # An object of a class with these fields, put together; without a class, one that has just them.
    def an(name, fields)
      return Given.new(fields) unless name
      cls = Object.const_get(name)
      return Time.at(START) if cls == Time
      return Time.at(START).to_date if cls == Date
      made = cls.allocate
      fields.each { |k, v| made.instance_variable_set("@#{k.delete('?')}", v) }
      made
    rescue StandardError
      Given.new(fields)
    end

    def arguments(text) = (text.is_a?(String) ? JSON.parse(text) : text).map { |x| revive(x) }

    # Call with one value per parameter, in the order they are written; what comes after them is the block.
    def apply(target, params, args)
      list, named, block, i = [], {}, nil, 0
      params.each do |kind, name|
        v = i < args.size ? args[i] : ABSENT
        i += 1
        next if v.equal?(ABSENT)
        case kind
        when :req, :opt then list << v
        when :rest then list.concat(v.is_a?(Array) ? v : [v])
        when :key, :keyreq then named[name] = v
        when :keyrest then named.merge!(v.transform_keys(&:to_sym)) if v.is_a?(Hash)
        when :block then block = v
        end
      end
      block ||= args[i] if i < args.size && !args[i].equal?(ABSENT)
      block = block.to_proc if Method === block
      block = nil unless Proc === block
      named.empty? ? target.call(*list, &block) : target.call(*list, **named, &block)
    end

    def settle(v)
      return v if Probe === v
      v.is_a?(Enumerator) || (defined?(Enumerator::Lazy) && v.is_a?(Enumerator::Lazy)) ? v.first(300).each : v
    end

    def bounded(seconds, &block) = Timeout.timeout(seconds, Stop, &block)

    # ---- one call

    def files
      Dir.glob('**/*', File::FNM_DOTMATCH, base: WORK).reject { |f| f.end_with?('.') && File.basename(f) =~ /\A\.\.?\z/ }.sort.first(40).to_h do |f|
        full = File.join(WORK, f)
        next ["#{f}/", 'folder'] if File.directory?(full)
        b = File.binread(full, 6000).to_s
        [f, b.include?("\0") ? { '$' => 'bytes', size: File.size(full) } : clean(b)]
      end
    end

    def once(args, seconds, effects: true)
      again
      said.truncate(0)
      said.rewind
      row = begin
        { ok: true, value: bounded(seconds) { ser(settle(yield)) } }
      rescue Stop then { timeout: true }
      rescue SystemExit, NoMemoryError, ScriptError, StandardError, SystemStackError => e then { ok: false, error: fault(e) }
      rescue UncaughtThrowError => e then { ok: false, error: fault(e) }
      end
      if effects && !row[:timeout]
        left = files
        row[:effects] = { args: args.map { |a| ser(a.equal?(ABSENT) ? nil : a) } }
        row[:effects][:calls] = asked unless asked.empty?
        row[:effects][:files] = left unless left.empty?
      end
      text = clean(said.string)[0, 20_000]
      row[:printed] = text unless text.empty?
      row
    end

    def clear
      Dir.children(WORK).each { |f| FileUtils.rm_rf(File.join(WORK, f)) }
    end

    # ---- watching

    # One way through the code: the shape, and where it decided; how to answer there is said (ways.js).
    def watch(turns)
      w = Watch.new(turns)
      self.watching = true
      begin
        again
        bounded(1.5) { yield w }
      rescue Stop, SystemExit, ScriptError, StandardError, SystemStackError, UncaughtThrowError
        nil # (what it read so far counts)
      end
      { shape: w.root, trace: w.trace }
    ensure
      self.watching = false
    end

    def probes_for(params, w, prefix = '', block: false)
      out = params.each_with_index.map do |(kind, _), i|
        next ABSENT if %i[rest keyrest].include?(kind)
        optional = %i[opt key].include?(kind)
        n = (w.root[:k] ||= {})["#{prefix}#{i}"] ||= { t: { (optional ? :optional : :any) => 1 } }
        next Watched.block(n, w) if kind == :block
        next Watched.child(n, w) unless optional
        absent = w.choose(2) == 1
        (n[:c] ||= []) << ['absent', nil, absent]
        absent ? ABSENT : Probe.new(n, w)
      end
      # (A block is taken by `yield` too, without being named.)
      out << Watched.block((w.root[:k] ||= {})["#{prefix}#{params.size}"] ||= { t: { optional: 1 } }, w) if block && params.none? { |k, _| k == :block }
      out
    end

    # ---- what is asked of it

    def load_file(path)
      full = File.join(ROOT, path)
      Kernel.require(full)
    end

    def at_path(path)
      path.inject(Object) { |at, name| at.const_get(name) }
    end

    # What a path leads to: [what to call, its parameters].
    def target(path)
      *outer, last = path
      return [at_path(path).method(:new), at_path(path).instance_method(:initialize).parameters] if last =~ /\A[A-Z]/
      f = outer.empty? ? Object.new.method(last) : at_path(outer).method(last)
      [f, f.parameters]
    end

    def handout(path, args)
      self.handed = {}
      f, params = target(path)
      answer = apply(f, params, args)
      own = answer.is_a?(Proc) || answer.is_a?(Method) ? { '()' => answer } : answer.is_a?(Hash) ? answer.select { |_, v| v.is_a?(Proc) }.transform_keys { |k| ser(k) } : {}
      [own.merge(handed), -> { ser([answer, args.map { |a| a.equal?(ABSENT) ? nil : a }]) }]
    end

    def fresh(op)
      again
      args = arguments(op['make'] || '[]')
      if op['fresh'] == 'instance'
        f, params = target(op['path'])
        made = apply(f, params, args)
        @use, @state = ->(name) { made.method(name) }, -> { ser(made) }
      elsif op['fresh'] == 'answer'
        functions, state = handout(op['path'], args)
        @use, @state = ->(name) { functions.fetch(name) }, state
      else
        raise 'a file cannot be loaded anew'
      end
      @state.call
    end

    def step(op)
      args = arguments(op['args'])
      row = { call: op['step'], given: args.map { |a| ser(a.equal?(ABSENT) ? nil : a) } }
      again
      begin
        f = @use.call(op['step'])
        row.merge!(ok: true, value: bounded(1) { ser(settle(apply(f, f.parameters, args))) })
      rescue Stop then row[:timeout] = true
      rescue SystemExit, ScriptError, StandardError, SystemStackError => e then row[:error] = fault(e)
      end
      row.merge(asked: asked, state: @state.call)
    end

    def reply(n, op)
      seconds = (JOB['timeoutMs'] || 3000) / 1000.0
      if op['probe']
        row = once([], seconds * 3, effects: false) { Object.new.instance_eval("->(load, tmp) {\n#{op['probe']}\n}").call(->(p) { load_file(p) }, WORK) }
        return write(row.merge(call: n, input: 0))
      end
      return write(call: n, input: 0, step: step(op)) if op['step']
      if op['fresh']
        begin
          write(call: n, input: 0, state: fresh(op))
        rescue ScriptError, StandardError => e
          write(call: n, input: 0, error: fault(e))
        end
        return
      end
      begin
        cls = at_path(op['path']) if op['method']
        cls ? cls.instance_method(op['method']) : target(op['path'])
      rescue NameError
        return write(call: n, missing: true)
      end
      return shape(n, op, cls) if op['shape']
      op['inputs'].each_with_index do |text, i|
        clear
        row = begin
          given = JSON.parse(text)
          args = arguments(op['method'] ? given['args'] : given)
          if cls
            again
            f, params = target(op['path'])
            made = bounded(seconds) { apply(f, params, arguments(given['ctor'])) }
            f = made.method(op['method'])
            params = f.parameters
          else
            f, params = target(op['path'])
          end
          first = once(args, seconds) { apply(f, params, args) }
          # The same call on the same objects once more: what the first one left in them shows only now.
          first[:timeout] ? first : first.merge(again: once(args, seconds) { apply(f, params, args) })
        rescue Stop then { timeout: true }
        rescue ScriptError, StandardError, SystemStackError => e then { ok: false, error: fault(e) }
        end
        write(row.merge(call: n, input: i))
      end
    end

    def shape(n, op, cls)
      arity = 0
      found = watch(op['turns'] || []) do |w|
        if op['inner']
          f = handout(op['path'], arguments(op['make'])).first.fetch(op['inner'])
        elsif cls
          make, params = target(op['path'])
          f = apply(make, params, op['ctor'] ? arguments(op['ctor']) : probes_for(params, w, 'c')).method(op['method'])
        else
          f, params = target(op['path'])
        end
        params = f.parameters if op['inner'] || cls
        arity = params.count { |k, _| %i[req opt key keyreq].include?(k) }
        settle(apply(f, params, probes_for(params, w, block: true)))
      end
      write({ call: n, input: 0, arity: arity }.merge(found))
    end

    def main
      write(work: WORK)
      self.said = StringIO.new
      $stdout = $stderr = said
      Object.send(:remove_const, :STDOUT)
      Object.const_set(:STDOUT, said)
      Object.send(:remove_const, :STDERR)
      Object.const_set(:STDERR, said)
      $stdin = StringIO.new
      ENV['TZ'] = 'UTC'
      $VERBOSE = nil
      self.stood_in = []
      self.handed = {}
      (JOB['roots'] || []).each { |d| $LOAD_PATH.unshift(File.join(ROOT, d)) }
      again
      Hold.install
      if JOB['file']
        begin
          load_file(JOB['file'])
        rescue SystemExit, ScriptError, StandardError => e
          return write(load: fault(e))
        end
      end
      write(stoodIn: stood_in.first(8)) unless stood_in.empty?
      write(loaded: true)
      Dir.chdir(WORK)
      n = 0
      while (line = IN.gets)
        begin
          reply(n, JSON.parse(line))
        rescue StandardError => e
          TROUBLE.puts(e.full_message) if ENV['WRKR_DEBUG']
          write(call: n, input: 0, ok: false, error: fault(e))
        end
        write(done: n)
        n += 1
      end
    end
  end

  class Stop < Exception; end # rubocop:disable Lint/InheritException
  ABSENT = Object.new.freeze # an argument that is not given

  # An object with the fields the code reads; one that is a function is called.
  class Given
    attr_reader :fields

    def initialize(fields) = @fields = fields

    def [](key) = @fields[key.to_s]

    def respond_to_missing?(name, _all = false) = @fields.key?(name.to_s)

    def method_missing(name, *args, **kw, &block)
      key = name.to_s
      return @fields[key.chomp('=')] = args[0] if key.end_with?('=') && key != '=='
      return super unless @fields.key?(key)
      v = @fields[key]
      v.is_a?(Proc) ? (kw.empty? ? v.call(*args, &block) : v.call(*args, **kw, &block)) : v
    end
  end

  # In place of a library that is not there: whatever is asked of it is another one.
  class StandIn < Module
    def self.===(other) = Kernel.instance_method(:class).bind_call(other) == StandIn rescue false

    def method_missing(_name, *_args) = StandIn.new
    def respond_to_missing?(*) = true
    def const_missing(_name) = const_set(_name, StandIn.new)
    def to_str = ''
    def to_s = ''
    def new(*) = StandIn.new
  end

  # ---- watching: what a method reads of its arguments. Each argument is a probe that notes what is asked of it. Where the
  # code decides (is it nil, is it more than 10, is it a Hash), the probe answers one way first and the other way in
  # another run, so every way through the code is watched on its own.

  class Watch
    attr_reader :root, :trace

    def initialize(turns)
      @root, @turns, @trace, @reads = {}, turns, [], 0
    end

    def choose(options)
      pick = @turns[@trace.size] || 0
      @trace << [pick, options]
      pick
    end

    def read
      @reads += 1
      raise 'shape: too many reads' if @reads > 4000
    end
  end

  module Watched
    TEXT = String.instance_methods(false).to_set
    LIST = (Array.instance_methods(false) | Enumerable.instance_methods(false)).to_set
    TABLE = Hash.instance_methods(false).to_set
    NUMBER = (Integer.instance_methods(false) | Float.instance_methods(false) | Comparable.instance_methods(false)).to_set
    COMPARES = { '<': '<', '<=': '<=', '>': '>', '>=': '>=' }.freeze
    KINDS = { String => :string, Symbol => :string, Integer => :number, Float => :number, Numeric => :number, Hash => :object, Array => :array, Enumerable => :array, Proc => :function }.freeze

    class << self
      def mark(n, kind, value = 1) = (n[:t] ||= {})[kind] = value

      def below(n, key) = (n[:k] ||= {})[key.to_s] ||= {}

      def simple?(v) = v.nil? || v == true || v == false || Integer === v || (Float === v && v.finite?) || String === v || Symbol === v

      # A yes or no about a value, and the condition it stands for; what was answered once stays the answer.
      def decide(n, w, op, value = nil)
        value = ":#{value}" if Symbol === value
        (n[:c] || []).each do |had, lit, yes|
          return yes if had == op && lit == value
          return lit == value if had == '==' && yes && op == '=='
        end
        yes = w.choose(2).zero?
        (n[:c] ||= []) << [op, value, yes]
        yes
      end

      # Something read of a probe: a probe, and in another run nothing.
      def child(n, w)
        (n[:c] || []).each { |op, _, yes| return yes ? nil : Probe.new(n, w) if op == 'none' }
        none = w.choose(2) == 1
        (n[:c] ||= []) << ['none', nil, none]
        none ? nil : Probe.new(n, w)
      end

      def block(n, w)
        lambda do |*_args|
          mark(n, :function)
          child(n[:r] ||= {}, w)
        end
      end

      def length(n, w)
        (n[:c] || []).each { |op, value, _| return value if op == 'len' }
        many = [1, 0, 2][w.choose(3)]
        (n[:c] ||= []) << ['len', many, true]
        many
      end

      def is?(n, w, cls)
        return false unless Class === cls || Module === cls
        return true if cls == Object || cls == BasicObject || cls == Kernel
        kind = KINDS[cls]
        known = (n[:t] || {}).keys & %i[string number object array function fields]
        return known.include?(kind) if known.any? && kind
        return false if known.any? && known != [:fields]
        yes = decide(n, w, 'is', cls.name.to_s)
        mark(n, kind || :is, kind ? 1 : cls.name.to_s) if yes
        yes
      end
    end
  end

  class Probe < BasicObject
    def self.===(other) = ::Kernel.instance_method(:class).bind_call(other) == ::Wrkr::Probe rescue true

    def initialize(n, w)
      @n, @w = n, w
    end

    def nil? = false
    def ! = false
    def class = ::Wrkr::Probe
    def respond_to?(*) = true
    def is_a?(cls) = ::Wrkr::Watched.is?(@n, @w, cls)
    alias kind_of? is_a?
    alias instance_of? is_a?
    def object_id = 1
    def hash = 1
    def eql?(other) = equal?(other)
    def frozen? = false
    def freeze = self
    def dup = self
    def clone(**) = self
    def itself = self
    def tap = (yield(self); self)
    def instance_variable_get(_name) = nil

    def ==(other)
      @w.read
      return equal?(other) if ::Wrkr::Probe === other
      return false unless ::Wrkr::Watched.simple?(other)
      ::Wrkr::Watched.mark(@n, ::Integer === other || ::Float === other ? :number : :string) unless other.nil? || other == true || other == false
      ::Wrkr::Watched.decide(@n, @w, '==', other)
    end

    def !=(other) = !(self == other)
    alias === ==

    def to_s = (::Wrkr::Watched.mark(@n, :string); 'x')
    alias to_str to_s
    alias inspect to_s
    def to_sym = (::Wrkr::Watched.mark(@n, :string); :x)
    def to_i = (::Wrkr::Watched.mark(@n, :number); 1)
    alias to_int to_i
    def to_f = (::Wrkr::Watched.mark(@n, :number); 1.0)
    def to_r = 1r
    def to_a = each_of
    alias to_ary to_a
    def to_h = (::Wrkr::Watched.mark(@n, :object); {})
    def to_hash = {}
    def to_proc = (me = self; ::Kernel.lambda { |*a| me.call(*a) })
    def coerce(other) = (::Wrkr::Watched.mark(@n, :number); [other, 1])

    def [](key, *more)
      @w.read
      ::Wrkr::Watched.mark(@n, ::String === key || ::Symbol === key ? :object : :array)
      return self if ::Range === key || !more.empty?
      ::String === key || ::Symbol === key ? ::Wrkr::Watched.child(::Wrkr::Watched.below(@n, ::Symbol === key ? ":#{key}" : key), @w) : ::Wrkr::Probe.new(@n[:e] ||= {}, @w)
    end

    def []=(key, _value)
      ::Wrkr::Watched.mark(@n, ::Integer === key ? :array : :object)
    end

    def call(*args, **_kw, &block)
      @w.read
      ::Wrkr::Watched.mark(@n, :function)
      hand(args + [block])
      ::Wrkr::Watched.child(@n[:r] ||= {}, @w)
    end

    def each_of
      ::Wrkr::Watched.mark(@n, :array)
      ::Array.new(::Wrkr::Watched.length(@n, @w)) { ::Wrkr::Probe.new(@n[:e] ||= {}, @w) }
    end

    # What it is handed is called back, so that what that code reads shows too.
    def hand(all)
      all.each { |f| f.call(*::Array.new([f.arity, 0].max) { ::Wrkr::Probe.new({}, @w) }) if ::Proc === f }
    rescue ::StandardError
      nil
    end

    def method_missing(name, *args, **kw, &block)
      @w.read
      see, known = ::Wrkr::Watched, @n[:t] || {}
      if see::COMPARES.key?(name) && see.simple?(args[0])
        see.mark(@n, ::String === args[0] ? :string : :number)
        return see.decide(@n, @w, name.to_s, args[0])
      end
      return name == :!~ if %i[=~ !~].include?(name) && !see.mark(@n, :string)
      # (Read as a field unless only texts, lists, tables or numbers have a method of that name.)
      kinds = { string: see::TEXT, array: see::LIST, object: see::TABLE, number: see::NUMBER }.select { |_, all| all.include?(name) }.keys
      kinds = kinds.select { |k| known[k] } if kinds.any? { |k| known[k] }
      kind = known[:fields] ? nil : kinds.include?(:array) && block ? :array : kinds.include?(:object) && ::Symbol === args[0] ? :object : kinds.first
      case kind
      when :string
        see.mark(@n, :string)
        return see.decide(@n, @w, name == :start_with? ? 'starts' : 'ends', args[0]) if %i[start_with? end_with?].include?(name) && ::String === args[0]
        return see.decide(@n, @w, 'has', args[0]) if name == :include? && ::String === args[0]
        return see.length(@n, @w).zero? if name == :empty?
        ::String.instance_method(name).bind_call(+'x', *args, **kw, &block)
      when :number
        see.mark(@n, :number)
        1.public_send(name, *args.map { |a| ::Wrkr::Probe === a ? 1 : a }, &block)
      when :object
        see.mark(@n, :object)
        if %i[fetch dig delete key? has_key? include?].include?(name) && (::Symbol === args[0] || ::String === args[0])
          key = ::Symbol === args[0] ? ":#{args[0]}" : args[0]
          return see.decide(@n, @w, 'has', key) && (see.below(@n, key); true) if name.to_s.end_with?('?')
          got = see.child(see.below(@n, key), @w)
          return got.nil? ? (args[1] || (block && block.call(args[0]))) : args.size > 1 && name == :dig ? got.dig(*args.drop(1)) : got
        end
        return see.length(@n, @w).zero? if name == :empty?
        (@n[:k] || {}).to_h { |k, v| [k.start_with?(':') ? k[1..].to_sym : k, ::Wrkr::Probe.new(v, @w)] }.public_send(name, *args, &block)
      when :array
        see.mark(@n, :array)
        return see.decide(@n, @w, 'has', args[0]) if name == :include? && see.simple?(args[0])
        each_of.public_send(name, *args, **kw, &block)
      else
        see.mark(@n, :fields)
        return self if name.to_s.end_with?('=')
        inner = see.below(@n, name)
        if !args.empty? || !kw.empty? || block
          see.mark(inner, :function)
          hand(args + [block])
          return see.child(inner[:r] ||= {}, @w)
        end
        name.to_s.end_with?('?') ? (see.mark(inner, :boolean); see.decide(inner, @w, 'truth')) : see.child(inner, @w)
      end
    end

    def respond_to_missing?(*) = true
  end

  # ---- the clock, chance, files, programs and the network, held

  module Hold
    WRITES = /[wa+]/.freeze

    def self.install
      at = -> { Wrkr.clock }
      Time.singleton_class.prepend(Module.new { define_method(:now) { |**kw| Time.at(at.call, **kw) }; define_method(:new) { |*a, **kw| a.empty? ? Time.at(at.call) : super(*a, **kw) } })
      Date.singleton_class.prepend(Module.new { define_method(:today) { |*| Time.at(at.call).to_date } })
      DateTime.singleton_class.prepend(Module.new { define_method(:now) { |*| Time.at(at.call).to_datetime } })
      Process.singleton_class.prepend(Module.new { define_method(:clock_gettime) { |id = nil, unit = :float_second| t = at.call - START + 1000; unit.to_s.start_with?('milli') ? t * 1000 : unit.to_s.start_with?('nano') ? t * 1_000_000_000 : unit.to_s.start_with?('micro') ? t * 1_000_000 : unit.to_s.start_with?('float') ? t.to_f : t } })
      kernel = Module.new do
        define_method(:sleep) { |s = 0| Wrkr.note('sleep', [s]); Wrkr.clock += s; s.to_i }
        %i[system spawn exec `].each { |name| define_method(name) { |*args| Wrkr.program(args) } }
        define_method(:open) { |path, *a, **kw, &b| Wrkr.program([path]) if path.to_s.start_with?('|'); File.exist?(path.to_s) || path.respond_to?(:open) ? super(path, *a, **kw, &b) : File.open(path, *a, **kw, &b) }
        define_method(:require) do |name|
          super(name)
        rescue LoadError => e
          raise unless e.path == name.to_s && caller_locations(1, 3).any? { |l| l.absolute_path.to_s.start_with?(ROOT) }
          Wrkr.stood_in << name.to_s
          false
        end
      end
      Object.prepend(kernel)
      Kernel.singleton_class.prepend(kernel)
      Process.singleton_class.prepend(Module.new { define_method(:spawn) { |*a| Wrkr.program(a) }; define_method(:kill) { |*| raise Errno::EPERM } })
      IO.singleton_class.prepend(Module.new { define_method(:popen) { |*a, **_| Wrkr.program(a.reject { |x| x.is_a?(Hash) }) } })
      SecureRandom.singleton_class.prepend(Module.new { define_method(:gen_random) { |n| Wrkr.dice.bytes(n) }; define_method(:bytes) { |n| Wrkr.dice.bytes(n) } })
      Random.singleton_class.prepend(Module.new { define_method(:new) { |*a| a.empty? ? super(Wrkr.dice.rand(1 << 62)) : super(*a) }; define_method(:urandom) { |n| Wrkr.dice.bytes(n) } })
      changed = Module.new do
        define_method(:open) { |path, mode = 'r', *a, **kw, &b| Wrkr.may(path) if !path.is_a?(Integer) && (mode.is_a?(Integer) ? (mode & (File::WRONLY | File::RDWR | File::CREAT)) != 0 : WRITES.match?((kw[:mode] || mode).to_s)); super(path, mode, *a, **kw, &b) }
        define_method(:new) { |path, mode = 'r', *a, **kw, &b| Wrkr.may(path) if !path.is_a?(Integer) && (mode.is_a?(Integer) ? (mode & (File::WRONLY | File::RDWR | File::CREAT)) != 0 : WRITES.match?((kw[:mode] || mode).to_s)); super(path, mode, *a, **kw, &b) }
        %i[write binwrite truncate mkfifo].each { |name| define_method(name) { |path, *a, **kw| Wrkr.may(path); super(path, *a, **kw) } }
        %i[delete unlink].each { |name| define_method(name) { |*paths| paths.each { |p| Wrkr.may(p) }; super(*paths) } }
        %i[rename].each { |name| define_method(name) { |a, b| Wrkr.may(a); Wrkr.may(b); super(a, b) } }
        %i[symlink link].each { |name| define_method(name) { |a, b| Wrkr.may(b); super(a, b) } }
        %i[chmod chown utime].each { |name| define_method(name) { |*a| a.grep(String).each { |p| Wrkr.may(p) }; super(*a) } }
      end
      File.singleton_class.prepend(changed)
      IO.singleton_class.prepend(Module.new { %i[write binwrite].each { |name| define_method(name) { |path, *a, **kw| Wrkr.may(path); super(path, *a, **kw) } } })
      Dir.singleton_class.prepend(Module.new { %i[mkdir rmdir delete unlink].each { |name| define_method(name) { |path, *a| Wrkr.may(path); super(path, *a) } } })
      TCPSocket.singleton_class.prepend(Module.new { %i[new open].each { |name| define_method(name) { |host = nil, port = nil, *a, **kw, &b| Wrkr.leave(host, port); super(host, port, *a, **kw, &b) } } })
      Socket.singleton_class.prepend(Module.new { define_method(:tcp) { |host, port, *a, **kw, &b| Wrkr.leave(host, port); super(host, port, *a, **kw, &b) } })
      Addrinfo.singleton_class.prepend(Module.new { define_method(:getaddrinfo) { |host = nil, port = nil, *a, **kw| Wrkr.leave(host, port); super(host, port, *a, **kw) } })
      # `case x when Hash`, asked of a probe by the project's code (to this file a probe is a probe).
      Module.prepend(Module.new { define_method(:===) { |other| !Wrkr::Probe.===(other) || Wrkr::Probe.equal?(self) ? super(other) : caller_locations(1, 1).first.path != __FILE__ && other.is_a?(self) } })
      # A constant nobody has: the file of the project it is named after, as frameworks load it; else, where a library was not there, a stand-in.
      Object.singleton_class.prepend(Module.new do
        define_method(:const_missing) do |name|
          file = "#{name.to_s.gsub(/([a-z\d])([A-Z])/, '\1_\2').downcase}.rb"
          found = (JOB['roots'] || []).map { |d| File.join(ROOT, d, file) }.find { |f| File.exist?(f) }
          if found && Kernel.require(found) && Object.const_defined?(name, false)
            Object.const_get(name)
          elsif !Wrkr.stood_in.empty?
            Object.const_set(name, StandIn.new)
          else
            super(name)
          end
        end
      end)
    end
  end
end

begin
  Wrkr.main
rescue Exception => e # rubocop:disable Lint/RescueException
  Wrkr::TROUBLE.puts(e.full_message) if ENV['WRKR_DEBUG']
ensure
  begin
    Dir.chdir(Wrkr::TEMP)
    FileUtils.rm_rf(Wrkr::WORK)
  ensure
    Process.exit!(0)
  end
end
