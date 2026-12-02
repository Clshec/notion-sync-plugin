'use strict';
// Transport-independent event consumer. State must be DEVICE-LOCAL and durable.
// No credentials, task titles, or Notion page contents belong in this state.
// Reconciler must report success only after its mutations are verified.
function createEventConsumer({load,save,receive,reconcileRemote,reconcileLocal}) {
  let lane=Promise.resolve();
  function serial(fn) {
    const result=lane.then(fn,fn);
    lane=result.catch(()=>{});
    return result;
  }
  async function state() {
    const s=await load();
    if(s==null)return {cursor:0,local:[]};
    if(!Number.isSafeInteger(s.cursor)||s.cursor<0||!Array.isArray(s.local)||
       s.local.some(x=>typeof x!=='string'||!x||x.length>200))
      throw new Error('Invalid stored event state; do not reset silently');
    return {cursor:s.cursor,local:[...new Set(s.local)]};
  }
  // Persist a dirty local entity before any network work. Replay after restart.
  function enqueueLocal(id) {
    if(typeof id!=='string'||!id||id.length>200)
      return Promise.reject(new Error('Invalid local entity ID'));
    return serial(async()=>{
      const s=await state();
      if(!s.local.includes(id)){
        s.local.push(id);
        await save(s);
      }
    });
  }
  async function drainLocal() {
    // One entity at a time; do not delete until verified success.
    return serial(async()=>{
      const s=await state();
      if(!s.local.length)return false;
      const id=s.local[0];
      if(await reconcileLocal(id)!==true)return false;
      await save({...s,local:s.local.slice(1)});
      return true;
    });
  }
  let reading=false;
  async function pull() {
    if(reading)return 0;
    reading=true;
    try {
      const from=(await serial(state)).cursor;
      // Waiting on the network does not hold the local queue lock.
      const events=await receive(from);
      if(!Array.isArray(events)||events.length>100)throw new Error('Invalid relay batch');
      let previous=from;
      // Validate the entire batch before applying even the first event.
      for(const e of events){
        if(!e||!Number.isSafeInteger(e.seq)||e.seq<=previous||
           typeof e.entity_id!=='string'||
           !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(e.entity_id)||
           typeof e.type!=='string'||typeof e.id!=='string')
          throw new Error('Invalid relay sequence');
        previous=e.seq;
      }
      let done=0;
      for(const e of events){
        const applied=await serial(async()=>{
          const s=await state();
          if(e.seq<=s.cursor)return true;
          if(await reconcileRemote(e)!==true)return false;
          await save({...s,cursor:e.seq});
          return true;
        });
        if(!applied)break;
        done++;
      }
      return done;
    }finally{reading=false;}
  }
  return {enqueueLocal,drainLocal,pull};
}
if(typeof module!=='undefined')module.exports={createEventConsumer};
