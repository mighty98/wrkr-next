// Java: the call reaches the right method, through interfaces, streams, overloads and nested types.
import assert from 'node:assert/strict';
import test from 'node:test';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  const at = (p) => `${p.path.split('/').pop().replace('.java', '')}#${p.name}`;
  return { callees: (from) => [...new Set(g.refs.filter((r) => at(r.from) === from).map((r) => `${at(r.to)}@${r.to.start}${r.via ? ` (${r.via})` : ''}`))].sort(), unseen: g.unseen.map((u) => `${at(u.from)} ${u.name}`) };
}

const USER = `package shop.model;
@Getter
public class User {
  private Address address;
  public String name() { return ""; }
  public static class Address { public String city() { return ""; } }
}`;

test('an interface and its implementation, a repository finder, streams and method references', async () => {
  const g = await graph({
    'src/shop/model/User.java': USER,
    'src/shop/repo/UserRepository.java': 'package shop.repo;\nimport shop.model.*;\npublic interface UserRepository extends JpaRepository<User, Long> { List<User> active(); }',
    'src/shop/UserService.java': 'package shop;\npublic interface UserService { String show(Long id); }',
    'src/shop/UserServiceImpl.java': `package shop;
import shop.model.User;
import shop.repo.UserRepository;
import static shop.Text.trim;
class UserServiceImpl implements UserService {
  private final UserRepository users;
  UserServiceImpl(UserRepository users) { this.users = users; }
  @Override public String show(Long id) { return trim(users.findById(id).orElseThrow().name()); }
  List<String> cities() { return users.active().stream().map(User::getAddress).map(a -> a.city()).toList(); }
  void each() { for (var u : users.active()) u.name(); }
}`,
    'src/shop/Text.java': 'package shop;\nfinal class Text { static String trim(String s) { return s; } }',
    'src/shop/UserController.java': 'package shop;\nclass UserController {\n  @Autowired UserService service;\n  String get(Long id) { return service.show(id); }\n}',
  });
  assert.deepEqual(g.callees('UserController#UserController.get'), ['UserService#UserService.show@2', 'UserServiceImpl#UserServiceImpl.show@8 (override)']);
  assert.deepEqual(g.callees('UserServiceImpl#UserServiceImpl.show'), ['Text#Text.trim@2', 'User#User.name@5']);
  assert.deepEqual(g.callees('UserServiceImpl#UserServiceImpl.cities'), ['User#User.Address.city@6', 'UserRepository#UserRepository.active@3']);
  assert.deepEqual(g.callees('UserServiceImpl#UserServiceImpl.each'), ['User#User.name@5', 'UserRepository#UserRepository.active@3']);
});

test('overloads by their arguments, constructors, nested and anonymous classes, enums and records', async () => {
  const g = await graph({ 'A.java': `
class A {
  void put(String k) {}
  void put(int k) {}
  void put(B b, String... rest) {}
  void run() { put("a"); put(new B(1)); }
  void num() { put(3); }
  static class B { B(int n) {} void go() {} }
  void anon() { Runnable r = new Job() { public void run() { helper(); } void helper() {} }; }
  void all() { for (Color c : Color.values()) c.hex(); Color.RED.hex(); new P(new B(2)).b().go(); }
}
abstract class Job { abstract void run(); }
enum Color { RED("f"); Color(String s) {} String hex() { return ""; } }
record P(A.B b) {}
` });
  assert.deepEqual(g.callees('A#A.run'), ['A#A.B.B@8', 'A#A.put@3', 'A#A.put@5']);
  assert.deepEqual(g.callees('A#A.num'), ['A#A.put@4']);
  assert.deepEqual(g.callees('A#A.all'), ['A#A.B.B@8', 'A#A.B.go@8', 'A#Color.hex@13']);
  assert.ok(g.callees('A#').includes('A#Color.Color@13'), 'an enum constant calls its constructor');
});

test('an unknown receiver is unseen, not linked by name', async () => {
  const g = await graph({ 'A.java': 'class A { void close() {} void use(Outside o) { o.thing().close(); } }' });
  assert.deepEqual(g.callees('A#A.use'), []);
  assert.deepEqual(g.unseen, ['A#A.use close']);
});

test('a variable named like the method that fills it, and a Lombok getter over an interface', async () => {
  const g = await graph({ 'A.java': `
class A {
  String clean(String s) { return s; }
  void run(Item i) { String clean = clean("a"); i.getName(); }
}
interface Named { String getName(); }
@Data class Item implements Named { private String name; }` });
  assert.deepEqual(g.callees('A#A.run'), ['A#A.clean@3', 'A#Named.getName@6']);
});
