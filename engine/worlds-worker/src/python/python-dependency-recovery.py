"""Worker-owned dependency compatibility probe; never executes on the host."""
import ast, hashlib, importlib.metadata as metadata, json, os, pathlib, re, subprocess, sys, tempfile, urllib.request, zipfile
import sysconfig
if sys.flags.no_site:
    for key in ('purelib','platlib'):
        location=sysconfig.get_paths()[key]
        if location not in sys.path: sys.path.append(location)
from pip._vendor.packaging.version import Version, InvalidVersion
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.specifiers import SpecifierSet
from pip._vendor.packaging.tags import sys_tags
from pip._vendor.packaging.utils import parse_wheel_filename, canonicalize_name

ROOT = '/tmp/worlds-dependency-recovery'
def read_json(url, limit=8*1024*1024):
    with urllib.request.urlopen(url, timeout=30) as response:
        data = response.read(limit+1)
    if len(data)>limit: raise RuntimeError('Dependency registry metadata budget exceeded')
    return json.loads(data)

def plan(data):
    os.makedirs(ROOT, exist_ok=True)
    source=pathlib.Path(data['absoluteImporter']).read_bytes()
    if hashlib.sha256(source).hexdigest()!=data['importerDigest']: raise RuntimeError('Source importer digest mismatch')
    tree=ast.parse(source)
    if not any(isinstance(node,ast.ImportFrom) and node.level==0 and node.module==data['module'] and any(alias.name==data['symbol'] for alias in node.names) for node in ast.walk(tree)):
        raise RuntimeError('Missing API is not a committed literal import edge')
    top_module=data['module'].split('.')[0]
    distributions=list(metadata.distributions())
    owners={canonicalize_name(name) for name in metadata.packages_distributions().get(top_module,[])}
    if not owners:
        owners={canonicalize_name(dist.metadata['Name']) for dist in distributions if any(str(file)==top_module+'.py' or str(file).startswith(top_module+'/') for file in (dist.files or []))}
    if len(owners)!=1: raise RuntimeError('Import ownership requires one installed distribution')
    owner=next(iter(owners)); current=metadata.version(owner)
    installed={canonicalize_name(dist.metadata['Name']):dist.version for dist in distributions}
    incoming=[]
    for dist in distributions:
        for value in dist.requires or []:
            requirement=Requirement(value)
            if canonicalize_name(requirement.name)!=owner: continue
            # Extra-dependent restrictions are retained conservatively too.
            if requirement.marker and 'extra' not in str(requirement.marker) and not requirement.marker.evaluate(): continue
            incoming.append({'distribution':dist.metadata['Name'],'requirement':value,'specifier':str(requirement.specifier)})
    report=json.loads(pathlib.Path('/opt/worlds/python-install.json').read_text())
    project=[item for item in report['install'] if item.get('download_info',{}).get('url','').startswith('file:') and item.get('requested')]
    if len(project)!=1: raise RuntimeError('Recovery requires one observed local project installation')
    project_name=canonicalize_name(project[0]['metadata']['name'])
    if project_name==owner: raise RuntimeError('Source-owned product API cannot be replaced by a dependency release')
    if os.path.realpath(urllib.request.url2pathname(urllib.parse.urlparse(project[0]['download_info']['url']).path))!=os.path.realpath(data['absoluteProject']): raise RuntimeError('Installed project owner differs from admitted manifest')
    artifacts=[]
    for item in report['install']:
        name=canonicalize_name(item['metadata']['name'])
        if name==project_name: continue
        info=item['download_info']; url=info['url']; checksum=info.get('archive_info',{}).get('hashes',{}).get('sha256')
        if not url.startswith('https://files.pythonhosted.org/') or not url.split('?')[0].endswith('.whl') or not re.fullmatch('[a-f0-9]{64}',checksum or ''):
            raise RuntimeError('Recovery currently requires hash-bound public wheels for every replaced installation artifact')
        artifacts.append({'name':name,'version':item['metadata']['version'],'url':url,'sha256':checksum})
    index=read_json('https://pypi.org/pypi/'+owner+'/json')
    releases=[]
    for text,files in index['releases'].items():
        try: version=Version(text)
        except InvalidVersion: continue
        if version.is_prerelease or version.is_devrelease or text==current or not all(SpecifierSet(item['specifier']).contains(version) for item in incoming): continue
        releases.append((version,text,files))
    releases.sort(reverse=True,key=lambda item:item[0])
    # Bounded release-line sampling is explicitly first-verified, never claimed
    # to identify the newest compatible release after skipping untested ones.
    frontiers=[]; seen=set()
    for item in releases:
        line=(item[0].major,item[0].minor) if item[0].major==0 else (item[0].major,)
        if line not in seen: seen.add(line); frontiers.append(item)
    candidates=(frontiers+[item for item in releases if item not in frontiers])[:data['maxCandidates']]
    tags=set(sys_tags()); downloaded=[]; skipped=[]; total=0
    for version,text,files in candidates:
        options=[]
        for item in files:
            if item.get('yanked') or item.get('packagetype')!='bdist_wheel': continue
            if item.get('requires_python') and not SpecifierSet(item['requires_python']).contains('.'.join(map(str,sys.version_info[:3]))): continue
            try: _,_,_,wheel_tags=parse_wheel_filename(item['filename'])
            except Exception: continue
            if tags.isdisjoint(wheel_tags): continue
            if not item['url'].startswith('https://files.pythonhosted.org/') or not re.fullmatch('[a-f0-9]{64}',item['digests'].get('sha256','')): continue
            options.append(item)
        if not options: skipped.append({'version':text,'reason':'no-compatible-hash-bound-wheel'});continue
        item=sorted(options,key=lambda item:(item.get('size',0),item['filename']))[0]
        if item.get('size',data['maxBytes']+1)+total>data['maxBytes']: skipped.append({'version':text,'reason':'download-budget-exhausted'});continue
        with urllib.request.urlopen(item['url'],timeout=30) as response: wheel=response.read(data['maxBytes']-total+1)
        total+=len(wheel)
        if total>data['maxBytes']: raise RuntimeError('Wheel download budget exceeded')
        if hashlib.sha256(wheel).hexdigest()!=item['digests']['sha256']: raise RuntimeError('Wheel digest mismatch')
        destination=os.path.join(ROOT,item['filename']);pathlib.Path(destination).write_bytes(wheel)
        downloaded.append({'name':owner,'version':text,'url':item['url'],'sha256':item['digests']['sha256'],'file':destination})
    result={**data,'owner':owner,'originalVersion':current,'incomingConstraints':incoming,'projectName':project_name,'installed':installed,'artifacts':artifacts,'candidates':downloaded,'skipped':skipped,'downloadedBytes':total,'selectionPolicy':'first-verified-release-line-frontier-v1','totalEligibleReleases':len(releases),'pythonVersion':'.'.join(map(str,sys.version_info[:3]))}
    pathlib.Path(ROOT+'/plan.json').write_text(json.dumps(result))
    print(json.dumps({'owner':owner,'originalVersion':current,'candidates':len(downloaded),'downloadedBytes':total,'selectionPolicy':result['selectionPolicy']}))

