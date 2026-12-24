import test from 'node:test';
import assert from 'node:assert/strict';
import {compileStructuralSchema as compile} from '../src/structural-schema.mjs';
test('structural validation distinguishes absence/null, checks nested values and never coerces',()=>{const check=compile({type:'object',required:['items'],additionalProperties:false,properties:{items:{type:'array',minItems:1,items:{type:'object',required:['count'],properties:{count:{type:'integer',minimum:1}}}}}}).check;assert.equal(check({items:[{count:1}]}),true);for(const value of [{},{items:null},{items:[]},{items:[{count:'1'}]},{items:[{count:0}]},{items:[{}],extra:true}])assert.equal(check(value),false);assert.equal(compile({required:['x']}).check('non-object'),true);assert.equal(compile({type:['string','null']}).check(null),true);assert.equal(compile({type:'string',maxLength:1}).check('😀'),true);});
test('enum equality is structural and schemas cannot execute accessors or accept unsupported constraints',()=>{assert.equal(compile({enum:[{b:2,a:1}]}).check({a:1,b:2}),true);assert.equal(compile(false).check(null),false);assert.throws(()=>compile({pattern:'x'}),/Unsupported/);assert.throws(()=>compile({items:[]}),/object or boolean/);let called=false;const schema={get type(){called=true;return 'string';}};assert.throws(()=>compile(schema),/accessors/);assert.equal(called,false);const value={};value.self=value;assert.throws(()=>compile({}).check(value),/Cyclic/);});

test('plain JSON rejects sparse arrays disguised by named properties and array subclasses',()=>{
 const sparse=new Array(1);sparse.extra='value';const extended=['value'];extended.extra='other';class SpecialArray extends Array{}
 for(const value of [sparse,extended,new SpecialArray('value')])assert.throws(()=>compile(true).check(value),/arrays/);
 assert.equal(compile(true).check(['value']),true);
});
