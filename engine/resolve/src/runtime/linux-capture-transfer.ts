import { createHash } from "node:crypto";

const artifactName = /^(?:boundary-(?:fabric|adapter)-ready|boundary-(?:fabric|adapter)-receipt\.json(?:\.failure)?|causal-events|collector-complete|collector-stderr|execution-timing\.json|exit-code|stdout|stderr|trace\.\d+)$/u;
const maxFiles = 4096;

/** One root-owned transfer after process-tree quiescence. The input directory
 * contains adapter keys and is deliberately never traversed or read. No target
 * supplied executable is used. Links, devices, unexpected names and oversized
 * output fail before any archive is admitted. */
export const LINUX_CAPTURE_TRANSFER_SCRIPT = `import os,sys,stat,json,base64,re
root=sys.argv[1]
limit=int(sys.argv[2])
names=sorted(os.listdir(root))
if len(names)>${maxFiles}: raise RuntimeError('Too many trace artifacts')
entries=[]
total=0
for name in names:
    path=os.path.join(root,name)
    info=os.lstat(path)
    if name=='input' and stat.S_ISDIR(info.st_mode):
        entries.append({'name':name,'kind':'d'})
        continue
    if not stat.S_ISREG(info.st_mode) or not re.fullmatch(${JSON.stringify(artifactName.source.slice(1, -1))},name):
        raise RuntimeError('Unknown linked or non-file trace artifact')
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode): raise RuntimeError('Trace artifact changed type')
        body=stream.read(limit-total+1)
    total+=len(body)
    if total>limit: raise RuntimeError('Raw trace exceeded its complete-evidence limit')
    entries.append({'name':name,'kind':'f','bodyBase64':base64.b64encode(body).decode('ascii')})
sys.stdout.write(json.dumps(entries,separators=(',',':')))
`;

export function decodeLinuxCaptureTransfer(stdout: string, limit: number): { files: Array<{ name: string; sha256: string; body: string }>; bytes: number } {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Process supervisor trace byte limit is invalid.");
  let entries: unknown;
  try { entries = JSON.parse(stdout); } catch { throw new Error("Process supervisor trace transfer is incomplete or invalid JSON."); }
  if (!Array.isArray(entries) || entries.length > maxFiles) throw new Error("Process supervisor trace transfer has an invalid inventory.");
  const names = new Set<string>(), files: Array<{ name: string; sha256: string; body: string }> = [];
  let bytes = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || typeof entry.name !== "string" || names.has(entry.name)) throw new Error("Process supervisor trace transfer has duplicate or invalid artifacts.");
    names.add(entry.name);
    if (entry.name === "input" && entry.kind === "d" && Object.keys(entry).sort().join(",") === "kind,name") continue;
    if (entry.kind !== "f" || !artifactName.test(entry.name) || typeof entry.bodyBase64 !== "string" || Object.keys(entry).sort().join(",") !== "bodyBase64,kind,name") throw new Error("Process supervisor trace transfer contains an unknown linked or non-file artifact.");
    if (entry.bodyBase64.length > Math.ceil((limit - bytes) / 3) * 4) throw new Error("Process supervisor raw trace exceeded its complete-evidence limit.");
    const raw = Buffer.from(entry.bodyBase64, "base64");
    if (raw.toString("base64") !== entry.bodyBase64) throw new Error("Process supervisor trace transfer has a noncanonical byte encoding.");
    bytes += raw.byteLength;
    if (bytes > limit) throw new Error("Process supervisor raw trace exceeded its complete-evidence limit.");
    const body = raw.toString("utf8");
    if (!Buffer.from(body, "utf8").equals(raw)) throw new Error("Process supervisor trace contains non-UTF-8 bytes; lossy evidence decoding is forbidden.");
    files.push({ name: entry.name, sha256: createHash("sha256").update(body).digest("hex"), body });
  }
  files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { files, bytes };
}
