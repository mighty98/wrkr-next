import {assessRedaction} from './evidence.mjs';

/** A reviewed process environment for an owned HTTP service session.
 *
 * Each variable is either a literal synthetic, non-secret configuration string
 * or the exact placeholder {{value:name}} naming a value the wrkr generates
 * inside the session, such as the API key a service reads at startup and then
 * expects in a request header. The reviewed plan, receipts and digests carry
 * only the placeholder, never the generated value. Loader, proxy, home, locale,
 * runtime-instrumentation and engine-owned variables stay owned by the session. */
export const serviceLaunchEnvironmentLimits=Object.freeze({values:8,variables:16,literal:512});
export const ownedServiceValueKinds=Object.freeze(['email','password','token']);
const valueName=/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const placeholder=/^{{value:([A-Za-z][A-Za-z0-9_.-]{0,63})}}$/;
const environmentName=/^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const protectedName=/^(?:PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|HOSTNAME|TERM|TMPDIR|TMP|TEMP|IFS|ENV|BASH_ENV|CDPATH|TZ|LANG|LANGUAGE|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|CLASSPATH|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|PHPRC|PHP_INI_SCAN_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|GOPATH|GOROOT|GOFLAGS|GODEBUG|GOCOVERDIR|GOTOOLCHAIN|RUSTFLAGS)$|^(?:LD_|DYLD_|LC_|PYTHON|RUBY|GEM_|BUNDLE_|PERL5|SSL_CERT_|OTEL_|WORLDS_|DOCKER_|GIT_)|PROXY/i;
const credentialName=/(?:secret|token|password|credential|authorization|api[-_]?key)/i;
const plain=value=>Boolean(value)&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype;

/** A variable the reviewed environment may set: a portable name the session does not own. */
export function serviceEnvironmentNameAllowed(name){return typeof name==='string'&&environmentName.test(name)&&!protectedName.test(name);}

/** Admits a reviewed launch environment. `declared` names owned values another
 * part of the same input (its state bootstrap) generates; they may be referenced
 * too. A declared value no variable sets may still be sent, for example as a
 * well-formed key the service never issued. */
export function admitServiceLaunchEnvironment(value,declared=[]){
  const limits=serviceLaunchEnvironmentLimits;
  if(!plain(value)||Object.keys(value).sort().join()!=='values,variables'||!Array.isArray(value.values)||value.values.length>limits.values||!plain(value.variables))throw new Error('A service launch environment is generated values and bounded variables');
  const names=new Set(declared);
  const values=value.values.map(item=>{
    if(!plain(item)||Object.keys(item).sort().join()!=='kind,name'||typeof item.name!=='string'||!valueName.test(item.name)||!ownedServiceValueKinds.includes(item.kind)||names.has(item.name))throw new Error('Invalid generated launch value');
    names.add(item.name);return {name:item.name,kind:item.kind};
  });
  const entries=Object.entries(value.variables),seen=new Set();
  if(entries.length<1||entries.length>limits.variables)throw new Error('A service launch environment sets one to sixteen variables');
  for(const [key,item] of entries){
    if(!serviceEnvironmentNameAllowed(key)||seen.has(key.toUpperCase()))throw new Error('Launch environment variable is invalid or owned by the service session');
    seen.add(key.toUpperCase());
    if(typeof item!=='string')throw new Error('Launch environment values are strings');
    const match=placeholder.exec(item);
    if(match){if(!names.has(match[1]))throw new Error('Launch environment refers to an undeclared generated value');continue;}
    if(credentialName.test(key))throw new Error('A credential launch variable must use a generated value');
    if(item.length>limits.literal||!/^[\x20-\x7e]*$/.test(item)||item.includes('{{')||assessRedaction(item)!=='passed')throw new Error('Launch environment literals must be bounded synthetic printable values');
  }
  return {values,variables:Object.fromEntries(entries)};
}
