/* Acknowledged per-profile IndexedDB saves, reset epochs and independent preferences. No token is stored. */
(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.ThrylStorage=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  function checksum(text){let h=2166136261;for(let i=0;i<text.length;i++){h^=text.charCodeAt(i);h=Math.imul(h,16777619);}return (h>>>0).toString(16).padStart(8,'0');}
  function observe(raw,profileKey){
    if(typeof raw!=='string'||raw.length>8*1024*1024)throw new Error('Invalid snapshot size');
    const e=JSON.parse(raw);
    if(e.envelopeVersion!==1||!Number.isSafeInteger(e.revision)||e.revision<0||typeof e.body!=='string'||e.checksum!==checksum(e.body))throw new Error('Invalid snapshot envelope');
    const state=JSON.parse(e.body),generation=state.progressionGeneration===undefined?0:state.progressionGeneration;
    if(state.saveRevision!==e.revision||typeof state.profileKey!=='string'||profileKey!==undefined&&state.profileKey!==profileKey||!Number.isSafeInteger(generation)||generation<0)throw new Error('Snapshot ownership mismatch');
    return {envelope:e,state,generation};
  }
  function validate(raw){const parsed=observe(raw);if(parsed.state.schemaVersion!==1||parsed.state.contentRevision!=='shells-at-sundown-v1')throw new Error('Unsupported snapshot schema/content');return parsed;}
  function valid(raw,profileKey){try{return observe(raw,profileKey);}catch(e){return null;}}
  function create(indexedDB){
    let opening;
    function open(){
      if(!indexedDB)return Promise.reject(new Error('Storage unavailable'));
      if(opening)return opening;
      opening=new Promise((resolve,reject)=>{
        const request=indexedDB.open('thryl-shells-at-sundown-v1',1);
        request.onupgradeneeded=()=>{if(!request.result.objectStoreNames.contains('snapshots'))request.result.createObjectStore('snapshots');};
        request.onerror=()=>{opening=null;reject(new Error('Storage open failed'));};
        request.onblocked=()=>{opening=null;reject(new Error('Storage upgrade blocked'));};
        request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();opening=null;};resolve(db);};
      });return opening;
    }
    function metadata(profileKey,value,active,previous){
      if(value!==undefined){
        if(!value||value.version!==1||value.profileKey!==profileKey||!Number.isSafeInteger(value.generation)||value.generation<0||!Number.isSafeInteger(value.revision)||value.revision<0||!Number.isSafeInteger(value.preferenceRevision)||value.preferenceRevision<0||!Number.isSafeInteger(value.resetFence)||value.resetFence<0)throw new Error('Profile metadata damaged; legacy fallback blocked');
        return Object.assign({},value);
      }
      const a=valid(active,profileKey),p=valid(previous,profileKey);
      return {version:1,profileKey,generation:a?a.generation:p?p.generation:0,revision:Math.max(a?a.envelope.revision:0,p?p.envelope.revision:0),preferenceRevision:0,resetFence:0,resetOperationId:''};
    }
    function records(store,profileKey,ready){
      let pending=4;const result={};for(const suffix of ['meta','active','previous','preferences']){
        const request=store.get(profileKey+'|'+suffix);request.onsuccess=()=>{result[suffix]=request.result;if(--pending===0)ready(result);};
      }
    }
    function inGeneration(raw,profileKey,generation){if(typeof raw!=='string')return '';const parsed=valid(raw,profileKey);return parsed&&parsed.generation!==generation?'':raw;}
    async function transaction(profileKey,mode,change){
      const db=await open();return new Promise((resolve,reject)=>{
        const tx=db.transaction('snapshots',mode),store=tx.objectStore('snapshots');let result,problem='Storage transaction failed';
        records(store,profileKey,values=>{
          try{
            const meta=metadata(profileKey,values.meta,values.active,values.previous);
            result=change(store,meta,values);
          }catch(e){problem=e.message||problem;try{tx.abort();}catch(ignore){}}
        });
        tx.oncomplete=()=>resolve(result);tx.onerror=tx.onabort=()=>reject(new Error(problem));
      });
    }
    function acknowledgement(meta,extra){return Object.assign({generation:meta.generation,revision:meta.revision,preferenceRevision:meta.preferenceRevision,resetFence:meta.resetFence,resetOperationId:meta.resetOperationId||''},extra||{});}
    async function load(profileKey){
      return transaction(profileKey,'readonly',(store,meta,values)=>Object.assign(acknowledgement(meta),{
        active:inGeneration(values.active,profileKey,meta.generation),previous:inGeneration(values.previous,profileKey,meta.generation),
        preferences:typeof values.preferences==='string'?values.preferences:'',preferenceRevision:meta.preferenceRevision}));
    }
    async function save(profileKey,raw,preservePrevious){
      const checked=validate(raw);if(checked.state.profileKey!==profileKey)throw new Error('Profile mismatch');
      return transaction(profileKey,'readwrite',(store,meta,values)=>{
        if(checked.generation!==meta.generation)throw new Error('Stale progression generation');
        if(checked.envelope.revision<=meta.revision)throw new Error('Newer save exists; reload before writing');
        const previous=valid(values.active,profileKey);
        if(previous&&previous.generation===meta.generation&&!preservePrevious)store.put(values.active,profileKey+'|previous');
        store.put(raw,profileKey+'|active');store.delete(profileKey+'|temporary');meta.revision=checked.envelope.revision;store.put(meta,profileKey+'|meta');
        return acknowledgement(meta);
      });
    }
    async function reset(profileKey,raw,expectedGeneration,operationId,resetFence=1){
      const checked=validate(raw);
      if(checked.state.profileKey!==profileKey||!Number.isSafeInteger(expectedGeneration)||expectedGeneration<0||checked.generation!==expectedGeneration+1||typeof operationId!=='string'||!operationId||operationId.length>128||!Number.isSafeInteger(resetFence)||resetFence<1)throw new Error('Invalid reset request');
      return transaction(profileKey,'readwrite',(store,meta,values)=>{
        if(meta.generation===checked.generation&&meta.resetOperationId===operationId)return acknowledgement(meta,{committed:true});
        if(meta.generation!==expectedGeneration||checked.envelope.revision<=meta.revision||resetFence<=meta.resetFence)throw new Error('Reset generation, fence or revision changed');
        meta.generation=checked.generation;meta.revision=checked.envelope.revision;meta.resetOperationId=operationId;meta.resetFence=resetFence;
        store.put(raw,profileKey+'|active');store.delete(profileKey+'|previous');store.delete(profileKey+'|temporary');
        // Preferences have their own revision and survive a gameplay reset.
        store.put(meta,profileKey+'|meta');return acknowledgement(meta,{committed:true});
      });
    }
    async function cancelReset(profileKey,expectedGeneration,operationId,resetFence){
      if(!Number.isSafeInteger(expectedGeneration)||expectedGeneration<0||!Number.isSafeInteger(resetFence)||resetFence<1||typeof operationId!=='string'||!operationId)throw new Error('Invalid cancellation');
      return transaction(profileKey,'readwrite',(store,meta)=>{
        if(meta.generation===expectedGeneration+1&&meta.resetOperationId===operationId)return acknowledgement(meta,{committed:true});
        if(meta.generation!==expectedGeneration)throw new Error('Progress generation changed; reopen before continuing');
        meta.resetFence=Math.max(meta.resetFence,resetFence+1);store.put(meta,profileKey+'|meta');return acknowledgement(meta,{cancelled:true});
      });
    }
    async function savePreferences(profileKey,raw,expectedGeneration,preferenceRevision){
      const prefs=JSON.parse(raw);if(!prefs||prefs.schemaVersion!==1||!Number.isSafeInteger(preferenceRevision)||preferenceRevision<1)throw new Error('Invalid preferences');
      return transaction(profileKey,'readwrite',(store,meta)=>{
        if(meta.generation!==expectedGeneration||preferenceRevision<=meta.preferenceRevision)throw new Error('Stale preferences');
        store.put(raw,profileKey+'|preferences');meta.preferenceRevision=preferenceRevision;store.put(meta,profileKey+'|meta');return acknowledgement(meta);
      });
    }
    return {load,save,reset,cancelReset,savePreferences};
  }
  return {create,checksum,validate};
});
