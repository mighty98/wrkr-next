import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {discoverProcessBoundaries, processEntryLanguage, processWorldMechanisms, processWorldAdapterIdentity} from '../src/core/process-boundary-discovery.mjs';

const fixtures = new URL('../../worlds-worker/test/fixtures/process-world/', import.meta.url);
const adapter = {id: 'process-world', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`};
const revision = 'a'.repeat(40);
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(root, path.posix.join(prefix, entry.name)) : [path.posix.join(prefix, entry.name)]);
const directory = language => fileURLToPath(new URL(`${language}/`, fixtures));
const fromDisk = root => ({files: walk(root), read: file => fs.readFileSync(path.join(root, file))});
const fromFiles = files => ({files: Object.keys(files), read: file => Buffer.from(files[file])});
const discover = (entryPath, source) => discoverProcessBoundaries({repository: 'fixture', revision, entryPath, source, adapter});
const coordinates = inventory => inventory.candidates.map(candidate => `${candidate.completeness} ${JSON.stringify(candidate.coordinate)}`).sort();

const probe = completeness => [
  'exact {"kind":"filesystem","path":"input.txt","access":"read"}', 'exact {"kind":"filesystem","path":"result.txt","access":"write"}',
  'exact {"kind":"process","channel":"argv","name":null}', 'exact {"kind":"process","channel":"env","name":"PW_NAME"}',
  'exact {"kind":"process","channel":"exit","name":null}', 'exact {"kind":"process","channel":"stderr","name":null}',
  'exact {"kind":"process","channel":"stdin","name":null}', 'exact {"kind":"process","channel":"stdout","name":null}',
  `${completeness} {"kind":"clock","source":"wall"}`, `${completeness} {"kind":"random","source":"secure"}`,
].sort();
const entries = {python: 'probe/__main__.py', go: 'main.go', rust: 'src/main.rs', jvm: 'src/main/java/Main.java', node: 'cli.js', ruby: 'app.rb', php: 'probe.php', dotnet: 'Program.cs'};

for (const [fixture, entry] of Object.entries(entries)) {
  test(`the ${fixture} probe has the same process inventory as every other runtime`, () => {
    const result = discover(entry, fromDisk(directory(fixture)));
    assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
    assert.deepEqual(coordinates(result.inventory), probe('exact'));
    assert.equal(result.inventory.entry.symbol, null);
    assert.ok(result.inventory.gaps.some(gap => gap.code === 'external-code-unscanned'));
    assert.ok(!JSON.stringify(result.inventory).includes('IGNORED'), 'commented boundaries are not inventoried');
    for (const candidate of result.inventory.candidates) for (const anchor of candidate.anchors) assert.equal(anchor.path, entry);
  });
}

test('go clock and random boundaries are cut by the Go build overlay guest, and what its runtime cut cannot reach is a gap', () => {
  const result = discover('main.go', fromDisk(directory('go')));
  assert.deepEqual(processWorldMechanisms('go'), {process: 'process-input', filesystem: 'filesystem-overlay', clock: 'runtime-clock', random: 'runtime-random', 'random:runtime': 'runtime-internal-random'});
  for (const kind of ['clock', 'random']) assert.deepEqual(result.inventory.candidates.find(candidate => candidate.coordinate.kind === kind).openFindings, []);
  assert.equal(result.mechanisms.clock, 'runtime-clock');
  assert.ok(!result.inventory.gaps.some(gap => gap.code === 'go-runtime-internal-randomness'), 'map order, select and maphash seeds are a cut now');
  const gap = code => result.inventory.gaps.find(item => item.code === code)?.detail ?? '';
  assert.match(gap('go-runtime-randomness-unlineaged'), /timer callback/u, 'goroutines without a lineage are named');
  assert.match(gap('go-runtime-randomness-scheduling'), /fips140=on/u, 'the FIPS 140 mode DRBG pool is named');
  assert.match(gap('go-runtime-randomness-scheduling'), /stepping clock read by concurrent goroutines/u, 'the concurrent stepping clock stays refused');
  assert.equal(discover('cli.js', fromDisk(directory('node'))).mechanisms.clock, 'preload-clock');
});

test('Go runtime randomness is a boundary wherever the source uses a map, select, maphash or sync.Map', () => {
  const lines = [
    'package main',
    'import (',
    '	"fmt"',
    '	hm "hash/maphash"',
    '	"sync"',
    ')',
    '// select { map[string]int in a comment is not a boundary',
    'var mapper = []int{1}',
    'var registry sync.Map',
    'func main() {',
    '	counts := map[string]int{"a": 1}',
    '	for key := range counts { fmt.Println(key) }',
    '	done := make(chan struct{})',
    '	select {',
    '	case <-done:',
    '	default:',
    '	}',
    '	fmt.Println(hm.MakeSeed(), mapper, "select {}")',
    '}',
  ];
  const result = discover('main.go', fromFiles({'go.mod': 'module example.com/probe\n', 'main.go': lines.join('\n')}));
  const runtime = result.inventory.candidates.find(candidate => candidate.coordinate.kind === 'random' && candidate.coordinate.source === 'runtime');
  assert.equal(runtime?.completeness, 'exact');
  assert.deepEqual(runtime.operations, ['hm.MakeSeed', 'map', 'select', 'sync.Map']);
  assert.deepEqual(runtime.capabilities, ['seed']);
  assert.deepEqual(runtime.anchors.map(anchor => anchor.startLine).sort((left, right) => left - right), [9, 11, 14, 18]);
  assert.equal(result.mechanisms['random:runtime'], 'runtime-internal-random');
  const plain = discover('main.go', fromFiles({'go.mod': 'module example.com/probe\n', 'main.go': 'package main\nimport "fmt"\nfunc main() { fmt.Println([]int{1}) }\n'}));
  assert.ok(!plain.inventory.candidates.some(candidate => candidate.coordinate.kind === 'random'), 'without such a use there is no runtime randomness boundary');
  assert.ok(!discover('cli.js', fromFiles({'cli.js': 'const m = new Map(); console.log(m);\n'})).inventory.candidates.some(candidate => candidate.coordinate.source === 'runtime'), 'only the Go runtime guest cuts runtime randomness');
});

test('Go standard-library key generation is a secure random boundary, including the kinds that never read crypto/rand.Reader', () => {
  const source = ['package main', 'import (', '\t"crypto/ecdh"', '\t"crypto/ecdsa"', '\t"crypto/ed25519"', '\t"crypto/elliptic"', '\t"crypto/mlkem"', '\t"crypto/rsa"', ')', 'func main() {',
    '\t_, _ = mlkem.GenerateKey768()', '\t_, _, _ = ed25519.GenerateKey(nil)', '\t_, _ = ecdsa.GenerateKey(elliptic.P256(), nil)', '\t_, _ = rsa.GenerateKey(nil, 2048)', '\t_, _ = ecdh.X25519().GenerateKey(nil)', '}'].join('\n');
  const secure = discover('main.go', fromFiles({'go.mod': 'module example.com/probe\n', 'main.go': source})).inventory.candidates.find(candidate => candidate.coordinate.kind === 'random' && candidate.coordinate.source === 'secure');
  assert.deepEqual(secure?.operations, ['ecdh.X25519().GenerateKey', 'ecdsa.GenerateKey', 'ed25519.GenerateKey', 'mlkem.GenerateKey768', 'rsa.GenerateKey']);
  assert.deepEqual(secure.anchors.map(anchor => anchor.startLine).sort((left, right) => left - right), [11, 12, 13, 14, 15]);
});

test('a boundary proven on more lines than an inventory anchors keeps the first lines', () => {
  const source = ['package main', 'import "fmt"', 'func main() {', ...Array.from({length: 40}, (_, index) => `\tfmt.Println(${index})`), '}'].join('\n');
  const result = discover('main.go', fromFiles({'go.mod': 'module example.com/probe\n', 'main.go': source}));
  const stdout = result.inventory.candidates.find(candidate => candidate.coordinate.channel === 'stdout');
  assert.equal(stdout.anchors.length, 32);
  assert.deepEqual(stdout.anchors.map(anchor => anchor.startLine).sort((left, right) => left - right), Array.from({length: 32}, (_, index) => index + 4));
});

test('anchors name the exact lines and file digest that prove each boundary', () => {
  const source = 'import os\nname = os.getenv("TOKEN")\nprint(name)\n';
  const result = discover('cli.py', fromFiles({'cli.py': source}));
  const env = result.inventory.candidates.find(candidate => candidate.coordinate.channel === 'env');
  const digest = `sha256:${createHash('sha256').update(source).digest('hex')}`;
  assert.deepEqual(env.anchors, [{path: 'cli.py', startLine: 2, endLine: 2, sourceDigest: digest}]);
});

test('computed names and paths become gaps, never guessed boundaries', () => {
  const result = discover('cli.py', fromFiles({'cli.py': [
    'import os, sys',
    'key = sys.argv[1]',
    'value = os.environ.get(key)',
    'other = os.getenv(f"APP_{key}")',
    'everything = dict(os.environ)',
    'data = open(os.path.join("a", key)).read()',
    'print(value, other, everything, data)',
  ].join('\n')})).inventory;
  assert.deepEqual(result.gaps.map(gap => gap.code).sort(), ['dynamic-env-read', 'dynamic-file-path', 'environment-enumerated', 'external-code-unscanned']);
  assert.equal(result.gaps.find(gap => gap.code === 'dynamic-env-read').anchors.length, 2);
  assert.ok(!result.candidates.some(candidate => candidate.coordinate.kind === 'filesystem'));
  assert.ok(!result.candidates.some(candidate => candidate.coordinate.channel === 'env'));
});

test('file modes decide read, write or read-write access', () => {
  const result = discover('cli.py', fromFiles({'cli.py': 'open("a.txt")\nopen("b.txt", "w")\nopen("c.txt", "r+")\nopen("d.txt", mode="a")\nopen("/etc/app.conf")\n'})).inventory;
  const files = Object.fromEntries(result.candidates.filter(candidate => candidate.coordinate.kind === 'filesystem').map(candidate => [candidate.coordinate.path, [candidate.coordinate.access, candidate.capabilities.join('|')]]));
  assert.deepEqual(files, {'a.txt': ['read', 'supply'], 'b.txt': ['write', 'observe'], 'c.txt': ['read-write', 'observe|supply'], 'd.txt': ['write', 'observe'], '/etc/app.conf': ['read', 'supply']});
});

test('local imports extend the scanned closure and anchor boundaries in the importing file', () => {
  const python = discover('app/__main__.py', fromFiles({
    'app/__init__.py': '', 'app/__main__.py': 'from app import config\nfrom .util import stamp\nprint(config.NAME, stamp())\n',
    'app/config.py': 'import os\nNAME = os.environ["APP_NAME"]\n', 'app/util.py': 'import time\ndef stamp():\n    return time.time()\n',
    'unrelated.py': 'import os\nos.getenv("UNRELATED")\n',
  }));
  assert.deepEqual(python.closure, ['app/__init__.py', 'app/__main__.py', 'app/config.py', 'app/util.py']);
  assert.equal(python.inventory.candidates.find(candidate => candidate.coordinate.name === 'APP_NAME').anchors[0].path, 'app/config.py');
  assert.ok(python.inventory.candidates.some(candidate => candidate.coordinate.kind === 'clock'));
  const node = discover('bin/cli.mjs', fromFiles({'bin/cli.mjs': 'import {key} from "../lib/key.js";\nconsole.log(key);\n', 'lib/key.js': 'export const key = process.env["API_KEY"];\n', 'lib/unused.js': 'Math.random();\n'}));
  assert.deepEqual(node.closure, ['bin/cli.mjs', 'lib/key.js']);
  const go = discover('cmd/tool/main.go', fromFiles({'go.mod': 'module example.com/tool\n\ngo 1.22\n', 'cmd/tool/main.go': 'package main\nimport (\n\t"fmt"\n\t"example.com/tool/internal/conf"\n)\nfunc main() { fmt.Println(conf.Name()) }\n', 'internal/conf/conf.go': 'package conf\nimport "os"\nfunc Name() string { return os.Getenv("TOOL_NAME") }\n', 'internal/conf/conf_test.go': 'package conf\nimport "os"\nvar _ = os.Getenv("TEST_ONLY")\n'}));
  assert.deepEqual(go.closure, ['cmd/tool/main.go', 'internal/conf/conf.go']);
  assert.ok(go.inventory.candidates.some(candidate => candidate.coordinate.name === 'TOOL_NAME'));
  assert.ok(!go.inventory.candidates.some(candidate => candidate.coordinate.name === 'TEST_ONLY'));
});

test('device paths are their process boundaries', () => {
  const node = discover('cli.js', fromFiles({'cli.js': 'const fs = require("fs");\nconst input = fs.readFileSync("/dev/stdin", "utf8");\nconst fd = fs.openSync("/dev/urandom", "r");\nconsole.log(input, fd);\n'})).inventory;
  assert.ok(node.candidates.some(candidate => candidate.coordinate.channel === 'stdin'));
  assert.ok(!node.candidates.some(candidate => candidate.coordinate.kind === 'filesystem'));
  assert.equal(node.candidates.find(candidate => candidate.coordinate.kind === 'random').completeness, 'exact');
});

test('clock and randomness a runtime reads around the preloaded guest are cut by its runtime guest', () => {
  const findings = (entry, files) => Object.fromEntries(discover(entry, fromFiles(files)).inventory.candidates.filter(candidate => ['clock', 'random'].includes(candidate.coordinate.kind)).map(candidate => [`${candidate.coordinate.kind}:${candidate.coordinate.source}`, candidate.openFindings.map(item => item.code).join(',') || 'exact']));
  assert.deepEqual(findings('Main.java', {'Main.java': 'public class Main { public static void main(String[] args) { System.out.println(new java.util.Random().nextInt() + System.nanoTime() + System.currentTimeMillis()); } }\n'}),
    {'clock:monotonic': 'exact', 'clock:wall': 'exact', 'random:pseudo': 'exact'}, 'the java agent guest answers System.nanoTime and seeds java.util.Random');
  assert.deepEqual(processWorldMechanisms('jvm'), {process: 'process-input', filesystem: 'filesystem-overlay', clock: 'runtime-clock', random: 'runtime-random'});
  assert.ok(discover('Main.java', fromFiles({'Main.java': 'public class Main { public static void main(String[] args) { System.out.println(System.nanoTime()); } }\n'})).inventory.gaps.some(gap => gap.code === 'jvm-runtime-internal-clock'));
  assert.deepEqual(findings('cli.js', {'cli.js': 'const crypto = require("crypto");\nconsole.log(crypto.randomUUID(), Math.random(), Date.now());\n'}),
    {'clock:wall': 'exact', 'random:pseudo': 'exact', 'random:secure': 'exact'}, 'the OpenSSL RAND provider guest answers Node crypto');
  assert.deepEqual(findings('Program.cs', {'Program.cs': 'public static class Program { public static void Main(string[] args) { System.Console.WriteLine(System.Security.Cryptography.RandomNumberGenerator.GetInt32(9)); } }\n'}),
    {'random:secure': 'exact'}, 'the OpenSSL RAND provider guest answers .NET cryptographic randomness');
  assert.equal(processWorldMechanisms('ecmascript').random, 'runtime-random');
  // Key material comes from OpenSSL's own generator: discovered, so a Node crypto guest that cannot reach it refuses the cut.
  const keys = discover('cli.js', fromFiles({'cli.js': 'const crypto = require("crypto");\nconst pair = crypto.generateKeyPairSync("ed25519");\nconst ecdh = crypto.createECDH("prime256v1");\nconsole.log(pair, ecdh, crypto.randomBytes(4));\n'})).inventory;
  assert.deepEqual(keys.candidates.find(candidate => candidate.coordinate.kind === 'random').operations, ['createECDH', 'generateKeyPairSync', 'randomBytes']);
  assert.ok(keys.gaps.some(gap => gap.code === 'node-legacy-openssl-randomness'), 'what a Node before OpenSSL 3 cannot seed is named');
  assert.ok(!discover('cli.js', fromFiles({'cli.js': 'console.log(Date.now());\n'})).inventory.gaps.some(gap => gap.code === 'node-legacy-openssl-randomness'), 'only where a random cut can exist');
  // .NET loads OpenSSL only when the program uses it: only a proven OpenSSL-backed read makes the cut a runtime cut.
  assert.equal(discover('Program.cs', fromFiles({'Program.cs': 'public static class Program { public static void Main(string[] args) { System.Console.WriteLine(System.Security.Cryptography.RandomNumberGenerator.GetInt32(9)); } }\n'})).mechanisms.random, 'runtime-random');
  assert.equal(discover('Program.cs', fromDisk(directory('dotnet'))).mechanisms.random, 'preload-random', 'random devices are the preloaded guest');
  assert.equal(processWorldMechanisms('dotnet').random, 'preload-random');
  assert.equal(processWorldMechanisms('python').random, 'preload-random');
});

test('a container entry inventories only its process channels and says why', () => {
  const result = discover('Dockerfile', fromFiles({'Dockerfile': 'FROM alpine:3.21\nCOPY app /app\nENTRYPOINT ["/app"]\n'})).inventory;
  assert.deepEqual(coordinates(result), ['exact {"kind":"process","channel":"exit","name":null}', 'exact {"kind":"process","channel":"stderr","name":null}', 'exact {"kind":"process","channel":"stdout","name":null}']);
  assert.equal(result.candidates[0].anchors[0].startLine, 3);
  assert.deepEqual(result.gaps.map(gap => gap.code), ['container-entry-opaque']);
});

test('entries outside the supported languages and missing files are refused', () => {
  assert.equal(processEntryLanguage('main.swift'), null);
  assert.equal(processEntryLanguage('deploy/Dockerfile.worker'), 'container');
  assert.throws(() => discover('main.swift', fromFiles({'main.swift': ''})), error => error.code === 'PROCESS_ENTRY_UNSUPPORTED');
  assert.throws(() => discover('cli.py', fromFiles({'other.py': ''})), error => error.code === 'PROCESS_ENTRY_MISSING');
});

test('the adapter identity digests its implementation files and conformance vectors', () => {
  const vectors = fileURLToPath(new URL('../../worlds-contracts/conformance/process-controls/', import.meta.url));
  const implementation = [fileURLToPath(new URL('../src/core/process-boundary-discovery.mjs', import.meta.url))];
  const identity = processWorldAdapterIdentity({implementationFiles: implementation, conformanceDirectory: vectors});
  assert.equal(identity.id, 'process-world');
  assert.match(identity.implementationDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(processWorldAdapterIdentity({implementationFiles: implementation, conformanceDirectory: vectors}), identity);
});

test('calls inside JavaScript template-literal interpolations are boundaries; template text is not', () => {
  const kinds = files => discover('cli.mjs', fromFiles(files)).inventory.candidates.map(candidate => JSON.stringify(candidate.coordinate)).sort();
  const result = kinds({'cli.mjs': [
    'import crypto from "node:crypto";',
    'const id = `run-${crypto.randomUUID()}`;',
    'const stamp = `${ {at: Date.now()}.at }`;',
    'const nested = `outer ${`inner ${Math.random()}`} ${process.env.PW_HOME}`;',
    'const text = `performance.now() ${"}"} process.argv`;',
    'console.log(id, stamp, nested, text);',
  ].join('\n')});
  assert.deepEqual(result, [
    '{"kind":"clock","source":"wall"}', '{"kind":"process","channel":"env","name":"PW_HOME"}', '{"kind":"process","channel":"exit","name":null}',
    '{"kind":"process","channel":"stdout","name":null}', '{"kind":"random","source":"pseudo"}', '{"kind":"random","source":"secure"}',
  ].sort());
  const file = discover('cli.mjs', fromFiles({'cli.mjs': 'const fs = require("fs");\nfs.readFileSync(`${process.env.PW_DIR}/a.txt`);\nfs.readFileSync(`b.txt`);\n'})).inventory;
  assert.ok(file.gaps.some(gap => gap.code === 'dynamic-file-path' && gap.anchors[0].startLine === 2), 'an interpolated path stays a computed path');
  assert.ok(file.candidates.some(candidate => candidate.coordinate.path === 'b.txt'), 'a template without interpolation is a literal');
});

test('Go boundaries are found through aliased, dot and default imports, and each rand package keeps its own source', () => {
  const coordinates = source => discover('main.go', fromFiles({'go.mod': 'module example.com/probe\n', 'main.go': source})).inventory.candidates.map(candidate => `${JSON.stringify(candidate.coordinate)} ${candidate.operations.join('|')}`).sort();
  const aliased = coordinates([
    'package main',
    'import (',
    '\tcrand "crypto/rand"',
    '\tmrand "math/rand/v2"',
    '\txos "os"',
    '\t. "time"',
    '\tstdfmt "fmt"',
    ')',
    'func main() {',
    '\tb := make([]byte, 4)',
    '\t_, _ = crand.Read(b)',
    '\tstdfmt.Println(mrand.IntN(9), Now(), xos.Getenv("PW_NAME"))',
    '}',
  ].join('\n'));
  assert.deepEqual(aliased, [
    '{"kind":"clock","source":"wall"} Now', '{"kind":"process","channel":"env","name":"PW_NAME"} read', '{"kind":"process","channel":"exit","name":null} exit',
    '{"kind":"process","channel":"stdout","name":null} write', '{"kind":"random","source":"pseudo"} mrand.IntN', '{"kind":"random","source":"secure"} crand.Read',
  ].sort());
  const single = coordinates('package main\nimport "crypto/rand"\nimport mrand "math/rand"\nfunc main() { b := make([]byte, 1); rand.Read(b); _ = mrand.Intn(3) }\n');
  assert.ok(single.includes('{"kind":"random","source":"secure"} rand.Read') && single.includes('{"kind":"random","source":"pseudo"} mrand.Intn'), single.join('\n'));
  const shadowed = coordinates('package main\nimport (\n\tclock "time"\n\t_ "os"\n)\ntype env struct{}\nfunc (env) Getenv(string) string { return "" }\nvar os env\nfunc main() { _ = clock.Since(clock.Time{}); _ = os.Getenv("NOT_ENV"); time := 1; _ = time }\n');
  assert.deepEqual(shadowed, ['{"kind":"clock","source":"wall"} clock.Since', '{"kind":"process","channel":"exit","name":null} exit'], 'a name that is not the package is not the package');
});

test('a Go entry without a go.mod is inventoried from its own package and names the unresolved imports', () => {
  const result = discover('cmd/tool/main.go', fromFiles({
    'cmd/tool/main.go': 'package main\nimport (\n\t"os"\n\t"example.com/tool/internal/conf"\n)\nfunc main() { _ = os.Getenv("PW_NAME"); conf.Load() }\n',
    'cmd/tool/flags.go': 'package main\nimport "time"\nvar started = time.Now()\n',
    'internal/conf/conf.go': 'package conf\nimport "os"\nfunc Load() { os.Getenv("CONF_ONLY") }\n',
  }));
  assert.deepEqual(result.closure, ['cmd/tool/flags.go', 'cmd/tool/main.go']);
  assert.ok(result.inventory.candidates.some(candidate => candidate.coordinate.name === 'PW_NAME'));
  assert.ok(result.inventory.candidates.some(candidate => candidate.coordinate.kind === 'clock'));
  assert.deepEqual(result.inventory.gaps.find(gap => gap.code === 'go-module-undeclared')?.anchors.map(anchor => anchor.path), ['cmd/tool/main.go']);
});
