const base64ChunkBytes=48*1024;
export const MAX_EMBEDDED_FILE_BYTES=2*1024*1024;
export const MAX_EMBEDDED_FILE_COMMAND_BYTES=64*1024;

/** Worker-owned literal bytes, never shell source. Every RUN stays below the
 * Linux per-argument ceiling even when the complete file is much larger. */
export function embeddedFileBuildCommands({file,content,exclusive=false,after}={}) {
  if(typeof file!=='string'||!file||Buffer.byteLength(file)>4096||
    !/^[A-Za-z0-9_./-]+$/u.test(file)||file.split('/').includes('..')||
    !['string','object'].includes(typeof content)||
    !(typeof content==='string'||Buffer.isBuffer(content)||content instanceof Uint8Array)||
    typeof exclusive!=='boolean'||
    (after!==undefined&&(typeof after!=='string'||!after.trim()||/[\r\n\0]/u.test(after)))) {
    throw new Error('Invalid embedded build file');
  }
  const size=typeof content==='string'?Buffer.byteLength(content):content.byteLength;
  if(size>MAX_EMBEDDED_FILE_BYTES)throw new Error('Embedded build file exceeds byte limit');
  const bytes=Buffer.from(content);
  const encoded=bytes.toString('base64');
  const chunks=[];
  for(let offset=0;offset<encoded.length;offset+=base64ChunkBytes)chunks.push(encoded.slice(offset,offset+base64ChunkBytes));
  if(!chunks.length)chunks.push('');
  return chunks.map((chunk,index)=>{
    // noclobber applies only to the initial creation. A preexisting regular
    // file or symlink is never silently replaced in exclusive mode.
    const redirect=index===0?'>':'>>';
    const finish=index===chunks.length-1&&after!==undefined?` && ${after}`:'';
    const write=`printf '%s' '${chunk}' | base64 -d ${redirect} '${file}'`;
    const guarded=index===0&&exclusive?`test ! -e '${file}' && test ! -L '${file}' && (set -C; ${write})`:write;
    const command=`RUN ${guarded}${finish}`;
    if(Buffer.byteLength(command)>MAX_EMBEDDED_FILE_COMMAND_BYTES)throw new Error('Embedded build command exceeds byte limit');
    return command;
  });
}
