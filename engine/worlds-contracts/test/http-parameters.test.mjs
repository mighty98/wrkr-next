import test from 'node:test';
import assert from 'node:assert/strict';
import {compileHttpParameters} from '../src/http-parameters.mjs';
const parameter=(name,schema,extra={})=>({in:'query',name,required:true,schema,...extra});
test('parameter decoding preserves repeated arrays, encoded delimiters, types and missing optional values',()=>{
 const decoder=compileHttpParameters([parameter('tag',{type:'array',items:{type:'string'},minItems:2}),parameter('count',{type:'integer',minimum:1}),parameter('enabled',{type:'boolean'}),parameter('optional',{type:'string'},{required:false})]);
 assert.deepEqual(decoder.decode({searchParams:new URLSearchParams('tag=a%2Cb&tag=c%2Bd&count=2&enabled=false')}),{query:{tag:['a,b','c+d'],count:2,enabled:false},headers:{},params:{}});
 for(const query of ['tag=a&count=2&enabled=false','tag=a&tag=b&count=2&count=3&enabled=false','tag=a&tag=b&count=02&enabled=false','tag=a&tag=b&count=1.1&enabled=false','tag=a&tag=b&count=9007199254740993&enabled=false','tag=a&tag=b&count=2&enabled=False','tag=a&tag=b&count=2'])assert.throws(()=>decoder.decode({searchParams:new URLSearchParams(query)}),/invalid/);
});
test('header/path decoding validates values, rejects duplicate headers and enforces bounded input',()=>{
 const decoder=compileHttpParameters([parameter('X-Ids',{type:'array',items:{type:'integer'}},{in:'header'}),parameter('id',{type:'integer',minimum:1},{in:'path'})]);
 assert.deepEqual(decoder.decode({headers:{'x-ids':'1, 2'},rawHeaders:['X-Ids','1, 2'],params:{id:'3'}}),{query:{},headers:{'x-ids':[1,2]},params:{id:3}});
 assert.throws(()=>decoder.decode({headers:{'x-ids':'1,2'},rawHeaders:['X-Ids','1','x-ids','2'],params:{id:'3'}}),/invalid/);
 const strings=compileHttpParameters([parameter('s',{type:'string'})]);assert.throws(()=>strings.decode({searchParams:new URLSearchParams({s:'a'.repeat(65537)})}),/invalid/);assert.throws(()=>strings.decode({searchParams:new URLSearchParams('s=')}),/invalid/);
 const empty=compileHttpParameters([parameter('s',{type:'string'},{allowEmptyValue:true})]);assert.equal(empty.decode({searchParams:new URLSearchParams('s=')}).query.s,'');
});
test('unsupported declarations and accessors refuse before decoder creation',()=>{
 for(const p of [parameter('s',{type:'object'}),parameter('s',{type:'array',items:{type:'string'}},{explode:false}),parameter('s',{type:'string'},{style:'deepObject'}),parameter('s',{type:'string'},{in:'path',required:false})])assert.throws(()=>compileHttpParameters([p]));
 assert.throws(()=>compileHttpParameters([parameter('X-A',{type:'string'},{in:'header'}),parameter('x-a',{type:'string'},{in:'header'})]),/Duplicate/);
 let called=false;const p=parameter('s',{type:'string'});Object.defineProperty(p,'schema',{get(){called=true;return {};},enumerable:true});assert.throws(()=>compileHttpParameters([p]));assert.equal(called,false);
});