def probe():
    data=json.loads(pathlib.Path(ROOT+'/plan.json').read_text()); observations=[];selected=None
    program="import importlib,json,sys;sys.path.insert(0,sys.argv[1]);m=importlib.import_module(sys.argv[2]);getattr(m,sys.argv[3]);print(json.dumps({'moduleFile':m.__file__,'symbolPresent':True}))"
    for item in data['candidates']:
        directory=tempfile.mkdtemp(prefix='candidate-',dir=ROOT)
        with zipfile.ZipFile(item['file']) as archive:
            if len(archive.infolist())>20000 or sum(info.file_size for info in archive.infolist())>67108864:
                observations.append({'version':item['version'],'wheelSha256':item['sha256'],'status':'extraction-budget-exhausted'});continue
            for info in archive.infolist():
                target=os.path.realpath(os.path.join(directory,info.filename))
                if os.path.commonpath([directory,target])!=directory or (info.external_attr>>16)&0o170000==0o120000: raise RuntimeError('Unsafe wheel member')
            written=0
            for info in archive.infolist():
                if any(part in ('','..','.') for part in info.filename.rstrip('/').split('/')): raise RuntimeError('Unsafe wheel member path')
                target=os.path.join(directory,info.filename)
                if info.is_dir(): os.makedirs(target,exist_ok=True);continue
                os.makedirs(os.path.dirname(target),exist_ok=True)
                with archive.open(info) as input_file,open(target,'xb') as output_file:
                    while True:
                        chunk=input_file.read(65536)
                        if not chunk: break
                        written+=len(chunk)
                        if written>67108864: raise RuntimeError('Wheel extraction byte budget exceeded')
                        output_file.write(chunk)
        result=subprocess.run([sys.executable,'-I','-c',program,directory,data['module'],data['symbol']],capture_output=True,text=True,timeout=20)
        observation={'version':item['version'],'wheelSha256':item['sha256'],'exitCode':result.returncode,'stdout':result.stdout[-4096:],'stderr':result.stderr[-4096:]};observations.append(observation)
        if result.returncode==0:
            observed=json.loads(result.stdout)
            if os.path.commonpath([directory,os.path.realpath(observed['moduleFile'])])!=directory: raise RuntimeError('Probe resolved a different installed dependency')
            selected={key:value for key,value in item.items() if key!='file'};break
    profile=None
    if selected:
        artifacts=[item for item in data['artifacts'] if item['name']!=data['owner']]+[selected]
        installed={**data['installed'],data['owner']:selected['version']};installed.pop(data['projectName'],None)
        profile={'kind':'PythonDependencyCompatibilityProfile','version':1,'projectDirectory':data['projectDirectory'],'importerPath':data['importerPath'],'importerDigest':'sha256:'+data['importerDigest'],'module':data['module'],'symbol':data['symbol'],'projectName':data['projectName'],'pythonVersion':data['pythonVersion'],'originalDependency':{'name':data['owner'],'version':data['originalVersion']},'selectedDependency':selected,'installedVersions':installed,'artifacts':sorted(artifacts,key=lambda item:item['name']),'incomingConstraints':data['incomingConstraints'],'selectionPolicy':data['selectionPolicy'],'probeNetwork':'none','probeIsolationPolicy':'python-isolated-planning-disconnected-probe-v2','observations':observations,'skipped':data['skipped'],'totalEligibleReleases':data['totalEligibleReleases'],'downloadedBytes':data['downloadedBytes']}
    print(json.dumps({'status':'profile-verified' if profile else 'candidate-budget-exhausted','profile':profile,'observations':observations,'skipped':data['skipped']}))

if sys.argv[1]=='plan': plan(json.loads(sys.argv[2]))
elif sys.argv[1]=='probe': probe()
else: raise RuntimeError('Unknown owned recovery phase')
