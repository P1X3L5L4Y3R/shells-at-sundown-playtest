/* THRYL browser contract for Shells at Sundown. Credentials stay in this closure. */
(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.ThrylPlatform=factory();})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  const AD_TIMEOUT=120000;
  function safeId(value){if(typeof value!=='string'||!/^\d+$/.test(value))return null;const n=Number(value);return Number.isSafeInteger(n)&&n>0?n:null;}
  function nonnegative(value){const n=Number(value);return Number.isFinite(n)?Math.min(1000000000,Math.max(0,Math.floor(n))):0;}
  function parseLaunch(href){
    const u=new URL(href),p=u.searchParams;
    const customId=safeId(p.get('custom_game_id')),gameId=safeId(p.get('game_id'));
    const windowPresent=p.has('leaderboard_window_id'),windowId=windowPresent?safeId(p.get('leaderboard_window_id')):null;
    const token=p.has('token')?p.get('token'):(p.get('usertoken')||'');
    const playerId=p.get('playerId')||p.get('player_id')||'';
    const session={mode:p.get('game_type')||'single',customId,gameId,gameIdPresent:p.has('game_id'),windowPresent,windowId,
      token,playerId,name:p.get('name')||p.get('username')||'Guest',mute:p.get('mute')==='true',
      previousHigh:nonnegative(p.get('previous_highest_score')),gameHigh:nonnegative(p.get('game_highest_score')),
      timerMinutes:Math.min(120,Math.max(1,Number(p.get('timer'))||5)),origin:u.origin,
      validWindow:!windowPresent||windowId!==null};
    p.delete('token');p.delete('usertoken');session.scrubbedUrl=u.href;
    // Metadata selects a local namespace, NOT authenticated ownership/cloud synchronization.
    session.profileKey='shells-at-sundown:'+(customId===null?'local':customId)+':'+(token&&playerId?'player:'+encodeURIComponent(playerId):'guest');
    return Object.freeze(session);
  }
  function create(env,options){
    options=options||{};
    const launch=options.launch||parseLaunch(env.location.href),fetcher=options.fetch||env.fetch.bind(env),now=options.now||(()=>env.performance.now());
    const setTimer=options.setTimeout||env.setTimeout.bind(env),clearTimer=options.clearTimeout||env.clearTimeout.bind(env);
    const storage=options.storage||(env.ThrylStorage?env.ThrylStorage.create(env.indexedDB):null);
    let config=null,initPromise=null,pending=null,leaderboardPending=null,sequence=0,rewardEpoch=0,disposed=false,licenseAllowed=false;
    const scoreAttempts=new Set(),listeners=[];
    let combatTotal=0,scoreQueue=Promise.resolve();
    const emit=options.emit||(()=>{});
    try{env.history.replaceState(null,'',launch.scrubbedUrl);}catch(e){}
    function listen(target,name,fn){if(target&&target.addEventListener){target.addEventListener(name,fn);listeners.push(()=>target.removeEventListener(name,fn));}}
    function id(){return env.crypto&&env.crypto.randomUUID?env.crypto.randomUUID():Date.now().toString(36)+'-'+(++sequence).toString(36);}
    async function timedFetch(url,settings,timeout,readResponse){
      const Controller=options.AbortController||env.AbortController;
      const controller=Controller?new Controller():null;let timer;
      try{
        return await Promise.race([
          Promise.resolve(fetcher(url,Object.assign({},settings,controller?{signal:controller.signal}:{}))).then(response=>readResponse?readResponse(response):response),
          new Promise((_,reject)=>{timer=setTimer(()=>{if(controller)controller.abort();reject(new Error('timeout'));},timeout);})
        ]);
      }finally{clearTimer(timer);}
    }
    const endless=()=>config?.edition==='thryl-endless';
    function storageProfileKey(){return endless()?'endless:'+launch.profileKey:launch.profileKey;}
    function networkConfigured(){return !!config&&config.integration&&config.integration.mode==='live'&&config.integration.allowNetwork===true&&launch.mode==='single';}
    function live(){return licenseAllowed&&networkConfigured();}
    function validAuth(){return !!launch.token&&launch.customId!==null&&launch.validWindow;}
    function scoringConfigured(){return networkConfigured()&&validAuth()&&
      config.integration.scorePolicy===(endless()?'approved-points-total':'approved-playtime-total')&&
      config.leaderboard?.metric===(endless()?'combat_points_total':'playtime_minutes')&&
      (!endless()||config.leaderboard?.aggregation==='cumulative');}
    function approvedScoring(){return licenseAllowed&&scoringConfigured();}
    function leaderboardAvailable(){
      const board=config&&config.leaderboard;
      return !!(live()&&validAuth()&&board&&board.enabled===true&&board.metric===(endless()?'combat_points_total':'playtime_minutes')&&
        (!endless()||board.aggregation==='cumulative')&&
        (board.topScorersPath===undefined||board.topScorersPath==='/in-game-score/top-scorers')&&
        !(env.navigator&&env.navigator.onLine===false));
    }
    function reportingGameId(){return launch.gameId!==null?launch.gameId:!launch.gameIdPresent&&config&&config.integration&&config.integration.allowGameIdFallback===true?launch.customId:null;}
    function rewardTimeout(){
      const value=config&&config.rewardedAds&&config.rewardedAds.timeoutMs;
      return typeof value==='number'&&Number.isFinite(value)&&value>0?Math.min(300000,Math.max(15000,value)):AD_TIMEOUT;
    }
    function approvedRewardNames(){
      const a=config&&config.rewardedAds;if(!a||a.effectApproved!==true)return [];
      if(Array.isArray(a.approvedBoosterNames))return [...new Set(a.approvedBoosterNames.filter(name=>typeof name==='string'&&/^[A-Za-z0-9_.-]{1,80}$/.test(name)))].slice(0,64);
      // The original single-booster configuration remains valid without the new allowlist.
      return typeof a.boosterName==='string'&&a.boosterName&&Number.isFinite(a.multiplier)&&a.multiplier>1&&Number.isFinite(a.durationSeconds)&&a.durationSeconds>0?[a.boosterName]:[];
    }
    function rewardAvailable(){
      const a=config&&config.rewardedAds;
      return !!(live()&&(!endless()||validAuth()&&reportingGameId()!==null)&&a&&a.enabled===true&&a.adUnitIds&&a.adUnitIds.android&&a.adUnitIds.ios&&
        approvedRewardNames().length>0&&
        env.ReactNativeWebView&&typeof env.ReactNativeWebView.postMessage==='function');
    }
    function publicSession(){
      const a=config&&config.rewardedAds||{};
      return {supported:launch.mode==='single',profileKey:storageProfileKey(),name:launch.name,mute:launch.mute,
        highestScore:Math.max(launch.previousHigh,launch.gameHigh),timerMinutes:launch.timerMinutes,
        onlineScoring:scoringConfigured(),leaderboardAvailable:leaderboardAvailable(),rewardAvailable:rewardAvailable(),qaRewardPreview:false,
        mockRewardAvailable:false,testMode:false,
        rewardNames:rewardAvailable()||endless()&&networkConfigured()&&validAuth()&&reportingGameId()!==null?approvedRewardNames():[],rewardTimeoutSeconds:rewardTimeout()/1000,
        rewardName:a.boosterName||'',rewardMultiplier:rewardAvailable()?a.multiplier:1,rewardSeconds:rewardAvailable()?a.durationSeconds:0,
        message:launch.mode!=='single'?'Unsupported game mode':approvedScoring()?'Online scoring enabled':'Local play; online scoring disabled'};
    }
    async function init(){
      if(initPromise)return initPromise;
      initPromise=(async()=>{
        try {
          if(options.config)config=options.config;
          else {
            const url=new URL('game.config.json',env.location.href);
            const response=await timedFetch(url.href,{cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'},8000);
            if(!response.ok)throw new Error('config');config=await response.json();
          }
          const base=config.backend&&config.backend.apiBaseUrl;
          if(!endless()||config.integration?.mode!=='local'){
            if(typeof base!=='string'||new URL(base).protocol!=='https:')throw new Error('backend');
          }
        }catch(e){config=null;}
        return publicSession();
      })();return initPromise;
    }
    async function post(path,body){
      if(!live()||!validAuth())return {ok:false,status:'local-only'};
      try{
        const response=await timedFetch(new URL(path,config.backend.apiBaseUrl).href,
          {method:'POST',headers:{Authorization:'Bearer '+launch.token,'Content-Type':'application/json'},body:JSON.stringify(body),
           cache:'no-store',credentials:'omit',keepalive:true,redirect:'error',referrerPolicy:'no-referrer'},10000);
        return {ok:response.ok,status:response.ok?'submitted':'http-error'};
      }catch(e){return {ok:false,status:'unknown-delivery'};}
    }
    async function submitScore(receiptId,playedMinutes){
      await init();
      if(endless()||!approvedScoring())return {ok:false,status:'local-only'};
      if(typeof receiptId!=='string'||!receiptId||!Number.isSafeInteger(playedMinutes)||playedMinutes<=0)return {ok:false,status:'invalid'};
      if(scoreAttempts.has(receiptId))return {ok:false,status:'duplicate-blocked'};
      scoreAttempts.add(receiptId);
      const body={custom_game_id:String(launch.customId),points_ingame:Math.min(playedMinutes,1000000000)};
      if(launch.windowPresent)body.leaderboard_window_id=launch.windowId;
      // Receipt ID is deliberately NOT added: the supplied API has no such field.
      return post('/in-game-score/points',body);
    }
    function accumulateCombatPoints(earned){
      // Only the authenticated player's earned points belong on this board. A guest
      // device total or a launch high-score display may belong to a different player.
      const key=launch.playerId?storageProfileKey()+':points:v1:'+(launch.windowId??'all'):null;
      if(key)try{
        const saved=env.localStorage.getItem(key);
        if(saved&&/^\d+$/.test(saved)&&Number(saved)<=1000000000)combatTotal=Math.max(combatTotal,Number(saved));
      }catch{} // Restricted WebViews can still accumulate across runs in this session.
      combatTotal=Math.min(1000000000,combatTotal+earned);
      if(key)try{env.localStorage.setItem(key,String(combatTotal));}catch{}
      return combatTotal;
    }
    async function submitRunScore(receiptId,score){
      await init();
      if(!endless()||!approvedScoring())return {ok:false,status:'local-only'};
      if(typeof receiptId!=='string'||!receiptId||!Number.isSafeInteger(score)||score<=0||score>1000000000)
        return {ok:false,status:'invalid-score'};
      if(scoreAttempts.has(receiptId))return {ok:false,status:'duplicate-blocked'};
      scoreAttempts.add(receiptId);
      if(scoreAttempts.size>256)scoreAttempts.delete(scoreAttempts.values().next().value);
      const body={custom_game_id:String(launch.customId),points_ingame:accumulateCombatPoints(score)};
      if(launch.windowPresent)body.leaderboard_window_id=launch.windowId;
      // A replace/max backend needs ordered cumulative snapshots. Unity supplies only
      // points earned since the last defeat, including after a revive.
      const epoch=licenseEpoch;
      scoreQueue=scoreQueue.then(()=>disposed||epoch!==licenseEpoch
        ?{ok:false,status:'cancelled'}:post('/in-game-score/points',body));
      return scoreQueue;
    }
    function leaderboardEntries(body){
      const rows=Array.isArray(body)?body:body&&Array.isArray(body.scorers)?body.scorers:body&&Array.isArray(body.data)?body.data:null;
      if(!rows)return null;
      const wholeNumber=value=>{
        if(typeof value!=='number'&&(typeof value!=='string'||!/^\d+$/.test(value)))return null;
        const number=Number(value);return Number.isSafeInteger(number)&&number>=0?number:null;
      };
      const entries=[];
      for(let index=0;index<rows.length&&entries.length<50;index++){
        const row=rows[index];if(!row||typeof row!=='object'||Array.isArray(row))continue;
        let displayName='';
        for(const key of ['name','username','player_name'])if(typeof row[key]==='string'&&row[key].trim()){
          displayName=row[key].replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').replace(/\s+/g,' ').trim().slice(0,80);if(displayName)break;
        }
        // Config selects integer combat points for Endless or whole campaign minutes.
        // Preserve server totals exactly; never round fractions or guess their units.
        let score=null;for(const key of ['points_ingame','points','total_points','score'])if(Object.prototype.hasOwnProperty.call(row,key)){score=wholeNumber(row[key]);break;}
        if(score===null)continue;
        const rank=wholeNumber(row.rank);
        entries.push({rank:rank!==null&&rank>0&&rank<=2147483647?rank:index+1,
          displayName:displayName||'Player '+(index+1),scoreText:String(score)});
      }
      return rows.length&&!entries.length?null:entries;
    }
    async function fetchLeaderboard(){
      await init();
      const failure=status=>({ok:false,status,entries:[]});
      if(disposed)return failure('disposed');
      if(!licenseAllowed)return failure('license-blocked');
      if(env.navigator&&env.navigator.onLine===false)return failure('offline');
      if(!leaderboardAvailable())return failure('local-only');
      if(leaderboardPending)return leaderboardPending;
      const request=(async()=>{
        try{
          const url=new URL('/in-game-score/top-scorers',config.backend.apiBaseUrl);url.searchParams.set('custom_game_id',String(launch.customId));
          const result=await timedFetch(url.href,{method:'GET',headers:{Authorization:'Bearer '+launch.token},
            cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'},10000,async response=>{
              if(!response.ok)return failure('http-error');
              let body;try{body=await response.json();}catch(e){return failure('invalid-response');}
              const entries=leaderboardEntries(body);return entries===null?failure('invalid-response'):{ok:true,status:'loaded',entries};
            });
          if(disposed)return failure('disposed');if(!licenseAllowed)return failure('license-blocked');return result;
        }catch(e){return failure(e&&e.message==='timeout'?'timeout':'network-error');}
      })();
      leaderboardPending=request;
      try{return await request;}finally{if(leaderboardPending===request)leaderboardPending=null;}
    }
    function finishReward(success,status){
      if(!pending)return;const request=pending;pending=null;clearTimer(request.timer);
      const result={ok:success,status,requestId:request.id,mock:request.mock};request.resolve(result);
      if(success&&!request.mock&&licenseAllowed&&validAuth()){
        const gameId=reportingGameId();
        if(gameId===null)return;
        const body={game_id:gameId,leaderboard_window_id:launch.windowPresent?launch.windowId:null};
        if(endless()&&request.kind==='player_revive') body.game_over_add=1;
        else {
          const name=endless()?config.rewardedAds.analyticsNames?.[request.kind]:request.kind;
          if(typeof name!=='string'||!name)return;
          body.booster_add={name,count:1};
        }
        // One reporting attempt; reporting failure never revokes an earned reward.
        post('/game-adds/create',body).then(r=>emit('ad-report',r));
      }
    }
    function receiveReward(event){
      const d=event&&event.detail;if(!pending||!d||d.requestId!==pending.id)return;
      if(now()>=pending.deadline){finishReward(false,'timeout');return;}
      if(endless()&&!(event.type===d.type&&(
        event.type==='AD_SUCCESS'&&d.success===true||event.type==='AD_FAILED'&&d.success===false)))return;
      const earned=licenseAllowed&&event.type==='AD_SUCCESS'&&d.type==='AD_SUCCESS'&&d.success===true;finishReward(earned,earned?'earned':'failed');
    }
    listen(env,'AD_SUCCESS',receiveReward);listen(env,'AD_FAILED',receiveReward);
    function cancelReward(status){
      ++rewardEpoch;
      if(pending)finishReward(false,status||'cancelled');
      return {ok:true,status:status||'cancelled'};
    }
    async function requestReward(kind){
      const epoch=rewardEpoch;
      await init();if(disposed)return {ok:false,status:'disposed'};
      if(!licenseAllowed)return {ok:false,status:'license-blocked'};
      if(epoch!==rewardEpoch)return {ok:false,status:'cancelled'};
      if(launch.mode!=='single')return {ok:false,status:'unsupported'};
      if(pending)return {ok:false,status:'already-pending'};
      if(!rewardAvailable()||!approvedRewardNames().includes(kind))return {ok:false,status:'unavailable'};
      return new Promise(resolve=>{
        const timeout=rewardTimeout();
        const request={id:id(),kind,resolve,deadline:now()+timeout,mock:false,timer:null};pending=request;
        request.timer=setTimer(()=>{if(pending===request)finishReward(false,'timeout');},timeout);
        try{env.ReactNativeWebView.postMessage(JSON.stringify({type:'SHOW_AD',adType:'rewarded',requestId:request.id,adUnitIds:{android:config.rewardedAds.adUnitIds.android,ios:config.rewardedAds.adUnitIds.ios}}));}
        catch(e){finishReward(false,'bridge-error');}
      });
    }
    const visibility=()=>{
      const hidden=!!(env.document&&env.document.hidden);emit('visibility',{hidden});
      if(!hidden&&pending&&now()>=pending.deadline)finishReward(false,'timeout');
    };
    listen(env.document,'visibilitychange',visibility);
    listen(env,'pagehide',()=>emit('visibility',{hidden:true}));
    listen(env,'pageshow',visibility);
    async function handle(request){
      if(disposed)throw new Error('Adapter disposed');
      if(!licenseAllowed&&['score','scoreRun','reward','reset'].includes(request.method))return {ok:false,status:'license-blocked'};
      switch(request.method){
        case 'init':return init();
        case 'load':if(!storage)throw new Error('Storage unavailable');return storage.load(storageProfileKey());
        case 'save':if(!storage)throw new Error('Storage unavailable');return storage.save(storageProfileKey(),request.value,request.preservePrevious===true);
        case 'reset':if(!storage)throw new Error('Storage unavailable');{const result=await storage.reset(storageProfileKey(),request.value,request.expectedGeneration,request.resetOperationId,request.resetFence);if(result.committed)cancelReward('local-reset');return result;}
        case 'cancelReset':if(!storage)throw new Error('Storage unavailable');return storage.cancelReset(storageProfileKey(),request.expectedGeneration,request.resetOperationId,request.resetFence);
        case 'preferences':if(!storage)throw new Error('Storage unavailable');return storage.savePreferences(storageProfileKey(),request.value,request.expectedGeneration,request.preferenceRevision);
        case 'score':return submitScore(request.receiptId,request.playedMinutes);
        case 'scoreRun':return submitRunScore(request.receiptId,request.runScore);
        case 'leaderboard':return fetchLeaderboard();
        case 'reward':return requestReward(request.kind);
        case 'cancelReward':return cancelReward();
        default:throw new Error('Unknown platform operation');
      }
    }
    let licenseEpoch=0;
    function setLicenseAllowed(value){licenseAllowed=value===true;if(!licenseAllowed){++licenseEpoch;cancelReward('license-blocked');}}
    function dispose(){disposed=true;listeners.forEach(fn=>fn());cancelReward('disposed');}
    return {init,handle,submitScore,fetchLeaderboard,requestReward,dispose,setLicenseAllowed,getPublicSession:publicSession};
  }
  return {create,parseLaunch,safeId,nonnegative};
});
