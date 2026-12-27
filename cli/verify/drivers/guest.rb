# frozen_string_literal: false

# The Ruby guest of the call protocol (guests.js says what it is asked and what it answers).
#
# It loads one file of a checked-out tree, watches what its methods read, gives them functions, calls them, and writes
# what came back. It decides nothing: which inputs, which sequences and what a difference means is worked out in
# JavaScript. The clock moves on by the same each time it is read, chance is seeded, files are written only in the temp folder, no connection leaves
# this machine and no program starts. A library that is not there is replaced by a stand-in.
#
# A symbol is written as a text that begins with a colon (":paid"), as a key of a hash too.
# Standard library only, Ruby 3.0 or later.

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
require 'digest'
require 'bigdecimal' rescue nil

# An object that has no printed form of its own is printed by its name and what it holds, not by where in memory it is;
# an error without the lines it came through, as those move with every change of a file.
module Kernel
  def to_s = "#<#{Kernel.instance_method(:class).bind_call(self)}>"

  def inspect
    held = Kernel.instance_method(:instance_variables).bind_call(self)
    inside = Thread.current[:wrkr_inspected] ||= {}.compare_by_identity
    return to_s if held.empty?
    return "#<#{Kernel.instance_method(:class).bind_call(self)} ...>" if inside[self]
    inside[self] = true
    begin
      "#<#{Kernel.instance_method(:class).bind_call(self)} #{held.map { |i| "#{i}=#{instance_variable_get(i).inspect}" }.join(', ')}>"
    ensure
      inside.delete(self)
    end
  end
end

class Exception
  alias wrkr_full_message full_message
  def full_message(**) = "#{message} (#{self.class})"
  def backtrace = []
end

