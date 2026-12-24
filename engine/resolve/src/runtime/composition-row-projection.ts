import {z} from 'zod';

export const rowProjectionSchema=z.object({
  kind:z.literal('postgres-row-inspector-data@1'),
  fields:z.array(z.object({column:z.string().min(1).max(63),name:z.string().min(1).max(256),
    codec:z.enum(['text','boolean','safe-integer','utc-timestamp-ms'])}).strict()).min(1).max(64),
}).strict();
export type RowProjection=z.infer<typeof rowProjectionSchema>;

/** Explicit read-contract conversion, not SQL evaluation or inferred semantics.
 * Timestamp conversion deliberately models JS Date millisecond precision.
 * Raw PostgreSQL values remain in the separate authoritative state receipt. */
export function projectPostgresRow(raw:unknown,types:unknown,projection:RowProjection):unknown {
  if(!raw || typeof raw!=='object' || Array.isArray(raw) || !types || typeof types!=='object' || Array.isArray(types))throw new Error('Row projection requires a retained row and column types.');
  if(new Set(projection.fields.map(x=>x.name)).size!==projection.fields.length)throw new Error('Row projection repeats an output field.');
  const row=raw as Record<string,unknown>,columnTypes=types as Record<string,unknown>;
  const entries=projection.fields.map(field=>{
    if(!Object.hasOwn(row,field.column)||!Object.hasOwn(columnTypes,field.column))throw new Error('Row projection references an unobserved column.');
    const value=row[field.column],type=columnTypes[field.column];
    if(value!==null && typeof value!=='string')throw new Error('Row projection requires PostgreSQL text or NULL.');
    if(field.codec==='boolean' && type!=='boolean'
      || field.codec==='safe-integer' && !['smallint','integer','bigint'].includes(String(type))
      || field.codec==='utc-timestamp-ms' && !/^timestamp(?:\([0-6]\))? (?:with|without) time zone$/u.test(String(type)))throw new Error('Row projection codec differs from the observed database type.');
    if(value===null)return [field.name,{type:'null',value:null}];
    if(field.codec==='text')return [field.name,{type:'string',value}];
    if(field.codec==='boolean'){
      if(value!=='t'&&value!=='f')throw new Error('Invalid PostgreSQL boolean.');
      return [field.name,{type:'boolean',value:value==='t'}];
    }
    if(field.codec==='safe-integer'){
      if(!/^-?(?:0|[1-9][0-9]*)$/u.test(value) || !Number.isSafeInteger(Number(value)))throw new Error('PostgreSQL integer cannot be represented exactly.');
      return [field.name,{type:'number',value:Number(value)}];
    }
    const match=/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(\+00(?::00)?)?$/u.exec(value);
    if(!match || String(type).endsWith('with time zone')&&!match[4] || String(type).endsWith('without time zone')&&match[4])throw new Error('Timestamp is not in the frozen UTC PostgreSQL format.');
    const iso=`${match[1]}T${match[2]}.${(match[3]??'').padEnd(3,'0').slice(0,3)}Z`;
    if(!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString()!==iso)throw new Error('Invalid UTC timestamp.');
    return [field.name,{type:'date',value:iso}];
  });
  return {encoding:'resolve-inspector-data@1',root:{type:'object',entries}};
}
