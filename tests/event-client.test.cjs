'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {createEventConsumer}=require('../relay/event-client.cjs');
const event=(seq)=>({seq,id:'evt'+seq,type:'page.properties_updated',entity_id:'00000000-0000-4000-8000-000000000001'});
function harness(overrides={}){
  let disk=null;const calls=[];
  const make=()=>createEventConsumer({
    load:async()=>structuredClone(disk),save:async(s)=>{disk=structuredClone(s)},
    receive:async()=>[],reconcileRemote:async(e)=>{calls.push(e.seq);return true},
    reconcileLocal:async(id)=>{calls.push(id);return true},...overrides
  });
  return {make,calls,get:()=>disk};
}
test('idle means no reconciliation',async()=>{
  const h=harness();assert.equal(await h.make().pull(),0);assert.deepEqual(h.calls,[]);
});
test('remote cursor persists and resumes',async()=>{
  const seen=[];const h=harness({receive:async(after)=>{seen.push(after);return after===0?[event(1),event(4)]:[]}});
  assert.equal(await h.make().pull(),2);
  assert.equal(await h.make().pull(),0);
  assert.deepEqual(seen,[0,4]);assert.deepEqual(h.calls,[1,4]);
});
test('failed remote reconciliation does not ack or skip',async()=>{
  let allow=false;const h=harness({receive:async(after)=>[event(1),event(2)].filter(e=>e.seq>after),
    reconcileRemote:async(e)=>e.seq===1||allow});
  assert.equal(await h.make().pull(),1);assert.equal(h.get().cursor,1);
  allow=true;assert.equal(await h.make().pull(),1);assert.equal(h.get().cursor,2);
});
test('local queue survives restart and coalesces repeated events',async()=>{
  const h=harness();const a=h.make();
  await Promise.all([a.enqueueLocal('task-a'),a.enqueueLocal('task-a')]);
  assert.deepEqual(h.get().local,['task-a']);assert.equal(await h.make().drainLocal(),true);
  assert.deepEqual(h.calls,['task-a']);assert.deepEqual(h.get().local,[]);
});
test('local failure preserves dirty ID',async()=>{
  const h=harness({reconcileLocal:async()=>false});
  await h.make().enqueueLocal('task-a');assert.equal(await h.make().drainLocal(),false);
  assert.deepEqual(h.get().local,['task-a']);
});
test('malformed batch does not apply partial prefix',async()=>{
  const h=harness({receive:async()=>[event(2),event(1)]});
  await assert.rejects(h.make().pull(),/sequence/);assert.deepEqual(h.calls,[]);
});
test('long wait does not block local durable queue',async()=>{
  let release;const wait=new Promise(r=>{release=r});
  const h=harness({receive:async()=>wait});const a=h.make();
  const p=a.pull();await a.enqueueLocal('local');release([event(1)]);await p;
  assert.equal(h.get().cursor,1);assert.deepEqual(h.get().local,['local']);
});
