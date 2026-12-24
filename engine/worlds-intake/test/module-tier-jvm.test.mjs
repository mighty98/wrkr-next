import test from 'node:test';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {createModuleAdapterRegistry} from '@thewrkr/worlds-contracts/module-adapter';
import {moduleTierPlanJsonSchema} from '@thewrkr/worlds-contracts/module-tier';
import {jvmModuleAdapter} from '@thewrkr/worlds-worker/module-tier/jvm';
import {discoverModuleTierBoundaries} from '../src/module/module-tier-discovery.mjs';

const fixtures = new URL('./fixtures/module-world/jvm/', import.meta.url);
const adapter = {id: 'jvm-module', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`};
const revision = 'a'.repeat(40);
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(root, path.posix.join(prefix, entry.name)) : [path.posix.join(prefix, entry.name)]);
const fromDisk = root => ({files: walk(root), read: file => fs.readFileSync(path.join(root, file))});
const fromFiles = files => ({files: Object.keys(files), read: file => Buffer.from(files[file])});
const registry = createModuleAdapterRegistry([{manifest: jvmModuleAdapter.manifest, identity: adapter}]);
const discover = (entryPath, source) => discoverModuleTierBoundaries({repository: 'fixture', revision, entryPath, source, registry});
const lines = anchors => anchors.map(item => item.startLine === item.endLine ? `${item.startLine}` : `${item.startLine}-${item.endLine}`).join(',');
const summary = inventory => inventory.candidates.map(candidate => [candidate.completeness, candidate.coordinate.importer.split('/').pop(), candidate.coordinate.specifier, candidate.coordinate.exportName, candidate.operations.join(','), lines(candidate.anchors), candidate.openFindings.map(item => item.code).join(',')].join(' ').trim()).sort();
const gapSummary = inventory => inventory.gaps.map(gap => `${gap.code} ${gap.anchors.map(item => `${item.path.split('/').pop()}:${item.startLine}`).join(',')}`.trim()).sort();
const entries = {cli: 'src/main/java/com/acme/shop/Main.java', spring: 'src/main/java/com/acme/shop/ShopApplication.java', kotlin: 'src/main/kotlin/com/acme/shop/Main.kt'};

for (const [fixture, entry] of Object.entries(entries)) {
  test(`the JVM ${fixture} fixture has its golden module inventory`, () => {
    const result = discover(entry, fromDisk(fileURLToPath(new URL(`${fixture}/`, fixtures))));
    assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
    const golden = new URL(`${fixture}.inventory.json`, fixtures);
    if (process.env.WORLDS_UPDATE_GOLDEN === '1') fs.writeFileSync(golden, `${JSON.stringify(result.inventory, null, 2)}\n`);
    assert.deepEqual(result.inventory, JSON.parse(fs.readFileSync(golden, 'utf8')));
    assert.deepEqual(result.mechanisms, {module: 'bytecode-redirect'});
    assert.equal(result.manifest.id, 'jvm-module');
    assert.ok(result.inventory.gaps.some(gap => gap.code === 'jvm-unseen-call-sites'));
    const declared = new Set(jvmModuleAdapter.manifest.openFindings.map(finding => finding.code));
    for (const candidate of result.inventory.candidates) for (const finding of candidate.openFindings) assert.ok(declared.has(finding.code), `${finding.code} is declared in the manifest`);
  });
}

test('the JVM cli inventory proves interface, static and repository-class calls and opens a method reference', () => {
  const {inventory} = discover(entries.cli, fromDisk(fileURLToPath(new URL('cli/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact Checkout.java com.acme.ledger.Ledger Ledger record 21',
    'exact Checkout.java com.acme.pay.PaymentGateway PaymentGateway charge,refund 20,33',
    'exact Main.java com.acme.shop.Checkout Checkout place,placeAll,refund 10,11,12',
    'exact Reports.java com.acme.shop.Gateways Gateways current 23',
    'open Reports.java com.acme.pay.PaymentGateway PaymentGateway quote 15 jvm-method-reference',
  ]);
  assert.deepEqual(gapSummary(inventory), ['jvm-receiver-type-unproven Checkout.java:33', 'jvm-receiver-type-unproven Reports.java:24', 'jvm-reflection Reports.java:19', 'jvm-unseen-call-sites']);
  const offered = moduleTierPlanJsonSchema(inventory, registry).properties.cuts.items.anyOf.map(item => item.properties.candidateId.enum[0]);
  assert.equal(offered.length, 4, 'the open candidate is never offered to the world author');
});

test('the JVM Spring fixture proves injected beans, the framework and a @Bean interface, and names a provider lookup', () => {
  const {inventory} = discover(entries.spring, fromDisk(fileURLToPath(new URL('spring/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact CheckoutController.java com.acme.shop.CheckoutService CheckoutService place 17',
    'exact CheckoutRunner.java com.acme.shop.CheckoutService CheckoutService place 21',
    'exact CheckoutRunner.java org.springframework.core.env.Environment Environment getProperty 21',
    'exact CheckoutService.java com.acme.audit.AuditLog AuditLog append 28',
    'exact CheckoutService.java com.acme.pay.PaymentGateway PaymentGateway capture,charge 26,27',
    'exact ShopApplication.java org.springframework.boot.SpringApplication SpringApplication run 12',
  ]);
  assert.deepEqual(gapSummary(inventory), ['jvm-spring-unproven-bean CheckoutService.java:33', 'jvm-unseen-call-sites']);
});

test('the JVM Kotlin fixture proves members, objects and top-level functions and opens what Kotlin hides', () => {
  const {inventory} = discover(entries.kotlin, fromDisk(fileURLToPath(new URL('kotlin/', fixtures))));
  assert.deepEqual(summary(inventory), [
    'exact Checkout.kt com.acme.pay fee fee 10',
    'exact Checkout.kt com.acme.pay.Ledger Ledger record 11',
    'exact Checkout.kt com.acme.pay.PaymentGateway PaymentGateway charge 10',
    'exact Main.kt com.acme.shop.Checkout Checkout place 7',
    'open Reports.kt com.acme.pay.PaymentGateway PaymentGateway charge,chargeLater,chargeTwice 10,16,8 kotlin-extension-call,kotlin-property-access,kotlin-scope-function,kotlin-suspend-call',
  ]);
  assert.deepEqual(gapSummary(inventory), ['jvm-unseen-call-sites', 'kotlin-string-template-call Reports.kt:18']);
});

test('JVM discovery names what it cannot prove and skips the JDK, its own file and data types', () => {
  const pkg = 'src/main/java/com/acme';
  const {inventory} = discover(`${pkg}/app/Main.java`, fromFiles({
    [`${pkg}/app/Main.java`]: [
      'package com.acme.app;', '',
      'import static com.acme.lib.Util.helper;', 'import com.acme.lib.Store;', 'import com.acme.lib.Kind;', 'import org.vendor.*;', 'import org.springframework.context.ApplicationContext;', '',
      'public class Main {',
      '  private Store store;',
      '  private final java.util.List<String> names = new java.util.ArrayList<>();',
      '  public static void main(String[] args) throws Exception {',
      '    new Main().run(args.length);',
      '  }',
      '  void run(int count) throws Exception {',
      '    store.put("k", count);',
      '    helper("x");',
      '    com.acme.lib.Util.other();',
      '    names.add("x"); System.out.println(Kind.A.name());',
      '    Local.go();',
      '    Vendor.call();',
      '    var later = Store.open();',
      '    later.put("k", 1);',
      '    var built = new Store();',
      '    built.get("k");',
      '    names.forEach(name -> name.trim());',
      '    log.info("x");',
      '    ApplicationContext context = null;',
      '    context.getBean("store");',
      '    // store.ignored();',
      '    String text = "store.notACall()";',
      '    Class.forName("com.acme.lib.Store");',
      '    run2(store::get);',
      '  }',
      '  void run2(java.util.function.Function<String, Object> f) {}',
      '}',
      'class Local { static void go() {} }', '',
    ].join('\n'),
    [`${pkg}/lib/Store.java`]: 'package com.acme.lib;\n\npublic interface Store {\n  static Store open() { return null; }\n  void put(String key, int value);\n  Object get(String key);\n}\n',
    [`${pkg}/lib/StoreA.java`]: 'package com.acme.lib;\n\n@org.springframework.stereotype.Component\npublic class StoreA implements Store {\n  public void put(String key, int value) {}\n  public Object get(String key) { return null; }\n}\n',
    [`${pkg}/lib/StoreConfig.java`]: 'package com.acme.lib;\n\n@org.springframework.context.annotation.Configuration\npublic class StoreConfig {\n  @org.springframework.context.annotation.Bean\n  public Store second() { return null; }\n}\n',
    [`${pkg}/lib/Util.java`]: 'package com.acme.lib;\n\npublic final class Util {\n  public static String helper(String value) { return value; }\n  public static void other() {}\n}\n',
    [`${pkg}/lib/Kind.java`]: 'package com.acme.lib;\n\npublic enum Kind { A, B }\n',
  }));
  assert.deepEqual(summary(inventory), [
    'exact Main.java com.acme.lib.Util Util helper,other 17,18',
    'exact Main.java org.springframework.context.ApplicationContext ApplicationContext getBean 29',
    'open Main.java com.acme.lib.Store Store get,open,put 16,22,25,33 jvm-method-reference,jvm-spring-unproven-bean',
  ]);
  assert.deepEqual(gapSummary(inventory), [
    'jvm-receiver-type-unproven Main.java:23,Main.java:26',
    'jvm-receiver-unresolved Main.java:27',
    'jvm-reflection Main.java:32',
    'jvm-spring-unproven-bean Main.java:29',
    'jvm-type-unresolved Main.java:21',
    'jvm-unseen-call-sites',
  ]);
});

test('JVM discovery opens a file whose package is not its directory', () => {
  const {inventory} = discover('src/main/java/Main.java', fromFiles({
    'src/main/java/Main.java': 'package com.acme;\n\nimport com.vendor.Client;\n\npublic class Main {\n  public static void main(String[] args) {\n    Client client = new Client();\n    client.send(args[0]);\n  }\n}\n',
  }));
  assert.deepEqual(summary(inventory), ['open Main.java com.vendor.Client Client send 8 jvm-package-directory']);
});

test('JVM candidate ids survive an unrelated edit and move with an edit of the call site', () => {
  const root = fileURLToPath(new URL('cli/', fixtures));
  const base = fromDisk(root);
  const ids = source => Object.fromEntries(discover(entries.cli, source).inventory.candidates.map(candidate => [`${candidate.coordinate.importer} ${candidate.coordinate.specifier}`, candidate.id]));
  const edited = (file, change) => ({files: base.files, read: name => name === file ? Buffer.from(change(base.read(name).toString('utf8'))) : base.read(name)});
  const before = ids(base);
  const unrelated = ids(edited('src/main/java/com/acme/pay/StripeGateway.java', text => text.replace('/** The real provider', '// A comment line\n/** The real provider')));
  assert.deepEqual(unrelated, before, 'an edit outside the importer keeps every candidate id');
  const moved = ids(edited('src/main/java/com/acme/shop/Checkout.java', text => text.replace('    try {\n', '    // audit\n    try {\n')));
  const key = 'src/main/java/com/acme/shop/Checkout.java com.acme.pay.PaymentGateway';
  assert.notEqual(moved[key], before[key], 'an edit that moves the call site moves its anchors and so its id');
  assert.equal(moved['src/main/java/com/acme/shop/Main.java com.acme.shop.Checkout'], before['src/main/java/com/acme/shop/Main.java com.acme.shop.Checkout']);
});
