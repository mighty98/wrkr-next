import { spawn } from "node:child_process";
import { hostChildEnv, hostPython } from "../host-platform.js";
import type { TopologySourceObservation } from "./topology-packs.js";

type Facts = Pick<TopologySourceObservation, "analysisGaps" | "symbols" | "localSymbolReferences" | "importedSymbolReferences" | "dynamicBoundaries"> & { finiteReflectionSites: Array<{ line: number; column: number; domain: string[] }> };

// This parser only reads pinned source bytes. Its result is a syntactic MAY
// graph: unresolved calls and reflection remain blocking, including methods
// inherited from a base class or supplied through dependency injection.
const parser = String.raw`
import ast, json, sys
if sys.implementation.name != 'cpython' or sys.version_info[:2] not in ((3,9),(3,10),(3,11),(3,12),(3,13),(3,14)):
 raise RuntimeError('unsupported parser')
raw = sys.stdin.buffer.read(1048577)
if len(raw) > 1048576: raise RuntimeError('source budget')
tree = ast.parse(raw, filename='<pinned-source>', mode='exec')
nodes = list(ast.walk(tree))
if len(nodes) > 50000: raise RuntimeError('AST budget')
defs = {}
symbols = []
def symbol(name, node, exported):
 if len(symbols) >= 4096: raise RuntimeError('symbol budget')
 if name in defs:
  defs[name]['startLine'] = min(defs[name]['startLine'], node.lineno)
  defs[name]['endLine'] = max(defs[name]['endLine'], node.end_lineno)
  return
 row = {'name':name, 'exportedName':name if exported else None, 'startLine':node.lineno, 'endLine':node.end_lineno, 'callableBody':True}
 symbols.append(row); defs[name] = row
for node in tree.body:
 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
  symbol(node.name, node, True)
 elif isinstance(node, ast.ClassDef):
  symbol(node.name, node, True)
  for member in node.body:
   if isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)):
    symbol(node.name + '.' + member.name, member, True)
imports = {}
for node in tree.body:
 if isinstance(node, ast.ImportFrom):
  specifier = '.' * node.level + (node.module or '')
  for alias in node.names:
   if alias.name != '*': imports[alias.asname or alias.name] = (specifier, alias.name)
 elif isinstance(node, ast.Import):
  for alias in node.names: imports[alias.asname or alias.name.split('.')[0]] = (alias.name, '*')
# Names bound to a framework proxy with a statically known shape. A plain read
# of such a receiver is a framework-defined access, not an app descriptor whose
# outbound effects are unobserved; only these exact flask globals are modeled.
framework_globals = {binding for binding, (spec, orig) in imports.items() if spec == 'flask' and orig in ('request', 'g', 'session')}
# Receiver expressions whose runtime type is a sealed built-in container or
# scalar. Their attributes are C-level and pure: no app code, no descriptor.
literal_receiver_types = (ast.Dict, ast.List, ast.Set, ast.Tuple, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp, ast.Constant, ast.JoinedStr)
# Attribute nodes that are the callee of a Call. Their descriptor concern is
# subsumed by that call's own resolution or its retained boundary, so a
# separate attribute boundary would only double a gap already accounted for.
call_func_attrs = set()
# Imported callables modeled as pure with respect to app resources: framework
# response/control builders, type markers, and effect-free stdlib constructors
# and parsers. A name may arrive as 'symbol' or 'module.attr'; both map to the
# leading binding. Anything that can perform I/O, run a passed-in callback, or
# reach an external system is deliberately omitted and keeps its boundary.
def pure_imported(spec, name):
 top = name.split('.')[0]
 if spec == 'flask': return top in ('jsonify', 'abort', 'redirect', 'url_for', 'make_response', 'Response')
 if spec == 'fastapi' or spec.startswith('fastapi.') or spec.startswith('starlette'): return top in ('HTTPException', 'Depends', 'Query', 'Path', 'Body', 'Header', 'Cookie', 'Form', 'File', 'Security', 'status', 'JSONResponse', 'Response', 'PlainTextResponse', 'HTMLResponse', 'ORJSONResponse', 'UJSONResponse')
 if spec == 'pydantic': return top in ('BaseModel', 'Field', 'field_validator', 'validator', 'model_validator', 'ConfigDict', 'constr', 'conint', 'confloat', 'conlist')
 if spec == 'datetime': return top in ('date', 'datetime', 'timedelta', 'time', 'timezone')
 if spec == 'decimal': return top in ('Decimal', 'localcontext', 'getcontext')
 if spec == 're': return top in ('compile', 'match', 'search', 'fullmatch', 'findall', 'finditer', 'split', 'escape')
 if spec == 'json': return top in ('dumps', 'loads')
 if spec == 'uuid': return top in ('UUID', 'uuid1', 'uuid3', 'uuid4', 'uuid5')
 if spec == 'dataclasses': return top in ('dataclass', 'field', 'asdict', 'astuple', 'replace', 'make_dataclass')
 if spec == 'collections': return top in ('OrderedDict', 'defaultdict', 'Counter', 'deque', 'namedtuple', 'ChainMap')
 if spec == 'functools': return top in ('partial', 'lru_cache', 'cache', 'wraps', 'cached_property')
 if spec in ('math', 'itertools', 'typing', 'typing_extensions', 'operator'): return True
 if spec == 'enum': return top in ('Enum', 'IntEnum', 'StrEnum', 'Flag', 'IntFlag', 'auto', 'unique')
 if spec == 'threading': return top in ('Lock', 'RLock', 'Event', 'Condition', 'Semaphore', 'BoundedSemaphore')
 if spec == 'hashlib': return top in ('sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'md5', 'blake2b', 'blake2s', 'new')
 if spec == 'base64': return top in ('b64encode', 'b64decode', 'urlsafe_b64encode', 'urlsafe_b64decode', 'b32encode', 'b32decode')
 if spec == 'hmac': return top in ('new', 'compare_digest')
 if spec == 'secrets': return top in ('token_hex', 'token_urlsafe', 'token_bytes', 'randbelow', 'choice', 'compare_digest')
 return False
parents = {child: node for node in nodes for child in ast.iter_child_nodes(node)}
finite_reflection_sites = []
def enclosing_scope(node):
 while node in parents:
  node = parents[node]
  if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): return node
 return None
def literal_domain(expression, position):
 if position == 0 and isinstance(expression, (ast.List, ast.Tuple, ast.Set)):
  values = expression.elts
 elif position == 1 and isinstance(expression, ast.Dict) and all(key is not None for key in expression.keys):
  values = expression.values
 else: return None
 if not 0 < len(values) <= 64 or any(not isinstance(value, ast.Constant) or not isinstance(value.value, str) or not value.value or len(value.value) > 256 for value in values): return None
 return sorted(set(value.value for value in values))
def finite_reflection_domain(call):
 if len(call.args) < 2 or not isinstance(call.args[1], ast.Name): return None
 name = call.args[1].id
 scope = enclosing_scope(call)
 if scope is None or isinstance(scope, ast.ClassDef): return None
 # The loop variable must be bound once. Assignments, destructuring aliases,
 # nonlocal/global declarations or escaping collection references are unknown.
 if sum(isinstance(item, ast.Name) and item.id == name and isinstance(item.ctx, ast.Store) for item in ast.walk(scope)) != 1: return None
 cursor = call
 while cursor in parents and cursor is not scope:
  cursor = parents[cursor]
  loops = [cursor] if isinstance(cursor, (ast.For, ast.AsyncFor)) else cursor.generators if isinstance(cursor, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)) else []
  for loop in loops:
   target = loop.target
   iterator = loop.iter
   position = 0
   if isinstance(target, ast.Name) and target.id == name and isinstance(iterator, ast.Name): collection = iterator.id; reference = iterator
   elif isinstance(target, (ast.Tuple, ast.List)) and len(target.elts) == 2 and isinstance(target.elts[1], ast.Name) and target.elts[1].id == name and isinstance(iterator, ast.Call) and not iterator.args and not iterator.keywords and isinstance(iterator.func, ast.Attribute) and iterator.func.attr == 'items' and isinstance(iterator.func.value, ast.Name):
    collection = iterator.func.value.id; reference = iterator.func.value; position = 1
   else: continue
   if sum(isinstance(item, ast.Name) and item.id == collection and isinstance(item.ctx, ast.Store) for item in ast.walk(scope)) != 1: return None
   if any(isinstance(item, (ast.Global, ast.Nonlocal)) and collection in item.names for item in ast.walk(scope)): return None
   # Only the exact loop iterator may read the collection. This excludes
   # mutation, aliasing, callback escape and an opaque producer.
   if any(isinstance(item, ast.Name) and item.id == collection and isinstance(item.ctx, ast.Load) and item is not reference for item in ast.walk(scope)): return None
   for statement in scope.body:
    if getattr(statement, 'lineno', 0) >= getattr(cursor, 'lineno', call.lineno): break
    if isinstance(statement, ast.Assign) and len(statement.targets) == 1 and isinstance(statement.targets[0], ast.Name) and statement.targets[0].id == collection:
     return literal_domain(statement.value, position)
   return None
 return None
local = []; remote = []; boundaries = []
def emit_boundary(reason, owner):
 if len(boundaries) >= 4096: raise RuntimeError('boundary budget')
 row = {'reason':reason}
 if owner: row['sourceSymbol'] = owner
 boundaries.append(row)
if imports:
 emit_boundary('Python module imports may run initializers whose effects are not statically summarized.', None)
for definition in tree.body:
 if isinstance(definition, ast.ClassDef):
  emit_boundary('Python class construction or metaclass effects require runtime evidence.', None)
 elif isinstance(definition, (ast.FunctionDef, ast.AsyncFunctionDef)):
  args = definition.args.posonlyargs + definition.args.args + definition.args.kwonlyargs
  if definition.decorator_list or definition.args.defaults or any(x is not None for x in definition.args.kw_defaults) or definition.returns or any(x.annotation for x in args):
   emit_boundary('Python function decorators, defaults or annotations may run during module initialization.', None)
 elif not isinstance(definition, (ast.Import, ast.ImportFrom)) and not (isinstance(definition, ast.Expr) and isinstance(definition.value, ast.Constant) and isinstance(definition.value.value, str)):
  emit_boundary('Python module-level statement effects require runtime evidence.', None)
def walk(node, owner=None, cls=None):
 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
  owner = (cls + '.' if cls else '') + node.name
 elif isinstance(node, ast.ClassDef):
  cls = node.name; owner = node.name
 if isinstance(node, ast.Attribute) and owner and id(node) not in call_func_attrs:
  recv = node.value
  # A store or delete may run __setattr__/__delattr__ or a data descriptor, and
  # a load on an unknown receiver may run a property/__getattr__/descriptor, so
  # those keep the boundary. A load on a sealed built-in literal or a modeled
  # framework global cannot reach app code and is released.
  safe = isinstance(node.ctx, ast.Load) and (isinstance(recv, literal_receiver_types) or (isinstance(recv, ast.Name) and recv.id in framework_globals))
  if not safe:
   emit_boundary('Python attribute access may invoke a descriptor with unobserved effects.', owner)
 if isinstance(node, ast.Call):
  func = node.func
  if isinstance(func, ast.Attribute): call_func_attrs.add(id(func))
  name = func.id if isinstance(func, ast.Name) else None
  attr = func.attr if isinstance(func, ast.Attribute) else None
  source = func.value.id if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) else None
  specifier = None; imported = None; target = None
  if name == 'getattr' or attr == 'getattr':
   finite = finite_reflection_domain(node) if name == 'getattr' else None
   if finite:
    finite_reflection_sites.append({'line':node.lineno,'column':node.col_offset+1,'domain':finite})
    emit_boundary('Python attribute access may invoke a descriptor with unobserved effects.', owner)
   elif len(node.args) < 2 or not isinstance(node.args[1], ast.Constant) or not isinstance(node.args[1].value, str):
    emit_boundary('Python reflection selects a callable or boundary dynamically.', owner)
   else:
    emit_boundary('Python attribute access may invoke a descriptor with unobserved effects.', owner)
  elif name == '__import__' or source == 'importlib' and attr == 'import_module':
   if not node.args or not isinstance(node.args[0], ast.Constant) or not isinstance(node.args[0].value, str):
    emit_boundary('A Python module is selected dynamically and its consumer set cannot be resolved statically.', owner)
  if name in defs: target = name
  elif source == 'self' and cls and cls + '.' + (attr or '') in defs: target = cls + '.' + attr
  elif source in defs and source + '.' + (attr or '') in defs: target = source + '.' + attr
  elif name in imports: specifier, imported = imports[name]
  elif source in imports: specifier, imported = imports[source]; imported = attr if imported == '*' else imported + '.' + (attr or '')
  if owner and target:
   local.append({'from':owner, 'to':target, 'sites':[{'line':node.lineno,'column':node.col_offset+1,'use':'direct-call','enclosingCallable':{'line':node.lineno,'column':node.col_offset+1}}]})
  elif owner and specifier and imported:
   remote.append({'from':owner, 'specifier':specifier, 'imported':imported, 'sites':[{'line':node.lineno,'column':node.col_offset+1,'use':'direct-call','enclosingCallable':{'line':node.lineno,'column':node.col_offset+1}}]})
   # A relative specifier names an in-repo sibling: if it resolves, the imported
   # reference edge carries the target's real effects; if it does not, the host
   # already raises a blocking unresolved-import gap for that import. Either way
   # the boundary is redundant. A modeled pure framework/stdlib callable has no
   # app-resource effect. Every other imported call keeps its boundary.
   if not (specifier.startswith('.') or pure_imported(specifier, imported)):
    emit_boundary('Python imported call effects require a resolved source or runtime summary.', owner)
  elif owner and not (name in ('getattr','__import__') or source == 'importlib' and attr == 'import_module'):
   emit_boundary('Python call target or outbound effects cannot be resolved statically.', owner)
  elif not owner and not (name in ('getattr','__import__') or source == 'importlib' and attr == 'import_module'):
   emit_boundary('Python module initialization may execute an unobserved call.', None)
 for child in ast.iter_child_nodes(node):
  nested = isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
  declared = nested and (child.name in defs or bool(cls and cls + '.' + child.name in defs))
  if nested and child is not node and owner and not declared:
   emit_boundary('Nested Python callable can escape its source owner.', owner)
  walk(child, owner, cls)
walk(tree)
if len(local) + len(remote) > 16384: raise RuntimeError('reference budget')
for name in defs:
 emit_boundary('Python dynamic dispatch, descriptor, state and dataflow effects require selected-interpreter evidence.', name)
print(json.dumps({'symbols':symbols,'localSymbolReferences':local,'importedSymbolReferences':remote,'dynamicBoundaries':boundaries,'finiteReflectionSites':finite_reflection_sites}, separators=(',',':')))
`;

