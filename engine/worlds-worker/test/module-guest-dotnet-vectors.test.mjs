import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {dotnetModuleVectorProject} from '../src/module-tier/dotnet.mjs';

/**
 * The .NET guest control runtime (instrumentation/dotnet-module-controls.cs)
 * against every control-runtime conformance vector. Opt in with
 * WORLDS_MODULE_GUEST_VECTORS=1; it builds the runner with the .NET SDK
 * image in Docker (no local SDK needed) and runs it without a network.
 */
const enabled = process.env.WORLDS_MODULE_GUEST_VECTORS === '1';
const vectors = fileURLToPath(new URL('../../worlds-contracts/conformance/control-runtime/', import.meta.url));
const docker = (args, options = {}) => execFileSync('docker', args, {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...options});

test('the .NET guest control runtime passes every control-runtime vector', {skip: !enabled && 'set WORLDS_MODULE_GUEST_VECTORS=1', timeout: 1_800_000}, () => {
  const stage = fs.mkdtempSync(path.join(os.homedir(), '.pw-dotnet-vectors-'));
  const tag = `pw-dotnet-vectors:${process.pid}`;
  try {
    for (const file of dotnetModuleVectorProject()) fs.writeFileSync(path.join(stage, file.name), file.content);
    fs.cpSync(vectors, path.join(stage, 'vectors'), {recursive: true});
    fs.writeFileSync(path.join(stage, 'Dockerfile'), ['FROM mcr.microsoft.com/dotnet/sdk:8.0-alpine', 'WORKDIR /w', 'COPY . .', 'RUN dotnet build -c Release -o /out -nologo Worlds.ModuleVectors.csproj',
      'CMD ["dotnet", "/out/Worlds.ModuleVectors.dll", "/w/vectors"]', ''].join('\n'));
    docker(['build', '-q', '-t', tag, stage]);
    let output;
    try { output = docker(['run', '--rm', '--network', 'none', tag]); } catch (error) { output = error.stdout; }
    const lines = output.trim().split('\n').map(line => JSON.parse(line));
    const summary = lines.pop();
    const failed = lines.filter(line => !line.passed);
    assert.deepEqual(failed, [], 'every vector passes');
    assert.equal(summary.vectors, fs.readdirSync(vectors).filter(name => name.endsWith('.json')).length);
    assert.equal(summary.failed, 0);
  } finally {
    try { docker(['rmi', '-f', tag]); } catch {}
    fs.rmSync(stage, {recursive: true, force: true});
  }
});
