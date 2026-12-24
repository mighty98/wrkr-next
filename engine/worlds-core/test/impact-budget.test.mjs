import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {ImpactGraph} from '../src/evidence/evidence.mjs';import {contentDigest} from '../src/state/state.mjs';
test('unrecordable newly observed edge invalidates prior proof durably instead of preserving current status',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-impact-budget-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const file=path.join(directory,'impact.jsonl'),declaration={path:file,nodes:['web','worker'],edges:[]};
 let graph=new ImpactGraph({...declaration,journalMaxBytes:4096});graph.recordProof({claimId:'works',roots:['web'],coveredEdges:[],evidenceDigest:contentDigest('proof')});assert.equal(graph.proofStatus('works'),'current');
 assert.throws(()=>graph.observe({from:'web',to:'x'.repeat(4096),evidenceDigest:contentDigest('observed')}),e=>e.code==='JOURNAL_STORAGE_FULL');assert.equal(graph.proofStatus('works'),'invalidated');assert.ok(fs.statSync(file).size<=4096);graph.close();
 graph=new ImpactGraph(declaration);t.after(()=>graph.close());assert.equal(graph.proofStatus('works'),'invalidated');assert.throws(()=>graph.recordProof({claimId:'works',roots:['web'],coveredEdges:[],evidenceDigest:contentDigest('retry')}),e=>e.code==='JOURNAL_INCOMPLETE');
});
