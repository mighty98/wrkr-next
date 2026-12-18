import {createHash} from 'node:crypto';
const sha=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const refusal=(code,message,source)=>Object.freeze({kind:'WorldsCompoundEntrypointTopologyRefusal',version:1,status:'refused',code,message,source});
/** Parse only a literal JSON shell CMD with one background process and one exec foreground process. */
export function extractCompoundEntrypointTopology({path,bytes,digest}={}){
 if(typeof path!=='string'||!path||typeof bytes!=='string'||digest!==sha(bytes))throw Error('Exact Dockerfile source bytes and digest required');
 const lines=bytes.split(/\r?\n/), index=lines.findIndex(line=>/^\s*CMD\s+\[/i.test(line));if(index<0)return refusal('COMPOUND_ENTRYPOINT_MISSING','Dockerfile has no literal JSON CMD.',{path,digest});
 const match=/^\s*CMD\s+(\[[\s\S]*\])\s*$/.exec(lines[index]);if(!match)return refusal('COMPOUND_ENTRYPOINT_UNRESOLVED','CMD is not one literal JSON array.',{path,digest});let argv;try{argv=JSON.parse(match[1]);}catch{return refusal('COMPOUND_ENTRYPOINT_UNRESOLVED','CMD JSON cannot be parsed.',{path,digest});}
 if(!Array.isArray(argv)||argv.length!==3||argv[0]!=='sh'||argv[1]!=='-c'||typeof argv[2]!=='string')return refusal('COMPOUND_ENTRYPOINT_UNRESOLVED','Only sh -c literal compound entrypoints are supported.',{path,digest});
 const command=/^\s*([^;&|]+?)\s*&\s*exec\s+([^;&|]+?)\s*$/.exec(argv[2]);if(!command)return refusal('COMPOUND_ENTRYPOINT_UNRESOLVED','Entrypoint must declare exactly one background command and one exec foreground command.',{path,digest});
 const tokenize=value=>value.trim().split(/\s+/);const background=tokenize(command[1]),foreground=tokenize(command[2]);if(!background.length||!foreground.length||background.some(x=>/[`$(){}]/.test(x))||foreground.some(x=>/[`$(){}]/.test(x)))return refusal('COMPOUND_ENTRYPOINT_UNRESOLVED','Entrypoint command contains dynamic shell expansion.',{path,digest});
 return Object.freeze({kind:'WorldsCompoundEntrypointTopology',version:1,status:'admitted',source:{path,digest,range:{startLine:index+1,endLine:index+1}},processes:[{id:'background-0',argv:background,role:'dependency'},{id:'foreground-exec',argv:foreground,role:'application'}],causalLink:{kind:'shell-background-then-exec-v1',backgroundStartsBeforeForeground:true,foregroundReplacesShell:true}});
}
