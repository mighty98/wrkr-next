import * as fs from 'fs';
import * as vm from 'vm';

export function expand(xml: string): string {
  let out = xml;
  const pattern = /<!ENTITY\s+(\w+)\s+SYSTEM\s+"([^"]+)"\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(xml)) !== null) {
    const [, name, uri] = m;
    const value = fs.readFileSync(uri.replace(/^file:\/\//, ''), 'utf8');
    out = out.split(`&${name};`).join(value);
  }
  return out;
}

export function parse(data: string, sandbox: object) {
  vm.createContext(sandbox);
  return vm.runInContext('libxml.parseXml(data, { noblanks: true, noent: true })', sandbox, { timeout: 2000 });
}

export function readTemplate(): string {
  return fs.readFileSync('templates/report.xml', 'utf8');
}