module Wrkr
  IN = $stdin.dup
  OUT = $stdout.dup
  OUT.sync = true
  TROUBLE = $stderr.dup
  JOB = JSON.parse(IN.gets)
  # An answer goes on a line of its own, behind the key the guest was given. The code that is called does not get that.
  key = JOB.delete('key')
  define_singleton_method(:send_line) { |line| OUT.write("\n#{key} #{line}\n") }
  ROOT = File.realpath(JOB['root'])
  TEMP = File.realpath(Dir.tmpdir)
  WORK = File.realpath(Dir.mktmpdir('wrkr-calls-'))
  START = Rational(JOB['clock']['at'], 1000)
  STEP = Rational(JOB['clock']['step'], 1_000_000)
  SEED = JOB['seed']
  REAL_CLOCK = Process.method(:clock_gettime)

  MOST = JOB['most']
  AS_MUCH = { 'parts' => 50_000, 'letters' => 1_000_000 }.freeze # as much of one thing as is looked at after each call
  MOST_ASKED = 5000
  YIELDS = 300

  class Refused < StandardError; end
  class TooLarge < StandardError; end

  # What an iterator gave when it was gone through; `ended`: all of it.
  Yielded = Struct.new(:all, :ended)
  # A function the code was given: nothing in it is unknown.
  GIVEN = ObjectSpace::WeakMap.new

  # The parts of one value, in the order they are met; one that stands in several places is there once. Variables without a
  # reader stand aside (`kept`): what is not the same there is no difference, and is not the same. `whole`: they are told
  # among the others.
  class Parts
    attr_reader :kept

    def initialize(whole)
      @whole = whole
      @kept = []
      @things = []
      @at = {}.compare_by_identity
      @letters = 0
    end

    def all
      out = []
      i = 0
      while i < @things.size
        raise TooLarge if @things.size > Wrkr.most['parts'] || @letters > Wrkr.most['letters']
        out << begin
          hidden(@things[i]).each { |n| @kept << [i, n, @things[i].instance_variable_get("@#{n}")] }
          written(@things[i])
        rescue TooLarge
          raise
        rescue StandardError, SystemStackError
          { '$' => @things[i].class.name.to_s, unread: true }
        end
        i += 1
      end
      out
    end

    def part(v)
      return { '$' => 'stand-in' } if StandIn === v
      return { '$' => 'probe' } if Probe === v
      case v
      when nil, true, false then v
      when Integer then v.abs <= 2**53 ? v : { '$' => 'bigint', v: v.to_s }
      # (2.0 is not 2, and JSON does not tell them apart.)
      when Float then !v.finite? || v.to_s == '-0.0' ? { '$' => v.to_s } : v == v.floor && v.abs <= 2**53 ? { '$' => 'float', v: v } : v
      when String then text(v)
      when Symbol then ":#{v}"
      else
        n = @at[v] ||= (@things << v).size - 1
        { '$n' => n }
      end
    end

    # A text; one that begins like a symbol says that it is a text, one that is none is told by its bytes.
    def text(s)
      @letters += s.size
      t = s.encoding == Encoding::BINARY ? s.dup.force_encoding('UTF-8') : s.encode('UTF-8')
      return bytes(s) unless t.valid_encoding?
      t.start_with?(':') ? { '$' => 'text', v: t } : t
    rescue EncodingError
      bytes(s)
    end

    def bytes(s) = { '$' => 'bytes', v: [s].pack('m0') }

    # Fields by their names; in pairs when a key is no name, or looks like a mark of this protocol.
    def named(pairs)
      plain = pairs.all? { |k, _| k.is_a?(Symbol) || k.is_a?(String) && k.valid_encoding? && !k.start_with?('$', ':') }
      plain ? pairs.to_h { |k, x| [k.is_a?(Symbol) ? ":#{k}" : k, part(x)] } : pairs.map { |k, x| [part(k), part(x)] }
    end

    def each(all)
      raise TooLarge if all.size > Wrkr.most['parts']
      all.map { |x| part(x) }
    end

    def written(v)
      name = v.class.name.to_s
      case v
      when Array then each(v)
      when Given then named(v.fields.sort)
      when Hash
        fields = named(v.to_a)
        fields.is_a?(Array) ? { '$' => 'Map', v: fields } : fields
      when Set then { '$' => 'Set', v: each(sorted(v.to_a)) }
      when Yielded then { '$' => 'iterator', v: each(v.all) }.merge(v.ended ? {} : { rest: Wrkr.cut("what an iterator gives after the first #{v.all.size}") })
      when Proc, Method, UnboundMethod then { '$' => 'function', name: v.is_a?(Proc) ? '' : v.name.to_s }.merge(GIVEN[v] ? {} : { unread: true })
      when Module then { '$' => 'class', name: v.name.to_s }
      when Range then { '$' => 'Range', v: [part(v.begin), part(v.end), v.exclude_end?] }
      when Exception
        more = Wrkr.error_fields(v)
        { '$' => 'Error', name: name, message: part(v.message.to_s) }.merge(more.empty? ? {} : { with: named(more.to_a) })
      when Time then { '$' => 'Date', v: v.getutc.iso8601(9) }
      when Date then { '$' => 'Date', v: v.iso8601 }
      when Regexp then { '$' => 'RegExp', v: v.inspect }
      when Enumerator then { '$' => 'iterator', unread: true }
      when Struct then { '$' => name, v: named(v.each_pair.map { |k, x| [k.to_s, x] }) }
      else shown(v, name)
      end
    end

    def held(v) = v.instance_variables.sort.map { |i| i.to_s.delete('@') }
    def reader?(v, n) = v.respond_to?(n) && v.method(n).arity.zero?

    # The variables of an object that `written` says nothing of. (A set is told by its entries.)
    def hidden(v)
      case v
      when Given, Set, Module then []
      when Array, Hash, Struct, Range, Regexp, Time, Date then @whole ? [] : held(v)
      else @whole ? [] : held(v).reject { |n| reader?(v, n) }
      end
    end

    # An object by what it shows: its variables that it has a reader for, or else its text.
    def shown(v, name)
      fields = held(v).select { |n| @whole || reader?(v, n) }
      return { '$' => name, v: named(fields.map { |n| [n, v.instance_variable_get("@#{n}")] }) } unless fields.empty?
      return { '$' => name, v: part(v.to_s) } if v.class.instance_method(:to_s).owner != Kernel
      built_in?(v.class) ? { '$' => name, unread: true } : { '$' => name, v: {} }
    end

    # A class of Ruby itself, written in C: what its objects hold is not in variables.
    def built_in?(c) = c != Object && c.name && Object.const_source_location(c.name) == []

    # The entries of a set, which are the same in any order, always in one: by what they are.
    def sorted(all)
      # (A set in a set in a set: from there on as they come, or one that holds itself would never end.)
      return all if (@@sorting ||= 0) > 2
      @@sorting += 1
      begin
        all.sort_by { |x| JSON.generate(Wrkr.ser(x)) }
      ensure
        @@sorting -= 1
      end
    end
  end

  class << self
    attr_accessor :most, :lacking, :waited, :dialled, :given_away, :at_load, :begun, :fails, :clock, :asked, :handed, :watching, :reading, :said, :dice, :stood_in

    # A mark (marks.js) was passed.
    def ran(n, value = nil)
      (@ran ||= {})[n] = true
      value
    end

    # Another one: passed when there is a value.
    def there(n, value) = value.nil? ? nil : ran(n, value)

    def write(row)
      row = row.merge(ran: @ran.keys) if (row.key?(:input) || row.key?(:loaded)) && @ran && !@ran.empty?
      @ran = nil
      row = row.merge(lacks: lacking.uniq.map { |x| cut(x) }) if row.key?(:input) && !lacking.empty?
      self.lacking = [] if row.key?(:input) || row.key?(:loaded)
      send_line(JSON.generate(row))
    end

    # What the clock says, and that moves it on.
    def now = self.clock += STEP

    def again
      self.clock = @begins || START
      self.asked = []
      self.waited = 0
      self.dialled = []
      self.given_away = []
      self.begun = []
      self.fails = []
      self.dice = Random.new(SEED)
      Kernel.srand(SEED)
    end

    def note(name, args)
      return if watching || reading || asked.size > MOST_ASKED
      asked << (asked.size < MOST_ASKED ? { call: name, with: args.map { |a| ser(a) } } : cut("what it asked after the first #{MOST_ASKED} questions"))
    end

    # ---- what the code may not do

    # Something is refused: what comes after that, no answer can have (`kept`, in words). Said where it happens among what was asked.
    # (The errors that stand for it are kept while the file is loaded.)
    def held(error, kept)
      unless watching || reading
        asked << { refused: kept }
        send_line(JSON.generate({ refused: kept })) unless lacking.include?(kept)
        lacking << kept
      end
      (@held ||= []) << error unless @loaded
      error
    end

    # What the loading was kept from, and whether that is what ended it.
    def held_in_loading(error = nil)
      said = (@held ||= []).map(&:message)
      error = error.cause while error && @held.none? { |h| h.equal?(error) }
      error ? said + ['the end of the loading'] : said
    end

    def inside?(path)
      at = File.expand_path(path.respond_to?(:to_path) ? path.to_path : path.to_s, WORK)
      return true if at == File::NULL
      up = File.dirname(at)
      up = File.dirname(up) until File.exist?(up)
      real = File.realpath(up)
      real == TEMP || real.start_with?("#{TEMP}/")
    end

    # Refused outside the temp folder; what was to be written there is noted with it, unless it was to be written bit by bit.
    def may(path, what = 'write to', *with)
      return if inside?(path)
      note(what, [path.to_s, *with])
      raise held(Errno::EACCES.new("#{path} (the wrkr lets called code write only in its temp folder)"), 'what was to be written outside the temp folder')
    end

    # A port that this program itself was given: that is another one each time.
    def own?(port) = (@listening ||= []).any? { |s| !s.closed? && s.addr[1] == port.to_i }
    def listens(server) = (@listening ||= []) << server

    def far?(host) = ![nil, '', 'localhost', '127.0.0.1', '::1', '0.0.0.0'].include?(host)

    # Where a socket is told to go: the address that Ruby has for it, or its packed form.
    def place(to)
      at = to.is_a?(Addrinfo) ? to : Addrinfo.new(to)
      at.ip? ? [at.ip_address, at.ip_port] : [nil, at.inspect_sockaddr]
    end

    # What goes through a connection is only known of a request.
    def leave(host, port)
      dialled << [host.to_s, port] unless watching || own?(port)
      return unless far?(host)
      note('connect', [host.to_s, port])
      raise held(Errno::ECONNREFUSED.new('no network while the wrkr calls code'), "what comes after a connection to #{host}, which is refused here")
    end

    # A request is noted whole: where to, how, its headers, and what is in it.
    def requests(http, req, body)
      port = own?(http.port) ? 'its own port' : http.port
      whole = req.body_stream.nil? && req.instance_variable_get(:@body_data).nil?
      note('request', [req.method, "#{http.address}:#{port}", req.path, req.to_hash, body || req.body])
      yield
    ensure
      dialled.reject! { |host, _| host == http.address } if whole
    end

    def program(args)
      note('start a program', args.reject { |a| a.is_a?(Hash) })
      raise held(Errno::ENOENT.new('the wrkr starts no program for called code'), 'what comes after a program, which is not started here')
    end

    # ---- what came back

    def clean(text) = text.dup.force_encoding('UTF-8').scrub

    # What takes the place of something that is not told whole: never the same as anything.
    def cut(why) = { '$' => 'more', why: why, unread: true }

    # A value is written whole, as a list of its parts, each once (value.js says how it reads).
    def ser(v, whole = false)
      parts = Parts.new(whole)
      first = parts.part(v)
      return first unless first.is_a?(Hash)
      return { '$all' => [first] } unless first.key?('$n')
      was, self.reading = reading, true
      begin
        all = parts.all
        { '$all' => all }.merge(parts.kept.empty? ? {} : { aside: { private: ser(parts.kept, true) } })
      rescue TooLarge
        { '$all' => [cut('a value too large to be written down')] }
      ensure
        self.reading = was
      end
    end

    # ---- what a call leaves in the world: what the project's modules hold, and what the whole program shares

    # (Installed libraries may stand inside the project.)
    def ours?(file) = file.is_a?(String) && file.start_with?("#{ROOT}/") && Gem.path.none? { |g| file.start_with?("#{g}/") }

    # What a stand-in is given: only the library would know what to do with it.
    def hands(to, args) = (given_away << JSON.generate([to, args.map { |a| ser(a) }]) unless watching || reading)

    # [name, value, is it the file's own affair?, its file] of each constant and variable of the project's modules.
    def held_by_modules(within = Object, prefix = '', seen = {}.compare_by_identity)
      within.constants(false).sort.flat_map do |name|
        next [] if within.autoload?(name)
        file = within.const_source_location(name)&.first
        next [] unless ours?(file)
        v = within.const_get(name)
        next [] if StandIn === v
        at = "#{file.delete_prefix("#{ROOT}/")}: #{prefix}"
        next [["#{at}#{name}", v, false, file]] unless v.is_a?(Module)
        next [] if seen[v]
        seen[v] = true
        own = v.instance_variables.sort.map { |i| ["#{at}#{name}.#{i.to_s.delete('@')}", v.instance_variable_get(i), !v.respond_to?(i.to_s.delete('@')), file] }
        all = v.class_variables(false).sort.map { |i| ["#{at}#{name}.#{i}", v.class_variable_get(i), !v.respond_to?(i.to_s.delete('@')), file] }
        own + all + held_by_modules(v, "#{prefix}#{name}::", seen)
      end
    end

    # (Ruby's own global variables say what just happened, not what is held.)
    GLOBALS = global_variables
    NOTHING = ['null', nil, 'null'].freeze

    def held_now
      main = TOPLEVEL_BINDING.receiver
      held_by_modules +
        main.instance_variables.sort.map { |i| ["the top of the program: #{i}", main.instance_variable_get(i), true, nil] } +
        (global_variables - GLOBALS).sort.map { |g| [g.to_s, eval(g.to_s), false, nil] } + # rubocop:disable Security/Eval, Style/EvalWithLocation
        ENV.to_h.reject { |k, v| @env[k] == v }.map { |k, v| ["ENV.#{k}", v, false, nil] } +
        (@env.keys - ENV.keys).map { |k| ["ENV.#{k}", nil, false, nil] }
    end

    # [as it is written, the thing itself where that says little].
    def as_held(name, v)
      self.most, was = AS_MUCH, most
      told = ser(v)
      first = told.is_a?(Hash) ? told['$all'][0] : nil
      first = nil unless first.is_a?(Hash)
      lacking << "what #{name} holds, which is too much to be looked at after each call" if first&.key?(:why)
      [JSON.generate(told.is_a?(Hash) ? told['$all'] : told), first&.key?(:unread) ? v : nil, JSON.generate(told.is_a?(Hash) ? told[:aside] : nil)]
    ensure
      self.most = was
    end

    # What is not as it was when this was last asked: [{ name => value } of what others can see, and of what a file keeps to itself].
    def changed_world
      was, self.reading = reading, true
      now, out = {}, [{}, {}]
      held_now.each do |name, v, own, _|
        now[name] = as_held(name, v)
        had = @world[name] || NOTHING
        seen = had[0] == now[name][0] && had[1].equal?(now[name][1])
        out[own || seen ? 1 : 0][name] = v unless seen && had[2] == now[name][2]
      end
      (@world.keys - now.keys).each { |name| out[0][name] = nil }
      @world = now
      out
    ensure
      self.reading = was
    end

    # What a file holds when it is loaded is no doing of the one that asked for it. (Of the file that is called, it is what is compared.)
    def loaded(file)
      return unless ours?(file) && file != @called
      was, self.reading = reading, true
      held_by_modules.each { |name, v, _, at| @world[name] ||= as_held(name, v) if at == file }
    ensure
      self.reading = was
    end

    def world_effects
      open, kept = changed_world
      given = at_load + given_away
      aside = {}
      aside[:kept] = ser(kept, true) unless kept.empty?
      aside[:handed] = Digest::SHA1.hexdigest(given.join("\n")) unless given.empty?
      aside[:waited] = format('%.6f', waited) if waited.positive?
      { world: open.transform_values { |v| ser(v) }, beside: { '$all' => [''], aside: aside } }
    end

    # What others can see after the loading; something long by how it begins and a mark of the whole.
    def left
      self.at_load = given_away
      changed_world.first.transform_values do |v|
        told = ser(v)
        text = JSON.generate(told)
        text.size <= 10_000 ? told : { '$' => 'more', v: text[0, 200], n: text.size - 200, mark: Digest::SHA1.hexdigest(text) }
      end
    end

    # An answer written down: what that takes is not the code's time.
    def read(value)
      bounded(30) { ser(value) }
    rescue Stop
      { '$all' => [cut('a value that takes too long to be read')] }
    end

    # What an error carries beside its message: what it has a reader for, and its cause.
    def error_fields(e)
      own = e.instance_variables.map { |i| i.to_s.delete('@') }.sort
      more = own.to_h { |n| [n, e.instance_variable_get("@#{n}")] }
      more['cause'] = e.cause if e.cause
      more
    end

    def fault(e)
      more = error_fields(e)
      { name: e.class.name, message: clean(e.message.to_s) }.merge(more.empty? ? {} : { with: ser(more) })
    end

    # ---- what the code is given

    def given(spec)
      name, answers, used = spec['$f'], spec['a'] || [], 0
      fn = lambda do |*args, **kw, &block|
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
      GIVEN[fn] = fn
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
      return v unless v.is_a?(Enumerator)
      all = v.first(YIELDS + 1)
      Yielded.new(all.first(YIELDS), all.size <= YIELDS)
    end

    def bounded(seconds, &block) = Timeout.timeout(seconds, Stop, &block)

    # ---- one call

    # A thread that a call does not wait for is part of what it does. All of them get this long; then they are said to go on.
    LATER = 0.25

    # What ended the wait, when something still goes on.
    def afterwards
      till = Process.clock_gettime(Process::CLOCK_MONOTONIC, held: false) + LATER
      goes_on = nil
      while (t = begun.shift)
        begin
          next if t.join([till - Process.clock_gettime(Process::CLOCK_MONOTONIC, held: false), 0].max)
          goes_on = 'time'
          t.kill
        rescue Exception => e
          fails << fault(e)
        end
      end
      goes_on
    end

    # The threads of this call from here on. (The first call with a limit begins one of Ruby's own.)
    def from_here
      self.begun = []
      self.fails = []
      yield
    end

    def files
      size = 0
      Dir.glob('**/*', File::FNM_DOTMATCH, base: WORK).reject { |f| f.end_with?('.') && File.basename(f) =~ /\A\.\.?\z/ }.sort.to_h do |f|
        full = File.join(WORK, f)
        next ["#{f}/", 'folder'] if File.directory?(full)
        next [f, cut('files too large to be compared')] if (size += File.size(full)) > MOST['letters']
        b = File.binread(full).force_encoding('UTF-8')
        [f, b.include?("\0") || !b.valid_encoding? ? { '$' => 'bytes', size: b.bytesize, v: [b].pack('m0') } : b]
      end
    end

    def once(args, seconds, effects: true)
      again
      said.truncate(0)
      said.rewind
      answer = nil
      row = begin
        answer = bounded(seconds) { from_here { settle(yield) } }
        { ok: true, value: read(answer) }
      rescue Stop then { timeout: true }
      rescue SystemExit, NoMemoryError, ScriptError, StandardError, SystemStackError => e then { ok: false, error: fault(e) }
      rescue UncaughtThrowError => e then { ok: false, error: fault(e) }
      end
      if effects && !row[:timeout]
        some = !begun.empty?
        goes_on = afterwards
        now = read(answer) if some && row[:ok]
        left = files
        row[:effects] = { args: args.map { |a| ser(a.equal?(ABSENT) ? nil : a) } }
        row[:effects][:goesOn] = goes_on if goes_on
        row[:effects][:fails] = fails unless fails.empty?
        row[:effects][:after] = now if now && now != row[:value]
        row[:effects][:calls] = asked unless asked.empty?
        row[:effects][:files] = left unless left.empty?
        row[:effects].merge!(world_effects)
      end
      lacking.concat(dialled.map { |host, port| "what was to be sent to #{host}:#{port}" })
      text = clean(said.string)
      return row.merge(rest: cut('what it printed is too long to be compared')) if text.size > MOST['letters']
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
        bounded(1.5) { from_here { yield w } }
      rescue Stop, SystemExit, ScriptError, StandardError, SystemStackError, UncaughtThrowError
        nil # (what it read so far counts)
      end
      afterwards # (what it reads later counts too)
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

    # The files with marks are read with them.
    def read_with_marks
      texts = (JOB['marked'] || {}).transform_keys { |p| File.realpath(File.join(ROOT, p)) }
      return if texts.empty?
      RubyVM::InstructionSequence.define_singleton_method(:load_iseq) { |path| (text = texts[path]) && RubyVM::InstructionSequence.compile(text, path, path) }
    end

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
      own = answer.is_a?(Proc) || answer.is_a?(Method) ? { '()' => answer } : answer.is_a?(Hash) ? answer.select { |_, v| v.is_a?(Proc) }.transform_keys { |k| k.is_a?(Symbol) ? ":#{k}" : k.to_s } : {}
      [own.merge(handed), -> { [ser(answer), args.map { |a| ser(a.equal?(ABSENT) ? nil : a) }] }]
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
        row.merge!(ok: true, value: read(bounded(1) { from_here { settle(apply(f, f.parameters, args)) } }))
      rescue Stop then row[:timeout] = true
      rescue SystemExit, ScriptError, StandardError, SystemStackError => e then row[:error] = fault(e)
      end
      goes_on = afterwards unless row[:timeout]
      row[:goesOn] = goes_on if goes_on
      row[:fails] = fails unless fails.empty?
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
      self.most = MOST
      self.lacking = []
      self.at_load = []
      @env = ENV.to_h
      @world = {}
      @called = File.realpath(File.join(ROOT, JOB['file'])) if JOB['file'] && File.exist?(File.join(ROOT, JOB['file']))
      read_with_marks
      (JOB['roots'] || []).each { |d| $LOAD_PATH.unshift(File.join(ROOT, d)) }
      again
      Hold.install
      if JOB['file']
        begin
          load_file(JOB['file'])
        rescue SystemExit, ScriptError, StandardError => e
          return write(load: fault(e), held: held_in_loading(e))
        end
      end
      write(stoodIn: stood_in.first(8)) unless stood_in.empty?
      write(loaded: true, held: held_in_loading, left: left)
      @loaded = true
      @begins = clock.ceil(3) # (on a whole millisecond: how much of one the loading took says nothing)
      Dir.chdir(WORK)
      n = 0
      while (line = IN.gets)
        begin
          reply(n, JSON.parse(line))
        rescue StandardError => e
          TROUBLE.puts(e.wrkr_full_message) if ENV['WRKR_DEBUG']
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

    # (`initialize` of a module takes nothing.)
    def self.of(name) = new.tap { |s| s.instance_variable_set(:@wrkr_name, name) }

    def wrkr_takes(name, args)
      Wrkr.hands("#{@wrkr_name}.#{name}", args)
      StandIn.of("#{@wrkr_name}.#{name}")
    end

    def method_missing(name, *args, **kw) = wrkr_takes(name, kw.empty? ? args : [*args, kw])
    def respond_to_missing?(*) = true
    def const_missing(name) = const_set(name, StandIn.of("#{@wrkr_name}::#{name}"))
    def to_str = ''
    def to_s = ''
    def new(*args, **kw) = wrkr_takes(:new, kw.empty? ? args : [*args, kw])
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
    # Was a file loaded just now, and not before?
    def self.loaded(fresh)
      Wrkr.loaded($LOADED_FEATURES.last) if fresh
      requests if fresh
      fresh
    end

    # Each request, as soon as Ruby's own library for them is there.
    def self.requests
      return if @requests || !Object.const_defined?(:Net, false) || !Net.const_defined?(:HTTP, false) || !Net::HTTP.method_defined?(:request)
      @requests = true
      Net::HTTP.prepend(Module.new do
        # (Where nothing may go, the request itself is refused, once it is noted.)
        define_method(:connect) { super() unless Wrkr.far?(address) }
        # (One that is not connected yet connects, and asks itself again.)
        define_method(:request) do |req, body = nil, &b|
          next super(req, body, &b) if @wrkr_asked
          @wrkr_asked = true
          begin
            Wrkr.requests(self, req, body) { Wrkr.far?(address) ? Wrkr.leave(address, port) : super(req, body, &b) }
          ensure
            @wrkr_asked = false
          end
        end
      end)
    end

    WRITES = /[wa+]/.freeze

    def self.install
      at = -> { Wrkr.now }
      Time.singleton_class.prepend(Module.new { define_method(:now) { |**kw| Time.at(at.call, **kw) }; define_method(:new) { |*a, **kw| a.empty? ? Time.at(at.call) : super(*a, **kw) } })
      Date.singleton_class.prepend(Module.new { define_method(:today) { |*| Time.at(at.call).to_date } })
      DateTime.singleton_class.prepend(Module.new { define_method(:now) { |*| Time.at(at.call).to_datetime } })
      parts = { 'second' => 1, 'millisecond' => 1000, 'microsecond' => 1_000_000, 'nanosecond' => 1_000_000_000 }
      Process.singleton_class.prepend(Module.new do
        define_method(:clock_gettime) do |id = nil, unit = :float_second, held: true|
          next super(id, unit) unless held
          # (Every other clock counts from some start of its own.)
          t = (at.call - (id == Process::CLOCK_REALTIME ? 0 : START - 1000)) * parts.fetch(unit.to_s.delete_prefix('float_'))
          unit.to_s.start_with?('float_') ? t.to_f : t.floor
        end
      end)
      real = Kernel.instance_method(:require)
      kernel = Module.new do
        define_method(:sleep) { |s = 0| Wrkr.waited += s; Wrkr.clock += s; s.to_i }
        %i[system spawn exec `].each { |name| define_method(name) { |*args| Wrkr.program(args) } }
        define_method(:open) { |path, *a, **kw, &b| Wrkr.program([path]) if path.to_s.start_with?('|'); File.exist?(path.to_s) || path.respond_to?(:open) ? super(path, *a, **kw, &b) : File.open(path, *a, **kw, &b) }
        # (Ruby looks for it beside the file that asks.)
        define_method(:require_relative) do |name|
          by = caller_locations(1, 1)&.first&.absolute_path
          by ? Hold.loaded(real.bind_call(self, File.expand_path(name.respond_to?(:to_path) ? name.to_path : name.to_str, File.dirname(by)))) : super(name)
        end
        define_method(:require) do |name|
          Hold.loaded(super(name))
        rescue LoadError => e
          raise unless e.path == name.to_s && caller_locations(1, 3).any? { |l| l.absolute_path.to_s.start_with?(ROOT) }
          Wrkr.stood_in << name.to_s
          false
        end
      end
      # (What ends a thread is told as a failure of the call, without the place in memory that Ruby prints with it.)
      Thread.report_on_exception = false
      Thread.singleton_class.prepend(Module.new { %i[new start fork].each { |name| define_method(name) { |*a, **kw, &b| super(*a, **kw, &b).tap { |t| Wrkr.begun << t } } } })
      Object.prepend(kernel)
      Kernel.singleton_class.prepend(kernel)
      Process.singleton_class.prepend(Module.new { define_method(:spawn) { |*a| Wrkr.program(a) }; define_method(:kill) { |*| raise Wrkr.held(Errno::EPERM.new, 'what comes after a signal, which is not sent here') } })
      IO.singleton_class.prepend(Module.new { define_method(:popen) { |*a, **_| Wrkr.program(a.reject { |x| x.is_a?(Hash) }) } })
      SecureRandom.singleton_class.prepend(Module.new { define_method(:gen_random) { |n| Wrkr.dice.bytes(n) }; define_method(:bytes) { |n| Wrkr.dice.bytes(n) } })
      Random.singleton_class.prepend(Module.new { define_method(:new) { |*a| a.empty? ? super(Wrkr.dice.rand(1 << 62)) : super(*a) }; define_method(:urandom) { |n| Wrkr.dice.bytes(n) } })
      changed = Module.new do
        define_method(:open) { |path, mode = 'r', *a, **kw, &b| Wrkr.may(path) if !path.is_a?(Integer) && (mode.is_a?(Integer) ? (mode & (File::WRONLY | File::RDWR | File::CREAT)) != 0 : WRITES.match?((kw[:mode] || mode).to_s)); super(path, mode, *a, **kw, &b) }
        define_method(:new) { |path, mode = 'r', *a, **kw, &b| Wrkr.may(path) if !path.is_a?(Integer) && (mode.is_a?(Integer) ? (mode & (File::WRONLY | File::RDWR | File::CREAT)) != 0 : WRITES.match?((kw[:mode] || mode).to_s)); super(path, mode, *a, **kw, &b) }
        %i[write binwrite].each { |name| define_method(name) { |path, *a, **kw| Wrkr.may(path, 'write a file', *a); super(path, *a, **kw) } }
        %i[truncate mkfifo].each { |name| define_method(name) { |path, *a, **kw| Wrkr.may(path, name.to_s, *a); super(path, *a, **kw) } }
        %i[delete unlink].each { |name| define_method(name) { |*paths| paths.each { |p| Wrkr.may(p, 'delete') }; super(*paths) } }
        %i[rename].each { |name| define_method(name) { |a, b| Wrkr.may(a, 'move', b); Wrkr.may(b, 'move', a); super(a, b) } }
        %i[symlink link].each { |name| define_method(name) { |a, b| Wrkr.may(b, name.to_s, a); super(a, b) } }
        %i[chmod chown utime].each { |name| define_method(name) { |*a| a.grep(String).each { |p| Wrkr.may(p, name.to_s, *a) }; super(*a) } }
      end
      File.singleton_class.prepend(changed)
      IO.singleton_class.prepend(Module.new { %i[write binwrite].each { |name| define_method(name) { |path, *a, **kw| Wrkr.may(path, 'write a file', *a); super(path, *a, **kw) } } })
      Dir.singleton_class.prepend(Module.new { %i[mkdir rmdir delete unlink].each { |name| define_method(name) { |path, *a| Wrkr.may(path, name == :mkdir ? 'make a folder' : 'delete'); super(path, *a) } } })
      TCPSocket.singleton_class.prepend(Module.new { %i[new open].each { |name| define_method(name) { |host = nil, port = nil, *a, **kw, &b| Wrkr.leave(host, port) unless self <= TCPServer; super(host, port, *a, **kw, &b) } } })
      TCPServer.singleton_class.prepend(Module.new { %i[new open].each { |name| define_method(name) { |*a, &b| b ? super(*a) { |s| Wrkr.listens(s); b.call(s) } : super(*a).tap { |s| Wrkr.listens(s) } } } })
      Socket.singleton_class.prepend(Module.new { define_method(:tcp) { |host, port, *a, **kw, &b| Wrkr.leave(host, port); super(host, port, *a, **kw, &b) } })
      [[Addrinfo, :getaddrinfo], [Socket, :getaddrinfo], [Socket, :gethostbyname], [IPSocket, :getaddress], [TCPSocket, :gethostbyname]].each { |of, name| of.singleton_class.prepend(Module.new { define_method(name) { |host = nil, *a, **kw| Wrkr.leave(host, a.first) if Wrkr.far?(host); super(host, *a, **kw) } }) }
      Socket.prepend(Module.new { %i[connect connect_nonblock].each { |name| define_method(name) { |to, **kw| Wrkr.leave(*Wrkr.place(to)); super(to, **kw) } } })
      BasicSocket.prepend(Module.new do
        define_method(:send) { |text, flags, to = nil| Wrkr.leave(*Wrkr.place(to)) if to; super(text, flags, *to) }
        %i[sendmsg sendmsg_nonblock].each { |name| define_method(name) { |text, flags = 0, to = nil, *more, **kw| Wrkr.leave(*Wrkr.place(to)) if to; super(text, flags, to, *more, **kw) } }
      end)
      UDPSocket.prepend(Module.new do
        define_method(:connect) { |host, port| Wrkr.leave(host, port); super(host, port) }
        define_method(:send) { |text, flags, *to| Wrkr.leave(*(to.size == 2 ? to : Wrkr.place(to.first))) unless to.empty?; super(text, flags, *to) }
      end)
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
            Object.const_set(name, StandIn.of(name.to_s))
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
  Wrkr::TROUBLE.puts(e.wrkr_full_message) if ENV['WRKR_DEBUG']
ensure
  begin
    Dir.chdir(Wrkr::TEMP)
    FileUtils.rm_rf(Wrkr::WORK)
  ensure
    Process.exit!(0)
  end
end
