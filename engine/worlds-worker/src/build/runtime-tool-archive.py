"""Validate a relocatable tool archive into a normalized OCI layer, never a host tree.
Shares the bounded tar/lstat-free data approach of build-artifact-extract and the
in-root link policy of vz-rootfs-extract. No archive-supplied code executes.
"""
import contextlib, gzip, hashlib, json, os, pathlib, posixpath, sys, tarfile
arguments=sys.argv[1:]
describe_only=arguments[-1:] == ['--describe-only']
if describe_only: arguments=arguments[:-1]
archive_path, output, report = arguments
if describe_only and output != '-': raise ValueError('description has no layer output path')
MAX_STREAM=128*1024*1024; MAX_FILE=32*1024*1024; MAX_FILES=20000; MAX_TOTAL=96*1024*1024
class Bounded:
    def __init__(self, source): self.source=source; self.count=0
    def read(self,n=-1):
        if n<0: raise ValueError('unbounded archive read')
        data=self.source.read(min(n,MAX_STREAM-self.count+1)); self.count+=len(data)
        if self.count>MAX_STREAM: raise ValueError('expanded archive capacity')
        return data
class Hashed:
    def __init__(self, source): self.source=source; self.hash=hashlib.sha256(); self.count=0; self.header=b''
    def read(self,n=-1):
        if n<0: raise ValueError('unbounded member read')
        data=self.source.read(n); self.header=(self.header+data)[:64]; self.hash.update(data); self.count+=len(data); return data
class LayerSink:
    def __init__(self, target): self.target=target; self.hash=hashlib.sha256(); self.count=0
    def write(self,data):
        if self.count+len(data)>MAX_STREAM: raise ValueError('normalized layer capacity')
        self.hash.update(data); self.count+=len(data)
        if self.target is not None: self.target.write(data)
        return len(data)

def name_ok(name):
    return isinstance(name,str) and 0<len(name.encode())<=4096 and '\\' not in name and not any(ord(c)<32 for c in name) and len(name.split('/'))<=40 and all(p not in ('','.','..') for p in name.split('/')) and name.split('/')[0]=='python'
def ti(name,mode,kind=tarfile.REGTYPE,size=0,link=''):
    x=tarfile.TarInfo(name); x.mode=mode; x.uid=x.gid=x.mtime=0; x.uname=x.gname=''; x.type=kind; x.size=size; x.linkname=link; return x
entries={}; directories=set(); links={}; records=[]; total=0
try:
    with open(archive_path,'rb') as compressed, gzip.GzipFile(fileobj=compressed) as gz, (contextlib.nullcontext(None) if describe_only else open(output,'xb')) as destination:
        if destination is not None: os.chmod(output,0o600)
        out=LayerSink(destination)
        with tarfile.open(fileobj=Bounded(gz),mode='r|') as src, tarfile.open(fileobj=out,mode='w|',format=tarfile.PAX_FORMAT) as dst:
            for m in src:
                name=m.name.rstrip('/')
                if len(entries)>=MAX_FILES or not name_ok(name) or name in entries: raise ValueError('invalid or duplicate tool member')
                if m.pax_headers or m.issparse() or not (m.isfile() or m.isdir() or m.issym()): raise ValueError('unsupported tool member metadata/type')
                if m.size<0 or m.size>MAX_FILE: raise ValueError('tool member capacity')
                kind='directory' if m.isdir() else 'symlink' if m.issym() else 'file'; entries[name]=kind
                parts=name.split('/')
                for i in range(1,len(parts)): directories.add('/'.join(parts[:i]))
                if m.isdir(): directories.add(name); continue
                if m.issym():
                    value=m.linkname
                    if not value or value.startswith('/') or len(value.encode())>4096 or '\\' in value or any(ord(c)<32 for c in value): raise ValueError('invalid tool link')
                    links[name]=value; continue
                total+=m.size
                if total>MAX_TOTAL: raise ValueError('tool total capacity')
                mode=0o755 if m.mode&0o111 else 0o644
                stream=Hashed(src.extractfile(m)); dst.addfile(ti(name,mode,size=m.size),stream)
                if stream.count!=m.size: raise ValueError('truncated member')
                record={'path':name,'kind':'file','size':m.size,'mode':mode,'digest':'sha256:'+stream.hash.hexdigest()}
                if stream.header[:4]==b'\x7fELF':
                    if len(stream.header)<20 or stream.header[5] not in (1,2): raise ValueError('invalid ELF header')
                    record['elf']={'class':stream.header[4],'encoding':stream.header[5],'machine':int.from_bytes(stream.header[18:20], 'little' if stream.header[5]==1 else 'big')}
                records.append(record)
            if any(entries.get(d,'directory')!='directory' for d in directories): raise ValueError('tool member uses link/file parent')
            for name in sorted(directories):
                dst.addfile(ti(name,0o755,tarfile.DIRTYPE)); records.append({'path':name,'kind':'directory','mode':0o755})
            for name,value in sorted(links.items()):
                pending=name.split('/'); stack=[]; count=0
                while pending:
                    part=pending.pop(0)
                    if part in ('','.'): continue
                    if part=='..':
                        if len(stack)<=1: raise ValueError('escaping tool symlink')
                        stack.pop(); continue
                    stack.append(part); ref='/'.join(stack)
                    if ref in links:
                        count+=1
                        if count>100: raise ValueError('cyclic tool symlink')
                        stack.pop(); pending=links[ref].split('/')+pending
                if '/'.join(stack) not in entries and '/'.join(stack) not in directories: raise ValueError('dangling tool symlink')
                dst.addfile(ti(name,0o777,tarfile.SYMTYPE,link=value)); records.append({'path':name,'kind':'symlink','target':value,'mode':0o777})
        if destination is not None: destination.flush(); os.fsync(destination.fileno())
    encoded=json.dumps({'policy':'runtime-tool-archive-v1','files':sorted(records,key=lambda r:r['path']),'totalBytes':total,'archiveEntries':len(entries)})
    if len(encoded.encode())>16*1024*1024: raise ValueError('tool manifest capacity')
    with open(report,'x') as f: f.write(encoded)
    os.chmod(report,0o600)
    print(json.dumps({'digest':'sha256:'+out.hash.hexdigest(),'bytes':out.count}))
except BaseException:
    for p in ([report] if describe_only else [output,report]):
        try: os.unlink(p)
        except FileNotFoundError: pass
    raise
