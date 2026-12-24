// The graph on Ruby, one rule of the language (and of Rails) at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  return {
    ...g,
    /** What a function reaches; `*` a version in another class, `?` a guess from the name. */
    from: (name) => [...new Set(g.refs.filter((r) => r.from.name === name).map((r) => r.to.name + ({ override: '*', likely: '?' }[r.via] || '')))].sort(),
  };
}

test('class methods, instance methods and the constructor', async () => {
  const g = await graph({
    'a.rb': 'class Topic\n  def initialize(id); load_it; end\n  def load_it; end\n  def self.build; new(1).save; end\n  def save; Topic.build; self.class.build; end\n  def build; end\n  class << self\n    def list; build; end\n  end\nend\n',
  });
  assert.deepEqual(g.from('Topic#initialize'), ['Topic#load_it']);
  assert.deepEqual(g.from('Topic.build'), ['Topic#initialize', 'Topic#save']);
  assert.deepEqual(g.from('Topic#save'), ['Topic.build']);
  assert.deepEqual(g.from('Topic.list'), ['Topic.build']);
});

test('constants are looked for in the modules around, and a class may be opened again', async () => {
  const g = await graph({
    'a.rb': 'module Jobs\n  class Base\n    def run; helper; execute; end\n  end\n  class Mail < Base\n    def execute; Client.new.send_it; end\n  end\n  class Client; def send_it; end; end\nend\nclass Client; def send_it; end; end\n',
    'b.rb': 'class Jobs::Base\n  def helper; end\nend\n',
    'c.rb': 'Jobs::Mail.class_eval do\n  def extra; run; end\nend\n',
  });
  assert.deepEqual(g.from('Jobs::Mail#execute'), ['Jobs::Client#send_it']);
  assert.deepEqual(g.from('Jobs::Base#run'), ['Jobs::Base#helper', 'Jobs::Mail#execute']);
  assert.deepEqual(g.from('Jobs::Mail#extra'), ['Jobs::Base#run']);
});

test('modules: include, extend, class_methods, super', async () => {
  const g = await graph({
    'a.rb': 'module Track\n  extend ActiveSupport::Concern\n  included do\n    before_save :mark\n  end\n  class_methods do\n    def tracked; end\n  end\n  def mark; owner; end\nend\nmodule Find\n  def lookup; end\nend\nclass Post\n  include Track\n  extend Find\n  def owner; end\n  def mark; super; Post.tracked; Post.lookup; end\nend\nmodule Util\n  extend self\n  def go; stop; end\n  def stop; end\nend\nclass X; def a; Util.go; end; end\n',
  });
  assert.deepEqual(g.from('Post#mark'), ['Find#lookup', 'Track#mark', 'Track.tracked']);
  assert.deepEqual(g.from('Track#mark'), ['Post#owner']);
  assert.deepEqual(g.from('X#a'), ['Util#go']);
  assert.deepEqual(g.from('Util#go'), ['Util#stop']);
});

test('Rails: associations, scopes, finders, delegation, callbacks', async () => {
  const g = await graph({
    'a.rb': 'class User < ActiveRecord::Base\n  has_many :posts, dependent: :destroy\n  has_one :profile, class_name: "Info"\n  before_save :clean, if: :dirty?\n  delegate :city, to: :profile\n  scope :staff, -> { where(admin: true) }\n  def clean; end\n  def dirty?; end\n  def a; posts.each { |p| p.publish }; posts.first.publish; posts.visible.map(&:publish); end\n  def b; User.find(1).clean; User.staff.each(&:clean); User.where(x: 1).order(:id).first.clean; end\n  def c; profile.city; city; end\nend\nclass Info < ActiveRecord::Base\n  def city; end\nend\nclass Post < ActiveRecord::Base\n  belongs_to :user\n  scope :visible, -> { where(hidden: false) }\n  def publish; user.clean; end\nend\n',
  });
  assert.deepEqual(g.from('User#a'), ['Post#publish', 'Post.visible']);
  assert.deepEqual(g.from('User#b'), ['User#clean', 'User.staff']);
  assert.deepEqual(g.from('User#c'), ['Info#city']);
  assert.deepEqual(g.from('Post#publish'), ['User#clean']);
  assert.deepEqual([...new Set(g.refs.filter((r) => !r.from.name).map((r) => r.to.name))].sort(), ['User#clean', 'User#dirty?']);
});

test('a parameter is what callers pass, an instance variable what is stored in it', async () => {
  const g = await graph({
    'a.rb': 'class Mailer; def go; end; end\nclass Other; def go; end; end\nclass Job\n  attr_reader :mailer\n  def initialize(thing, opts: nil)\n    @thing = thing\n    @opts = opts\n    @mailer ||= Mailer.new\n  end\n  def run; @thing.go; end\n  def two; mailer.go; @opts.go; end\n  def three(x); x.go; end\n  def self.start; Job.new(Mailer.new, opts: Other.new).three(Mailer.new); end\nend\n',
  });
  assert.deepEqual(g.from('Job#run'), ['Mailer#go']);
  assert.deepEqual(g.from('Job#two'), ['Mailer#go', 'Other#go']);
  assert.deepEqual(g.from('Job#three'), ['Mailer#go']);
});

test('blocks, yield, lambdas, last values and early returns', async () => {
  const g = await graph({
    'a.rb': 'class U; def go; end; end\nclass A\n  def each_user; yield U.new; end\n  def a; each_user { |u| u.go }; end\n  def find; return nil if x; if y then U.new else nil end; end\n  def b; find.go; end\n  def c; f = ->(z) { U.new }; f.call(1).go; f.(1).go; end\n  def d; list = [U.new]; list.map { |u| u }.first.go; list.each_with_index { |u, i| u.go }; end\n  def e; u = begin; U.new; rescue Foo => e; nil; end; u&.go; end\n  def f; (@u ||= U.new).go; send(:helper); end\n  def helper; end\nend\n',
  });
  assert.deepEqual(g.from('A#a'), ['A#each_user', 'U#go']);
  assert.deepEqual(g.from('A#b'), ['A#find', 'U#go']);
  assert.deepEqual(g.from('A#c'), ['U#go']);
  assert.deepEqual(g.from('A#d'), ['U#go']);
  assert.deepEqual(g.from('A#e'), ['U#go']);
  assert.deepEqual(g.from('A#f'), ['A#helper', 'U#go']);
});

test('tests: let, factories, and helpers written outside any class', async () => {
  const g = await graph({
    'app/user.rb': 'class User; def go; end; def self.top; end; end\n',
    'spec/helper.rb': 'def sign_in(x); end\n',
    'spec/user_spec.rb': 'describe User do\n  let(:user) { Fabricate(:user) }\n  fab!(:admin) { User.new }\n  it "goes" do\n    sign_in(user)\n    user.go\n    admin.go\n  end\nend\n',
  });
  const spec = g.refs.filter((r) => r.from.path === 'spec/user_spec.rb').map((r) => `${r.to.name}:${r.line}${r.via || ''}`);
  assert.deepEqual(spec.sort(), ['User#go:6', 'User#go:7', 'sign_in:5']);
});

test('a guess from the name is named as a guess, and never made for a name no class has', async () => {
  const g = await graph({
    'a.rb': 'class Topic; def bump; end; end\nclass A\n  def a(topic); topic.bump; end\n  def b(thing); thing.bump; end\nend\n',
  });
  assert.deepEqual(g.from('A#a'), ['Topic#bump?']);
  assert.deepEqual(g.from('A#b'), []);
  assert.deepEqual(g.unseen.map((u) => u.from.name), ['A#b']);
});
