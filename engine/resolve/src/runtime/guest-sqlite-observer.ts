import { createHash } from "node:crypto";
import type { SqliteSnapshot } from "./sqlite-state-observation.js";

/** Root-owned observer executed by the host through Docker exec while the
 * target is held or after the traced tree is quiescent. `-I -S` prevents guest
 * source and environment from replacing the pinned standard-library modules. */
export const GUEST_SQLITE_OBSERVER_SCRIPT = `import base64,hashlib,json,os,re,sqlite3,stat,sys
path=sys.argv[1]
if not re.fullmatch(r'/(?:tmp|home/resolve)/[A-Za-z0-9_./-]+\\.(?:db|sqlite|sqlite3)',path) or '..' in path.split('/'):
 raise RuntimeError('invalid guest SQLite path')
def digest(value):
 return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False).encode()).hexdigest()
def checked(path):
 parts=path.split('/')[1:]
 current=''
 for part in parts:
  current+='/'+part
  try: info=os.lstat(current)
  except FileNotFoundError: return False
  if stat.S_ISLNK(info.st_mode): raise RuntimeError('symlink in SQLite path')
  if current==path:
   if not stat.S_ISREG(info.st_mode) or info.st_size>16000000: raise RuntimeError('unsupported SQLite artifact')
  elif not stat.S_ISDIR(info.st_mode): raise RuntimeError('non-directory SQLite parent')
 return True
present=checked(path)
for suffix in ('-wal','-shm','-journal'):
 if checked(path+suffix) and not present: raise RuntimeError('orphaned SQLite journal')
if not present:
 print(json.dumps({'status':'absent','schemaSha256':None,'contentSha256':None,'tableCount':0,'rowCount':0},separators=(',',':')))
 sys.exit(0)
db=sqlite3.connect('file:'+path+'?mode=ro',uri=True)
try:
 db.execute('pragma query_only=on')
 db.execute('pragma trusted_schema=off')
 db.execute('begin')
 schema=db.execute("select type,name,sql from sqlite_schema where type in ('table','index','view','trigger') order by type,name").fetchall()
 if len(schema)>64 or any(t not in ('table','index') or t=='table' and (not sql or re.match(r'CREATE\\s+VIRTUAL\\s+TABLE\\b',sql,re.I)) for t,n,sql in schema):
  raise RuntimeError('unsupported SQLite schema')
 rows=[];count=0;size=0
 def encode(value):
  if isinstance(value,bytes): return {'$sqliteBlob':base64.b64encode(value).decode()}
  if isinstance(value,int): return {'$sqliteInt64':str(value)}
  return value
 for typ,name,sql in schema:
  if typ!='table': continue
  hashes=[]
  for row in db.execute('select * from "'+name.replace('"','""')+'"'):
   count+=1
   if count>10000: raise RuntimeError('SQLite row bound exceeded')
   encoded=[encode(value) for value in row]
   size+=len(json.dumps(encoded,ensure_ascii=False,allow_nan=False))
   if size>4000000: raise RuntimeError('SQLite byte bound exceeded')
   hashes.append(digest(encoded))
  rows.append({'table':name,'values':sorted(hashes)})
 db.execute('commit')
 print(json.dumps({'status':'present','schemaSha256':digest(schema),'contentSha256':digest({'schema':schema,'rows':rows}),'tableCount':len(rows),'rowCount':count},separators=(',',':')))
finally: db.close()
`;

export const GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256 = createHash("sha256").update(GUEST_SQLITE_OBSERVER_SCRIPT).digest("hex");

export function parseGuestSqliteSnapshot(stdout: string): SqliteSnapshot {
  if (Buffer.byteLength(stdout) > 2048) throw new Error("Guest SQLite observer output exceeds its bound.");
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { throw new Error("Guest SQLite observer did not return JSON."); }
  const item = value as Partial<SqliteSnapshot> | null;
  if (!item || !["absent", "present"].includes(item.status ?? "") || !Number.isSafeInteger(item.tableCount) || !Number.isSafeInteger(item.rowCount) || item.tableCount! < 0 || item.tableCount! > 64 || item.rowCount! < 0 || item.rowCount! > 10_000 || item.status === "absent" && (item.schemaSha256 !== null || item.contentSha256 !== null || item.tableCount !== 0 || item.rowCount !== 0) || item.status === "present" && (![item.schemaSha256, item.contentSha256].every(value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)))) throw new Error("Guest SQLite observer returned an invalid snapshot.");
  return item as SqliteSnapshot;
}
