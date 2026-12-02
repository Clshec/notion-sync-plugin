'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'..','plugin.js'),'utf8');
const box=vm.createContext({console,setTimeout,clearTimeout,Date,Math});
vm.runInContext(src,box);
const factory=vm.runInContext('alfCreateNativeHybridSync',box);
const uid=x=>x.repeat(32), nid=uid('a'),pid=uid('b'), board=uid('1'),lower=uid('2'),upper=uid('3');
const cfg={ids:{board,lower,upper},c:{taskPropertyBindings:{typeProp:{id:'kind'}}}};
function fixture({minutes='60',stored,fail=false,rows=[]}={}){
  const disk=stored||new Map();
  disk.set('alf-auto-graph-local-enabled-v1','enabled');
  disk.set('alf-native-hybrid-interval-v1',minutes);
  disk.set('alf-native-hybrid-watermark-v1',JSON.stringify({
    scope:JSON.stringify([cfg.ids,cfg.c.taskPropertyBindings]),at:1000,day:'2026-12-02'}));
  const tasks=[{id:'task-1',title:'Original',isDone:false,timeSpent:0,
    timeEstimate:0,notes:'alf-notion-page-id:'+nid,projectId:'INBOX_PROJECT'}];
  const projects=[{id:'project-1',title:'Original project'}];
  const counters=[{id:'counter-1',countOnDay:{'2026-12-02':0}}];
  let serial=0,now=200000,failed=fail;
  const timers=new Map(),calls=[];
  const ctx=()=>({...cfg,spActive:tasks.map(x=>({...x})),spArchive:[],spProjects:projects.map(x=>({...x})),projectLinks:new Map([[pid,'project-1']])});
  const api={getSecret:async k=>disk.get(k)||null,setSecret:async(k,v)=>{disk.set(k,v)},
    getTasks:async()=>tasks.map(x=>({...x})),getArchivedTasks:async()=>[],
    getAllProjects:async()=>projects.map(x=>({...x})),
    getAllSimpleCounters:async()=>counters,
    getDayContext:async()=>({todayStr:'2026-12-02'}),
    loadSyncedData:async()=>null};
  const runtime=factory(api,{
    graph:{syncNow:async()=>{calls.push('full');return {enabled:true,errors:0,written:1}}},
    habits:{runOnce:async()=>{calls.push('habit');return {enabled:true,errors:0,written:0}}}
  },{
    delay:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms});return id},
    cancel:id=>timers.delete(id),now:()=>now,
    context:async()=>ctx(),
    changed:async(_,c,from,to)=>{calls.push(['pull',from,to]);return rows},
    linked:async(_,c,n,page,spId)=>{
      calls.push(['task',n,spId||null]);if(failed)throw Error('offline');
      return {structural:false,written:1,errors:0,conflicts:0};
    },
    project:async(_,c,n,page,spId)=>{calls.push(['project',n,spId]);return {structural:false,errors:0,written:1}}
  });
  function queued(){return JSON.parse(disk.get('alf-native-hybrid-dirty-v1')||'{"tasks":[],"projects":[],"habits":false}')}
  async function fire(ms){
    const match=[...timers].find(([,v])=>v.ms===ms);
    assert.ok(match,'expected timer '+ms);
    timers.delete(match[0]);match[1].fn();
    for(let i=0;i<10;i++)await new Promise(r=>setImmediate(r));
  }
  return {runtime,api,disk,tasks,projects,counters,timers,calls,queued,fire,setFailure:v=>failed=v,setNow:v=>now=v};
}
test('60 minutes default, no graph scan on unchanged remote; no short recurring timer',async()=>{
  const f=fixture();await f.runtime.start();
  assert.deepEqual(f.calls,[['pull',1000,200000]]);
  assert.deepEqual([...f.timers.values()].map(x=>x.ms),[3600000]);
  f.calls.length=0;await f.runtime.taskEvent({taskId:'task-1',changes:{title:'Original'}});
  assert.deepEqual(f.calls,[]);assert.equal(f.timers.size,1);
  f.setNow(2000000);await f.fire(3600000);
  assert.deepEqual(f.calls,[['pull',200000,2000000]]);
  f.runtime.stop();assert.equal(f.timers.size,0);
});
test('local title change sends only exact linked entity; debounce no periodic Notion requests',async()=>{
  const f=fixture();await f.runtime.start();f.calls.length=0;
  f.tasks[0].title='Changed';await f.runtime.taskEvent({taskId:'task-1',changes:{title:'Changed'}});
  await f.runtime.taskEvent({taskId:'task-1',changes:{title:'Changed'}});
  assert.deepEqual(f.queued().tasks,['task-1']);assert.equal(f.calls.length,0);
  await f.fire(3000);assert.deepEqual(f.calls,[['task',nid,'task-1']]);
  assert.deepEqual(f.queued().tasks,[]);f.runtime.stop();
});
test('time-only tick is grouped; switch flushes real unsent time without idle requests',async()=>{
  const f=fixture();await f.runtime.start();f.calls.length=0;
  f.tasks[0].timeSpent=1000;await f.runtime.taskEvent({taskId:'task-1',changes:{timeSpent:1000}});
  assert.equal(f.timers.size,1);assert.equal(f.calls.length,0);
  await f.runtime.currentTaskChange({previous:{id:'task-1'},current:null});
  await f.fire(3000);assert.deepEqual(f.calls,[['task',nid,'task-1']]);f.runtime.stop();
});
test('existing project rename uses exact project link rather than full graph',async()=>{
  const f=fixture();await f.runtime.start();f.calls.length=0;
  f.projects[0].title='Renamed';await f.runtime.projectEvent();await f.fire(3000);
  assert.deepEqual(f.calls,[['project',pid,'project-1']]);f.runtime.stop();
});
test('offline edit remains in native local queue across restart and is retried',async()=>{
  const f=fixture({fail:true});await f.runtime.start();f.calls.length=0;
  f.tasks[0].title='Offline';await f.runtime.taskEvent({taskId:'task-1',changes:{title:'Offline'}});
  await f.fire(3000);assert.deepEqual(f.queued().tasks,['task-1']);
  assert.equal(f.timers.size,1,'no hot retry loop');f.runtime.stop();
  const next=fixture({stored:f.disk,minutes:'0'});next.tasks[0].title='Offline';
  await next.runtime.start();assert.deepEqual(next.calls,[['task',nid,'task-1']]);
  assert.deepEqual(next.queued().tasks,[]);next.runtime.stop();
});
test('manual-only mode does not pull on startup; explicit sync still works',async()=>{
  const f=fixture({minutes:'0'});await f.runtime.start();assert.deepEqual(f.calls,[]);
  await f.fire(3600000);assert.deepEqual(f.calls,[]);
  const r=await f.runtime.syncNow();assert.equal(r.errors,0);
  assert.deepEqual(f.calls,[['pull',1000,200000],'habit']);f.runtime.stop();
});
test('incremental pull reconciles changed linked Notion page, not all tasks',async()=>{
  const page={id:nid,properties:{type:{id:'kind',multi_select:[{name:'مهمة'}]}}};
  const f=fixture({rows:[{kind:'board',page}]});await f.runtime.start();
  assert.deepEqual(f.calls,[['pull',1000,200000],['task',nid,null]]);
  f.runtime.stop();
});
test('interval parser accepts supported choices, invalid values fall back to 60',()=>{
  const parse=vm.runInContext('alfHybridMinutes',box);
  assert.equal(parse(null),60);assert.equal(parse('30'),30);assert.equal(parse('10'),10);
  assert.equal(parse('0'),0);assert.equal(parse('1'),60);
});

test('overlap replay does not reconcile a changed page twice',async()=>{
  const page={id:nid,last_edited_time:'2026-12-02T06:00:00.000Z',properties:{type:{id:'kind',multi_select:[{name:'مهمة'}]}}};
  const f=fixture({rows:[{kind:'board',page}]});
  await f.runtime.start();assert.equal(f.calls.filter(x=>Array.isArray(x)&&x[0]==='task').length,1);
  f.calls.length=0;f.setNow(250000);
  await f.runtime.syncNow();assert.equal(f.calls.filter(x=>Array.isArray(x)&&x[0]==='task').length,0);
  f.runtime.stop();
});
