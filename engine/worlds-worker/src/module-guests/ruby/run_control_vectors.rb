# frozen_string_literal: true

# Runs control-runtime conformance vectors against the Ruby guest.
#
#   ruby run_control_vectors.rb VECTOR.json...
#
# Prints one JSON line per vector: {"name", "outcomes", "audit"}; the Node
# test compares them with the vector (packages/contracts/conformance/README.md).

require 'json'
require_relative 'worlds_controls'

C = Worlds::Controls

def decode(value)
  return value.map { |item| decode(item) } if value.is_a?(Array)
  return value unless value.is_a?(Hash)

  if value.length == 1 && value['$nonJson'].is_a?(String)
    case value['$nonJson']
    when 'undefined' then return C::UNDEFINED
    when 'nan' then return Float::NAN
    when 'infinity' then return Float::INFINITY
    when 'function' then return -> {}
    when 'bigint' then return Rational(1, 1)
    when 'cycle'
      cycle = { 'name' => 'cycle' }
      cycle['self'] = cycle
      return cycle
    else raise "unknown $nonJson #{value['$nonJson']}"
    end
  end
  value.each_with_object({}) { |(key, item), out| out[key] = decode(item) }
end

def encode(value)
  return { '$controlReference' => true } if C.reference?(value)
  return { '$undefined' => true } if value.equal?(C::UNDEFINED)
  return value.map { |item| encode(item) } if value.is_a?(Array)
  return value.each_with_object({}) { |(key, item), out| out[key] = encode(item) } if value.is_a?(Hash)

  value
end

class Temporal
  def initialize(loop)
    @loop = loop
    @released = {}
    @gates = Hash.new { |hash, key| hash[key] = [] }
  end

  def wait(gate)
    pending = C::Pending.new(@loop)
    if @released[gate]
      pending.resolve(nil)
    else
      @gates[gate] << pending
    end
    pending
  end

  def release(gate)
    @released[gate] = true
    @gates.delete(gate).to_a.each { |pending| pending.resolve(nil) }
  end
end

def settle(pending)
  { 'resolves' => pending.wait }
rescue StandardError => e
  { 'rejects' => e.message }
end

def run_vector(vector)
  loop = C::Loop.new
  temporal = vector['temporal'] ? Temporal.new(loop) : nil
  now_ms = nil
  unless vector['now'].nil?
    fixed = C.iso_ms(vector['now'])
    now_ms = -> { fixed }
  end
  controls = C.create(vector['plan'], nil, temporal, now_ms, loop)
  names = {}
  handles = {}
  outcomes = vector['calls'].map do |step|
    outcome = nil
    case step['op']
    when 'enter' then controls.enter(step['stageId'], step['causes'])
    when 'release' then temporal.release(step['gate'])
    when 'turns' then step['count'].times { loop.run_once }
    when 'mutate'
      target = names[step['target']]
      step['path'][0...-1].each { |part| target = target.is_a?(Array) ? target[part.to_i] : target[part] }
      last = step['path'][-1]
      if target.is_a?(Array)
        target[last.to_i] = JSON.parse(JSON.generate([step['value']]))[0]
      else
        target[last] = JSON.parse(JSON.generate([step['value']]))[0]
      end
    when 'hydrate'
      begin
        value = step.key?('stageId') ? controls.hydrate(step['value'], step['stageId'], step['causes'] || []) : controls.hydrate(step['value'])
        names[step['as']] = value
        outcome = { 'returns' => encode(value) }
      rescue StandardError => e
        outcome = { 'throws' => e.message }
      end
    when 'call'
      begin
        raise "vector names unknown reference #{step['target']}" unless names.key?(step['target'])

        callee = names[step['target']]
        step['path'].each do |part|
          callee = if C.reference?(callee) then callee[part]
                   elsif callee.is_a?(Array) then callee[part.to_i]
                   else callee[part]
                   end
        end
        args = decode(step['arguments'])
        result = step['construct'] ? callee.new(*args) : callee.call(*args)
        outcome = result.is_a?(C::Pending) ? { 'promise' => result } : { 'returns' => result }
      rescue StandardError => e
        outcome = { 'throws' => e.message }
      end
      if outcome.key?('promise')
        if step['handle']
          handles[step['handle']] = outcome['promise']
          outcome = { 'pending' => true }
        else
          outcome = settle(outcome['promise'])
        end
      end
      names[step['as']] = outcome['returns'] if step['as'] && outcome.key?('returns')
      names[step['as']] = outcome['resolves'] if step['as'] && outcome.key?('resolves')
      outcome = outcome.each_with_object({}) { |(key, value), out| out[key] = %w[returns resolves].include?(key) ? encode(value) : value }
    when 'await'
      result = settle(handles[step['handle']])
      names[step['as']] = result['resolves'] if step['as'] && result.key?('resolves')
      outcome = result.key?('resolves') ? { 'resolves' => encode(result['resolves']) } : result
    end
    outcome
  end
  [outcomes, controls.audit]
end

ARGV.each do |path|
  vector = JSON.parse(File.read(path, encoding: 'UTF-8'))
  outcomes, audit = run_vector(vector)
  $stdout.write("#{C.js_json({ 'name' => vector['name'], 'outcomes' => outcomes, 'audit' => audit })}\n")
end
