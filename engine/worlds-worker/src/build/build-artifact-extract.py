"""Bounded regular-file extraction for an explicitly selected stopped-image path.
No links, devices, ownership restoration, or archive-supplied execution.
"""
import hashlib, json, os, pathlib, sys, tarfile
root, basename, suffix_json = sys.argv[1:]
suffixes = json.loads(suffix_json)
MAX_ARCHIVE = 256 * 1024 * 1024
MAX_FILE = 16 * 1024 * 1024
class BoundedInput:
    def __init__(self): self.total = 0
    def read(self, size=-1):
        if size < 0: raise ValueError('Unbounded archive read refused')
        data = sys.stdin.buffer.read(min(size, MAX_ARCHIVE - self.total + 1))
        self.total += len(data)
        if self.total > MAX_ARCHIVE: raise ValueError('Artifact archive exceeds bound')
        return data
files, seen, total, count = [], set(), 0, 0
os.mkdir(root, 0o700)
with tarfile.open(fileobj=BoundedInput(), mode='r|') as archive:
    for member in archive:
        count += 1
        if count > 20000: raise ValueError('Artifact entry bound exceeded')
        name = member.name.rstrip('/')
        parts = name.split('/')
        if (not name or len(name.encode()) > 4096 or len(parts) > 40 or
            any(p in ('', '.', '..') for p in parts) or parts[0] != basename or
            '\\' in name or any(ord(c) < 32 for c in name) or name in seen):
            raise ValueError('Invalid or duplicate artifact path')
        seen.add(name)
        if member.isdir(): continue
        if not member.isfile() or member.issparse(): raise ValueError('Only regular artifact files are supported')
        if member.size < 0 or member.size > MAX_ARCHIVE: raise ValueError('Artifact member size bound')
        if suffixes and not any(name.endswith(s) for s in suffixes): continue
        total += member.size
        if member.size > MAX_FILE or total > 64 * 1024 * 1024: raise ValueError('Selected artifact size bound')
        destination = pathlib.Path(root).joinpath(*parts)
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        h, size = hashlib.sha256(), 0
        with archive.extractfile(member) as source, open(destination, 'xb') as out:
            while True:
                data = source.read(65536)
                if not data: break
                size += len(data)
                if size > member.size: raise ValueError('Artifact changed size')
                h.update(data); out.write(data)
            out.flush(); os.fsync(out.fileno())
        if size != member.size: raise ValueError('Truncated artifact')
        mode = 0o600 | (member.mode & 0o111)
        os.chmod(destination, mode)
        files.append({'path': name, 'size': size, 'mode': mode, 'digest': 'sha256:' + h.hexdigest()})
if not files: raise ValueError('No selected artifact files')
print(json.dumps({'files': sorted(files, key=lambda f: f['path']), 'totalBytes': total}))