/** Parse source without importing or executing it. Parser failure retains the
 * conservative file envelope in the caller; this function grants no closure. */
export async function extractPythonSymbolFacts(source: Buffer): Promise<Facts> {
  if (source.length > 1048576) throw new Error("Python source symbol budget");
  const python = await hostPython();
  if (!python) throw new Error("Python source parser unavailable or source unsupported");
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(python.command, [...python.args, "-I", "-S", "-c", parser], { stdio: ["pipe", "pipe", "ignore"], env: hostChildEnv(), windowsHide: true });
    let stdout = "", size = 0, done = false;
    const finish = (error?: Error) => { if (done) return; done = true; clearTimeout(timer); if (error) { child.kill("SIGKILL"); reject(error); } else resolve(stdout); };
    const timer = setTimeout(() => finish(new Error("Python source parser deadline")), 5000);
    child.on("error", (error) => finish(error));
    child.stdout.on("data", (bytes: Buffer) => { size += bytes.length; if (size > 1048576) finish(new Error("Python source parser output budget")); else stdout += bytes.toString("utf8"); });
    child.on("close", (code) => finish(code === 0 ? undefined : new Error("Python source parser unavailable or source unsupported")));
    child.stdin.on("error", () => {}); child.stdin.end(source);
  });
  const value = JSON.parse(output) as Partial<Facts>;
  if (!Array.isArray(value.symbols) || !Array.isArray(value.localSymbolReferences) || !Array.isArray(value.importedSymbolReferences) || !Array.isArray(value.dynamicBoundaries) || !Array.isArray(value.finiteReflectionSites)) throw new Error("Python parser returned invalid facts");
  // Bind parser changes to the analysis context through the exported digest.
  return { analysisGaps: [], symbols: value.symbols, localSymbolReferences: value.localSymbolReferences, importedSymbolReferences: value.importedSymbolReferences, dynamicBoundaries: value.dynamicBoundaries, finiteReflectionSites: value.finiteReflectionSites };
}
