/* Official-build publisher availability. No Google credentials; gameplay saves stay separate. */
(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.ThrylLicense=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  const GENERIC='Game temporarily unavailable. Please try again later.';
  const STATUS=new Set(['ACTIVE','MAINTENANCE','DISABLED','UPDATE_REQUIRED']);
  const message=value=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,240):'';
  const validId=value=>typeof value==='string'&&/^[A-Za-z0-9_.-]{1,80}$/.test(value);
  function endpointUrl(value,development=false){
    const endpoint=new URL(value);
    const local=['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname);
    const localPreview=development&&local&&endpoint.protocol==='http:';
    if(!localPreview&&(endpoint.protocol!=='https:'||!endpoint.pathname.endsWith('/exec')))throw new Error('Invalid endpoint');
    if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash)throw new Error('Invalid endpoint');
    return endpoint;
  }
  function version(value){
    if(typeof value!=='string')throw new Error('Invalid version');
    const match=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value);
    if(!match)throw new Error('Invalid version');
    const pre=match[4]?match[4].split('.'):[];
    if(pre.some(v=>/^\d+$/.test(v)&&v.length>1&&v[0]==='0'))throw new Error('Invalid version');
    return {core:match.slice(1,4).map(BigInt),pre};
  }
  function compareVersions(left,right){
    const a=version(left),b=version(right);
    for(let i=0;i<3;i++)if(a.core[i]!==b.core[i])return a.core[i]>b.core[i]?1:-1;
    if(!a.pre.length||!b.pre.length)return a.pre.length===b.pre.length?0:a.pre.length?-1:1;
    for(let i=0;i<Math.max(a.pre.length,b.pre.length);i++){
      if(a.pre[i]===undefined||b.pre[i]===undefined)return a.pre[i]===undefined?-1:1;
      const x=a.pre[i],y=b.pre[i];if(x===y)continue;const nx=/^\d+$/.test(x),ny=/^\d+$/.test(y);
      if(nx&&ny)return BigInt(x)>BigInt(y)?1:-1;if(nx!==ny)return nx?-1:1;return x>y?1:-1;
    }return 0;
  }
  function matchesDomain(rule,origin){
    if(typeof rule!=='string')return false;if(!rule.trim())return true;
    let target;try{target=new URL(origin);}catch{return false;}
    const host=target.hostname.toLowerCase().replace(/\.$/,'');
    return rule.split(',').some(raw=>{
      const entry=raw.trim().toLowerCase();if(!entry)return false;
      try{
        if(entry.includes('://')){const allowed=new URL(entry);return !allowed.username&&!allowed.password&&allowed.pathname==='/'&&!allowed.search&&!allowed.hash&&allowed.origin===target.origin;}
        const wildcard=entry.startsWith('*.'),name=wildcard?entry.slice(2):entry;
        if(!/^[a-z0-9.-]+$/.test(name)||name.includes('..'))return false;
        const normalized=new URL('https://'+name).hostname.toLowerCase().replace(/\.$/,'');
        return wildcard?host!==normalized&&host.endsWith('.'+normalized):host===normalized;
      }catch{return false;}
    });
  }
  function utc(value,dateOnly){
    if(typeof value!=='string')return NaN;
    if(dateOnly&&/^\d{4}-\d{2}-\d{2}$/.test(value)){
      const first=Date.parse(value+'T00:00:00.000Z');if(!Number.isFinite(first)||new Date(first).toISOString().slice(0,10)!==value)return NaN;return first+86400000-1;
    }
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))return NaN;
    const n=Date.parse(value);if(!Number.isFinite(n)||new Date(n).toISOString().slice(0,10)!==value.slice(0,10))return NaN;return n;
  }
  function validateResponse(data,config,origin){
    if(!data||typeof data!=='object'||Array.isArray(data)||data.buildId!==config.buildId||data.publisherId!==config.publisherId||!STATUS.has(data.status)||typeof data.ok!=='boolean')throw new Error('Invalid license response');
    if(!Number.isSafeInteger(data.controlVersion)||data.controlVersion<0)throw new Error('Invalid license response');
    const server=utc(data.serverTimeUtc,false),expiry=data.expiryDate?utc(data.expiryDate,true):Infinity;
    if(!Number.isFinite(server)||Number.isNaN(expiry)||typeof data.allowedDomain!=='string'||typeof data.minimumGameVersion!=='string')throw new Error('Invalid license response');
    let status=data.status;if(!data.ok&&status==='ACTIVE')throw new Error('Invalid license response');
    if(data.minimumGameVersion){if(compareVersions(config.gameVersion,data.minimumGameVersion)<0)status='UPDATE_REQUIRED';}
    else version(config.gameVersion);
    if(status==='ACTIVE'&&(!matchesDomain(data.allowedDomain,origin)||server>expiry))status='DISABLED';
    let publicMessage=message(data.message);
    if(status==='UPDATE_REQUIRED'&&(!publicMessage||publicMessage===GENERIC))publicMessage='An update is required. Please contact the publisher.';
    return {allowed:data.ok&&status==='ACTIVE',status,message:publicMessage||(status==='MAINTENANCE'?'Maintenance in progress. Please try again later.':GENERIC),controlVersion:data.controlVersion,server,expiry,minimumGameVersion:data.minimumGameVersion,allowedDomain:data.allowedDomain};
  }
  function create(env,options){
    options=options||{};const cfg=Object.assign({startupTimeoutMs:8000,heartbeatSeconds:600,networkGraceSeconds:21600,retryAttempts:3},options.config||{});
    const mono=options.now||(()=>env.performance.now()),wall=options.wallNow||(()=>Date.now()),setTimer=options.setTimeout||env.setTimeout.bind(env),clearTimer=options.clearTimeout||env.clearTimeout.bind(env);
    const origin=new URL(env.location.href).origin;
    let storage=options.storage;
    if(storage===undefined){try{storage=env.localStorage;}catch{}}
    const hash=text=>{let n=2166136261;for(let i=0;i<text.length;i++)n=Math.imul(n^text.charCodeAt(i),16777619);return(n>>>0).toString(16);};
    const key='thryl-license:v1:'+hash([cfg.buildId,cfg.publisherId,cfg.gameVersion,origin,cfg.endpointUrl||''].join('|'));
    const limit=(v,f,min,max)=>typeof v==='number'&&Number.isFinite(v)?Math.max(min,Math.min(max,v)):f;
    const timeout=limit(cfg.startupTimeoutMs,8000,100,30000),heartbeat=limit(cfg.heartbeatSeconds,600,1,3600)*1000,grace=limit(cfg.networkGraceSeconds,21600,1,21600)*1000,attempts=Math.floor(limit(cfg.retryAttempts,3,1,3));
    const development=cfg.development===true&&options.developmentBuild===true;
    let endpoint;
    try{
      if(cfg.enabled!==true||!validId(cfg.buildId)||!validId(cfg.publisherId))throw new Error('Missing license identity');
      version(cfg.gameVersion);
      endpoint=endpointUrl(cfg.endpointUrl,development);
    }catch{}
    let generation=0,timer=null,requestController=null,disposed=false,lease=null,forced='',checking=false;
    let state={allowed:false,status:'CONNECTION_REQUIRED',message:GENERIC,fromCache:false};
    function publicState(){return {allowed:state.allowed,status:state.status,message:state.message,fromCache:!!state.fromCache};}
    function clearSchedule(){if(timer!==null){clearTimer(timer);timer=null;}}
    function removeLease(){lease=null;try{if(storage)storage.removeItem(key);}catch{}}
    function age(){if(!lease)return Infinity;return Math.max(0,mono()-lease.monotonicReceipt,wall()-lease.receiptTime);}
    function remaining(){return lease?Math.min(grace-age(),lease.expiry-lease.server-age()):0;}
    function expireLease(){
      if(!lease||remaining()>0)return false;
      removeLease();
      if(state.allowed)publish({allowed:false,status:'CONNECTION_REQUIRED',message:GENERIC,fromCache:false});
      return true;
    }
    function cached(){
      if(!lease){
        try{
          const record=storage&&JSON.parse(storage.getItem(key)||'null');
          if(record&&record.v===1&&record.buildId===cfg.buildId&&record.publisherId===cfg.publisherId&&record.gameVersion===cfg.gameVersion&&record.lastStatus==='ACTIVE'&&Number.isFinite(record.receiptTime)&&wall()>=record.receiptTime-120000&&Number.isSafeInteger(record.controlVersion)&&record.controlVersion>=0){
            const server=utc(record.lastSuccessfulServerTime,false),expiry=record.expiryTimeUtc?utc(record.expiryTimeUtc,false):Infinity;
            if(Number.isFinite(server)&&!Number.isNaN(expiry)&&matchesDomain(record.allowedDomain,origin)&&(!record.minimumGameVersion||compareVersions(cfg.gameVersion,record.minimumGameVersion)>=0))lease={...record,server,expiry,monotonicReceipt:mono()-Math.max(0,wall()-record.receiptTime)};
          }
        }catch{}
      }return lease&&remaining()>0;
    }
    function install(value){
      lease={v:1,buildId:cfg.buildId,publisherId:cfg.publisherId,gameVersion:cfg.gameVersion,lastStatus:'ACTIVE',controlVersion:value.controlVersion,lastSuccessfulServerTime:new Date(value.server).toISOString(),receiptTime:wall(),monotonicReceipt:mono(),server:value.server,expiry:value.expiry,expiryTimeUtc:Number.isFinite(value.expiry)?new Date(value.expiry).toISOString():'',minimumGameVersion:value.minimumGameVersion,allowedDomain:value.allowedDomain};
      const {monotonicReceipt,server,expiry,...record}=lease;try{if(storage)storage.setItem(key,JSON.stringify(record));}catch{}
    }
    function schedule(){
      clearSchedule();if(disposed||!state.allowed||cfg.enabled===false||forced==='ACTIVE')return;
      const wait=Math.max(1,Math.min(heartbeat,remaining()+1));
      timer=setTimer(async()=>{timer=null;if(!expireLease())await check();},wait);
    }
    function publish(next){state=next;clearSchedule();if(options.onState)options.onState(publicState());schedule();return publicState();}
    async function fetchOne(){
      const requestUrl=new URL(endpoint);
      for(const [name,value]of Object.entries({buildId:cfg.buildId,publisherId:cfg.publisherId,gameVersion:cfg.gameVersion,origin,nonce:env.crypto&&env.crypto.randomUUID?env.crypto.randomUUID():String(wall())+'-'+String(generation)}))requestUrl.searchParams.set(name,value);
      const controller=env.AbortController?new env.AbortController():null;requestController=controller;let deadline;
      try{
        return await Promise.race([
          (async()=>{const reply=await env.fetch(requestUrl.href,{method:'GET',cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',redirect:'follow',...(controller?{signal:controller.signal}:{})});if(!reply.ok)throw new Error('Network unavailable');return await reply.json();})(),
          new Promise((_,reject)=>{deadline=setTimer(()=>{if(controller)controller.abort();reject(new Error('Network timeout'));},lease&&remaining()>0?Math.min(timeout,remaining()+1):timeout);})
        ]);
      }finally{clearTimer(deadline);if(requestController===controller)requestController=null;}
    }
    async function check(){
      if(disposed)return publicState();
      const current=++generation;checking=true;clearSchedule();if(requestController)requestController.abort();
      try{return await checkPolicy(current);}
      finally{if(current===generation)checking=false;}
    }
    async function checkPolicy(current){
      if(development&&cfg.enabled===false)return publish({allowed:true,status:'ACTIVE',message:'',fromCache:false});
      if(!endpoint)return publish({allowed:false,status:'CONNECTION_REQUIRED',message:GENERIC,fromCache:false});
      if(forced&&development){if(forced!=='NETWORK_FAILURE')return publish({allowed:forced==='ACTIVE',status:forced,message:forced==='ACTIVE'?'':GENERIC,fromCache:false});}
      cached();
      // Foreground timers can wake after a suspended tab has exhausted its lease.
      expireLease();
      for(let attempt=0;attempt<attempts;attempt++){
        try{
          if(forced==='NETWORK_FAILURE')throw new Error('Development timeout');
          const data=await fetchOne();if(disposed||current!==generation)return publicState();
          const value=validateResponse(data,cfg,origin);
          if(value.allowed){if(cached()&&value.controlVersion<lease.controlVersion)throw new Error('Old control version');install(value);}else removeLease();
          return publish({...value,message:value.allowed?'':value.message,fromCache:false});
        }catch{
          if(disposed||current!==generation)return publicState();
          if(expireLease())break;
          if(attempt+1<attempts){
            const sleep=options.sleep||((ms)=>new Promise(resolve=>setTimer(resolve,ms)));
            const delay=250*(attempt+1);
            await sleep(lease?Math.min(delay,remaining()):delay);
            if(disposed||current!==generation)return publicState();
            if(expireLease())break;
          }
        }
      }
      if(cached())return publish({allowed:true,status:'ACTIVE',message:'',fromCache:true});
      removeLease();return publish({allowed:false,status:'CONNECTION_REQUIRED',message:GENERIC,fromCache:false});
    }
    function foreground(){
      if(disposed||!endpoint||!state.allowed||(env.document&&env.document.hidden))return;
      expireLease();
      if(!checking)void check();
    }
    if(env.document&&env.document.addEventListener)env.document.addEventListener('visibilitychange',foreground);
    function dispose(){if(disposed)return;disposed=true;++generation;clearSchedule();if(requestController)requestController.abort();if(env.document&&env.document.removeEventListener)env.document.removeEventListener('visibilitychange',foreground);state={allowed:false,status:'CONNECTION_REQUIRED',message:GENERIC,fromCache:false};}
    function dev(command){
      if(!development||disposed)return false;
      if(command==='clear-cache'){removeLease();return true;}
      if(command==='heartbeat'||command==='startup'){void check();return true;}
      if(command==='AUTO'){forced='';void check();return true;}
      if(!STATUS.has(command)&&command!=='NETWORK_FAILURE')return false;forced=command;++generation;checking=false;clearSchedule();if(requestController)requestController.abort();
      if(command==='NETWORK_FAILURE'){void check();return true;}
      if(command!=='ACTIVE')removeLease();publish({allowed:command==='ACTIVE',status:command,message:command==='ACTIVE'?'':GENERIC,fromCache:false});return true;
    }
    return {check,foreground,getState:publicState,dispose,development:dev};
  }
  return {create,compareVersions,matchesDomain,validateResponse,validId,endpointUrl};
});
