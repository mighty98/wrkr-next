import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliSurfacesIn, librarySurfacesIn, ecosystemsInDir } from './ecosystems.js';

function make(files) {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-eco-'));
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}
const run = (dir) => { try { return dir; } finally { /* caller cleans */ } };

test('node: bin → cli (node <bin>); exports+test → library (npm test)', () => {
  const dir = make({ 'package.json': JSON.stringify({ name: '@m/cli', bin: { bru: 'bin/bru.js' } }) });
  try {
    const cli = cliSurfacesIn(dir, '@m/cli');
    assert.equal(cli[0].ecosystem, 'node');
    assert.deepEqual(cli[0].run, { cmd: 'node', baseArgs: ['bin/bru.js'] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const lib = make({ 'package.json': JSON.stringify({ name: 'l', main: 'i.js', exports: './i.js', scripts: { test: 'node --test' } }) });
  try { assert.equal(librarySurfacesIn(lib, 'l')[0].testCmd, 'npm test'); } finally { rmSync(lib, { recursive: true, force: true }); }
});

test('rust: [[bin]]/main.rs → cli (cargo run); lib.rs → library (cargo test)', () => {
  const dir = make({ 'Cargo.toml': '[package]\nname = "ripgrep"\n', 'src/main.rs': 'fn main() {}' });
  try {
    const cli = cliSurfacesIn(dir, 'ripgrep');
    assert.equal(cli[0].ecosystem, 'rust');
    assert.deepEqual(cli[0].run, { cmd: 'cargo', baseArgs: ['run', '--quiet', '--bin', 'ripgrep', '--'] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const lib = make({ 'Cargo.toml': '[package]\nname = "serde"\n', 'src/lib.rs': '' });
  try { assert.equal(librarySurfacesIn(lib, 'serde')[0].testCmd, 'cargo test'); } finally { rmSync(lib, { recursive: true, force: true }); }
});

test('go: cmd/<n>/main.go → cli (go run ./cmd/n); lib module → library (go test ./...)', () => {
  const dir = make({ 'go.mod': 'module example.com/tool\n', 'cmd/tool/main.go': 'package main\nfunc main() {}\n' });
  try {
    const cli = cliSurfacesIn(dir, 'tool');
    assert.equal(cli[0].ecosystem, 'go');
    assert.deepEqual(cli[0].run, { cmd: 'go', baseArgs: ['run', './cmd/tool'] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const lib = make({ 'go.mod': 'module example.com/lib\n', 'lib.go': 'package lib\n' });
  try { assert.equal(librarySurfacesIn(lib, 'lib')[0].testCmd, 'go test ./...'); } finally { rmSync(lib, { recursive: true, force: true }); }
});

test('python: [project.scripts] → cli; package+tests → library (pytest)', () => {
  const dir = make({ 'pyproject.toml': '[project]\nname = "httpie"\n[project.scripts]\nhttp = "httpie.__main__:main"\n' });
  try { assert.equal(cliSurfacesIn(dir, 'httpie')[0].command, 'http'); } finally { rmSync(dir, { recursive: true, force: true }); }
  const lib = make({ 'pyproject.toml': '[project]\nname = "requests"\n', 'requests/__init__.py': '', 'tests/test_x.py': '' });
  try { assert.equal(librarySurfacesIn(lib, 'requests')[0].testCmd, 'pytest -q'); } finally { rmSync(lib, { recursive: true, force: true }); }
});

test('java: mainClass → cli (mvn exec:java); pom → library (mvn test)', () => {
  const dir = make({ 'pom.xml': '<project><build><plugins><plugin><configuration><mainClass>com.x.App</mainClass></configuration></plugin></plugins></build></project>' });
  try {
    const cli = cliSurfacesIn(dir, 'app');
    assert.equal(cli[0].command, 'App');
    assert.equal(cli[0].run.cmd, 'mvn');
    assert.equal(librarySurfacesIn(dir, 'app')[0].testCmd, 'mvn -q test');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ruby: exe/<n> → cli (ruby exe/n); gem+spec → library (rspec)', () => {
  const dir = make({ 'rubocop.gemspec': 'Gem::Specification.new', 'exe/rubocop': '#!/usr/bin/env ruby', 'lib/x.rb': '', 'spec/x_spec.rb': '' });
  try {
    const cli = cliSurfacesIn(dir, 'rubocop');
    assert.equal(cli[0].command, 'rubocop');
    assert.equal(cli[0].run.cmd, 'ruby');
    assert.equal(librarySurfacesIn(dir, 'rubocop')[0].testCmd, 'rspec');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('dotnet: Exe csproj → cli (dotnet run); library csproj → library (dotnet test)', () => {
  const dir = make({ 'Tool.csproj': '<Project><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>' });
  try { assert.equal(cliSurfacesIn(dir, 'tool')[0].run.cmd, 'dotnet'); } finally { rmSync(dir, { recursive: true, force: true }); }
  const lib = make({ 'Lib.csproj': '<Project><PropertyGroup></PropertyGroup></Project>' });
  try { assert.equal(librarySurfacesIn(lib, 'lib')[0].testCmd, 'dotnet test'); } finally { rmSync(lib, { recursive: true, force: true }); }
});

test('ecosystemsInDir: recognises glob manifests (*.csproj, *.gemspec)', () => {
  const dir = make({ 'App.csproj': '<Project/>' });
  try { assert.deepEqual(ecosystemsInDir(dir).map((e) => e.id), ['dotnet']); } finally { rmSync(dir, { recursive: true, force: true }); }
});
