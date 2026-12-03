import {loadPlaybackHistory,playbackContext,playbackLabel} from './playback-history.js';
import {discoveryMessage} from './source-request.js';
import {aggregatorEvent} from './live-only.js';
import {parseQuery} from './events.js';
import {loadDisabledSources,disabledSourcesKey} from './source-settings.js';
import {eventCategory,EVENT_CATEGORIES} from './event-preferences.js';
import {sourceAvailable,orderedSources,sourceCountLabel} from './playback-selection.js';

const labels={
  CHECKING:'CHECKING SOURCES',READY:'SOURCES READY',NO_MATCHING_SOURCES:'NO SOURCES FOUND',
  NO_WORKING_SOURCES:'NO SOURCES FOUND',SOURCES_UNAVAILABLE:'SOURCES UNAVAILABLE'
};
const element=(tag,className,text)=>{const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined&&text!==null)node.textContent=text;return node;};
const playableSource=source=>sourceAvailable(source);
const sourceKey=source=>source.mediaUrl||source.embedUrl||source.externalUrl||source.id||source.sourceUrl;
const SOURCE_CACHE_PREFIX='cleanstream.eventSources.v5.';
function readSourceCache(eventId){try{const value=JSON.parse(sessionStorage.getItem(`${SOURCE_CACHE_PREFIX}${eventId}`)||'null');if(value&&Date.now()-value.time<10*60*1000&&(value.off||'')===disabledSourcesKey()){value.sources=(value.sources||[]).filter(playableSource);return value;}}catch{}return null;}
function writeSourceCache(eventId,sources,meta={}){try{sessionStorage.setItem(`${SOURCE_CACHE_PREFIX}${eventId}`,JSON.stringify({time:Date.now(),sources:sources.filter(playableSource),...meta,off:disabledSourcesKey()}));}catch{}}
function contentCategory(item){return eventCategory(item)||'OTHER';}
function liveBadge(){const badge=element('span','inline-live');badge.append(element('span','live-separator','·'),document.createTextNode(' '),element('span','live-label','LIVE'));return badge;}

export function initSearch(onWatch,onNavigate=()=>{},contextForChecks=()=>playbackContext()) {
  const form=document.querySelector('#event-form'), input=document.querySelector('#event-query');
  const results=document.querySelector('#search-results'),home=document.querySelector('.home');
  const filterRow=document.querySelector('#explore-filter-row'),filters=document.querySelector('#explore-filters');
  let generation=0,controllers=[],lastQuery='',latest=new Map(),exploreEvents=[],selectedFilters=new Set(['ALL']);
  const discoveryState=new Map();
  let activeChecks=0;const waitingChecks=[];
  function scheduled(task,signal,priority=false){return new Promise((resolve,reject)=>{
    const cancel=()=>{const i=waitingChecks.indexOf(entry);if(i>=0)waitingChecks.splice(i,1);reject(new DOMException('Cancelled','AbortError'));};
    const entry=()=>{signal.removeEventListener('abort',cancel);activeChecks++;Promise.resolve().then(()=>{if(signal.aborted)throw new DOMException('Cancelled','AbortError');return task();}).then(resolve,reject).finally(()=>{activeChecks--;waitingChecks.shift()?.();});};
    if(signal.aborted)return cancel();
    if(activeChecks<2)entry();else {priority?waitingChecks.unshift(entry):waitingChecks.push(entry);signal.addEventListener('abort',cancel,{once:true});}
  });}

  const stop=()=>{generation++;controllers.forEach(c=>c.abort());controllers=[];discoveryState.clear();};
  const controller=()=>{const c=new AbortController();controllers.push(c);return c;};
  const sourceRequest=(item,signal,mode='light',resume=false,recheck=false)=>fetch(`/api/events/${encodeURIComponent(item.id)}/sources`,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({disabledSources:loadDisabledSources(),mode,resume,recheck,checkedProviderIds:resume?discoveryState.get(item.id)?.checkedProviderIds||[]:[],playbackHistory:loadPlaybackHistory().filter(value=>value.context===contextForChecks())}),signal
  });
  const setExploreMode=value=>{home.classList.toggle('is-explore',value);filterRow.hidden=!value;form.hidden=value;};
  const bestPlayable=(id,item={})=>orderedSources(latest.get(id)||[],item,contextForChecks(),loadPlaybackHistory())[0]||null;

  function renderSources(item,row,entries){
    const list=row.querySelector('.source-list');if(!list)return;list.replaceChildren();
    const readySources=orderedSources(entries||[],item,contextForChecks(),loadPlaybackHistory());
    for(const [i,source] of readySources.entries()) {
      const button=element('button','source-choice');button.type='button';
      const left=element('span','source-copy');left.append(element('span','source-name',source.displayName||source.name||`SOURCE ${String(i+1).padStart(2,'0')}`));
      if(source.quality)left.append(element('span','source-detail',`${source.quality}P`));
      else if(source.mirrorLabel && source.mirrorLabel!=='DEFAULT')left.append(element('span','source-detail',source.mirrorLabel));
      button.append(left);button.append(element('span','source-rank',source.externalUrl?'OPEN ORIGINAL SITE':source.embedUrl?'PROVIDER PLAYER':source.mediaUrl?playbackLabel(source,item,contextForChecks()):'STREAM OPTIONS FOUND'));
      if(source.mirrorLabel&&source.mirrorLabel!=='DEFAULT'&&source.quality)left.append(element('span','source-detail',source.mirrorLabel));
      button.addEventListener('click',()=>onWatch(source,latest.get(item.id)||[],item));list.append(button);
    }
    const state=discoveryState.get(item.id);
    const checkLabels={CHECKING:'CHECKING PROVIDER',NO_MATCH:'NO MATCHING EVENT',CHECK_INCOMPLETE:'CHECK INCOMPLETE',WAITING_FOR_STREAMS:'STREAMS NOT POSTED YET',OPTIONS_FOUND:'STREAM OPTIONS FOUND',LINKS_FOUND:'VIDEO LINKS FOUND'};
    for(const check of state?.providerChecks||[]){
      if(readySources.some(source=>source.siteId===check.siteId||source.providerHost===check.host))continue;
      const entry=element('div','source-choice source-inspection'),left=element('span','source-copy');
      left.append(element('span','source-name',String(check.host||'PROVIDER').toUpperCase()));
      entry.append(left,element('span','source-rank',checkLabels[check.status]||'CHECK INCOMPLETE'));list.append(entry);
    }
    if(!state&&!readySources.length)list.append(element('p','results-subtext','CLICK CHECK SOURCES TO FIND STREAMS'));
  }

  function updateAction(item,row,{done=false,status='CHECKING'}={}){
    const state=row.querySelector('.event-state'),action=row.querySelector('.event-action');
    const readySources=(latest.get(item.id)||[]).filter(playableSource),playable=bestPlayable(item.id,item);
    if(state){if(readySources.length)state.textContent=sourceCountLabel(readySources);else if(done)state.textContent=discoveryMessage({status,partial:discoveryState.get(item.id)?.partial,hasMore:discoveryState.get(item.id)?.hasMore});else state.textContent='';}
    if(action){if(playable){action.textContent=playable.externalUrl?'OPEN SITE':'WATCH';action.disabled=false;action.dataset.mode=playable.externalUrl?'external':'watch';}
      else if(discoveryState.get(item.id)?.running){action.textContent='CHECKING SOURCES';action.disabled=true;action.dataset.mode='checking';}
      else {action.textContent=discoveryState.get(item.id)?.hasMore?'CHECK MORE':discoveryState.get(item.id)?.done?'RECHECK':'CHECK SOURCES';action.disabled=false;action.dataset.mode='check';}}
    const menu=row.querySelector('.event-options'),options=row.querySelector('.event-options-list'),check=discoveryState.get(item.id);
    if(menu){
      menu.hidden=!playable||Boolean(check?.running);options.replaceChildren();
      const add=(label,settings)=>{const button=element('button','text-action',label);button.type='button';button.addEventListener('click',()=>{menu.open=false;sources(item,row,generation,settings);});options.append(button);};
      if(check?.hasMore)add('CHECK MORE',{mode:check.mode,resume:true});
      add('CHECK MIRRORS',{mode:'deep'});add('RECHECK',{mode:'light',recheck:true});
    }
  }
  async function consumeStream(response,item,onUpdate=()=>{},append=false){
    if(!response.ok){let error;try{error=await response.json();}catch{}throw new Error(error?.code==='SOURCE_LIST_TOO_LARGE'?'SOURCE_LIST_TOO_LARGE':'SOURCES_UNAVAILABLE');}
    const reader=response.body.getReader(),decoder=new TextDecoder(),previous=append?(latest.get(item.id)||[]):[];let buffer='',found=[],finalStatus='CHECKING',doneState=false;
    while(true){
      const read=await reader.read();if(read.done)break;buffer+=decoder.decode(read.value,{stream:true});let end;
      while((end=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line)continue;let data;try{data=JSON.parse(line);}catch{continue;}if(data.type!=='update')continue;
        const merged=new Map(previous.filter(playableSource).map(source=>[sourceKey(source),source]));for(const source of data.sources||[]){if(playableSource(source))merged.set(sourceKey(source),source);else merged.delete(sourceKey(source));}found=[...merged.values()];finalStatus=data.status||finalStatus;doneState=Boolean(data.done);
        latest.set(item.id,found);writeSourceCache(item.id,found,{done:doneState,status:finalStatus,partial:Boolean(data.partial),hasMore:Boolean(data.hasMore),checkedProviderIds:data.checkedProviderIds||[],providerChecks:data.providerChecks||[],mode:discoveryState.get(item.id)?.mode||'light'});
        window.dispatchEvent(new CustomEvent('cleanstream:sources-updated',{detail:{eventId:item.id,sources:found}}));onUpdate(found,data);
      }
    }
    return {sources:found,status:finalStatus,done:doneState};
  }
  async function sources(item,row,token,{mode='light',resume=false,recheck=false}={}) {
    const existing=discoveryState.get(item.id);if(existing?.running)return existing.promise;
    if(recheck){latest.set(item.id,[]);resume=false;}
    const state={mode,running:true,done:false,status:'CHECKING',partial:false,hasMore:false,checkedProviderIds:resume?existing?.checkedProviderIds||[]:[],providerChecks:resume?existing?.providerChecks||[]:[],promise:null};discoveryState.set(item.id,state);
    row.classList.add('is-expanded');row.querySelector('.event-title-button').setAttribute('aria-expanded','true');row.querySelector('.source-list').hidden=false;
    updateAction(item,row);renderSources(item,row,latest.get(item.id)||[]);
    const signal=controller().signal;
    state.promise=scheduled(async()=>{
      try {
        let response=await sourceRequest(item,signal,mode,resume,recheck);
        if(response.status===404){await fetch(`/api/events?q=${encodeURIComponent(lastQuery||item.title)}`,{signal});response=await sourceRequest(item,signal,mode,resume,recheck);}
        const result=await consumeStream(response,item,(visible,data)=>{
          if(token!==generation)return;state.checkedProviderIds=data.checkedProviderIds||state.checkedProviderIds;state.providerChecks=data.providerChecks||state.providerChecks;state.partial=Boolean(data.partial);state.hasMore=Boolean(data.hasMore);state.running=!data.done;if(row.classList.contains('is-expanded'))renderSources(item,row,visible);
          state.done=Boolean(data.done);state.running=!data.done;state.status=data.status||state.status;updateAction(item,row,{done:data.done,status:state.status});
        },resume||mode==='deep');
        state.done=result.done;state.status=result.status||state.status;
      } catch(error) {if(!signal.aborted&&token===generation){state.running=false;state.done=true;state.status=error.message||'SOURCES_UNAVAILABLE';updateAction(item,row,{done:true,status:state.status});}}
      finally {state.running=false;if(token===generation){updateAction(item,row,{done:state.done,status:state.status});renderSources(item,row,latest.get(item.id)||[]);}}
    },signal,mode==='deep').catch(()=>{});return state.promise;
  }

  function appendWhen(info,item){
    const line=element('p','event-time');
    const date=new Date(item.startTime);
    if(item.status==='live')line.append(liveBadge());else line.append(document.createTextNode(new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(date).toUpperCase()));info.append(line);
  }

  function row(item,token,{expanded=false}={}) {
    if(!latest.has(item.id)){const cached=readSourceCache(item.id);if(cached?.sources?.length){latest.set(item.id,cached.sources);if(!discoveryState.has(item.id))discoveryState.set(item.id,{done:cached.done,hasMore:cached.hasMore,mode:cached.mode||'light',checkedProviderIds:cached.checkedProviderIds||[],providerChecks:cached.providerChecks||[],running:false});}}
    const article=element('article','event-row');article.dataset.category=contentCategory(item);article.dataset.eventId=item.id;
    const heading=element('div','event-heading'),info=element('div','event-info');
    const title=element('h3','event-title'),titleButton=element('button','event-title-button',item.title);titleButton.type='button';titleButton.setAttribute('aria-expanded',String(expanded));title.append(titleButton);info.append(title);appendWhen(info,item);
    const right=element('div','event-actions'),state=element('span','event-state');state.setAttribute('aria-live','polite');
    const action=element('button','text-action event-action','CHECK SOURCES');action.type='button';
    const menu=element('details','event-options'),summary=element('summary','','•••');summary.setAttribute('aria-label',`More source options for ${item.title}`);menu.hidden=true;menu.append(summary,element('div','event-options-list'));right.append(state,action,menu);
    const list=element('div','source-list');list.hidden=!expanded;heading.append(info,right);article.append(heading,list);article.classList.toggle('is-expanded',expanded);
    const expandAndCheck=()=>{const open=!article.classList.contains('is-expanded');article.classList.toggle('is-expanded',open);titleButton.setAttribute('aria-expanded',String(open));list.hidden=!open;if(open)renderSources(item,article,latest.get(item.id)||[]);};
    titleButton.addEventListener('click',expandAndCheck);
    action.addEventListener('click',()=>{const playable=bestPlayable(item.id,item);if(playable){onWatch(playable,latest.get(item.id)||[],item);return;}sources(item,article,token,{mode:discoveryState.get(item.id)?.mode||'light',resume:Boolean(discoveryState.get(item.id)?.hasMore),recheck:Boolean(discoveryState.get(item.id)?.done&&!discoveryState.get(item.id)?.hasMore)});});
    updateAction(item,article);if(expanded)renderSources(item,article,latest.get(item.id)||[]);
    return article;
  }

  function beginCustomResults(title,q='',exploreMode=false) {
    stop();const token=++generation;latest=new Map();lastQuery=q||title;results.hidden=false;results.replaceChildren();home.classList.add('has-results');setExploreMode(exploreMode);
    const heading=element('h2',`results-title${exploreMode?' is-explore-title':''}`);if(exploreMode)heading.append(element('span','results-title-part','LIVE'),element('span','results-title-part','/'),element('span','results-title-part','UPCOMING'));else heading.textContent=title;results.append(heading);return token;
  }
  function showEvent(event) {if(!aggregatorEvent(event))return;input.value='';const token=beginCustomResults(`${String(event.title||'EVENT').toUpperCase()} EVENT:`,event.title||'',false);results.append(row(event,token,{expanded:true}));}

  function orderedExplore(events){return [...events].sort((a,b)=>{const alive=a.status==='live',blive=b.status==='live';if(alive!==blive)return alive?-1:1;return Date.parse(a.startTime)-Date.parse(b.startTime);});}
  function presentExploreCategories(events){const present=new Set(events.map(eventCategory).filter(Boolean));return EVENT_CATEGORIES.filter(key=>present.has(key));}
  function renderExploreFilterButtons(events){filters.replaceChildren();const categories=presentExploreCategories(events),all=['ALL',...categories];for(const key of all){const button=element('button','explore-filter',key);button.type='button';const selected=selectedFilters.has('ALL')?key==='ALL':selectedFilters.has(key);button.classList.toggle('is-selected',selected);button.setAttribute('aria-pressed',String(selected));button.addEventListener('click',()=>{if(key==='ALL')selectedFilters=new Set(['ALL']);else {if(selectedFilters.has('ALL'))selectedFilters=new Set();if(selectedFilters.has(key))selectedFilters.delete(key);else selectedFilters.add(key);if(!selectedFilters.size)selectedFilters=new Set(['ALL']);}renderExploreFilterButtons(exploreEvents);renderExploreRows();});filters.append(button);}}
  function renderExploreRows(){const title=results.querySelector('.results-title');[...results.children].forEach(node=>{if(node!==title)node.remove();});const visible=orderedExplore(exploreEvents).filter(event=>selectedFilters.has('ALL')||selectedFilters.has(eventCategory(event)));if(!visible.length){results.append(element('p','results-message','NO LIVE OR UPCOMING EVENTS FOUND.'));return;}const token=generation;for(const item of visible)results.append(row(item,token,{expanded:false}));}
  function explore(events=[]){input.value='';exploreEvents=orderedExplore((Array.isArray(events)?events:[]).filter(aggregatorEvent));selectedFilters=new Set(['ALL']);beginCustomResults('LIVE / UPCOMING','',true);renderExploreFilterButtons(exploreEvents);renderExploreRows();}

  async function search(value=input.value.trim(),navigate=true) {
    const q=String(value).trim();if(!q)return input.focus();input.value=q;if(navigate)onNavigate(q);
    stop();const token=++generation;latest=new Map();lastQuery=q;results.hidden=false;results.replaceChildren();home.classList.add('has-results');setExploreMode(false);
    const title=element('h2','results-title',`${q.toUpperCase()} RESULTS:`);results.append(title);const status=element('p','results-message','SEARCHING');status.setAttribute('role','status');results.append(status);
    let cached;try{cached=JSON.parse(sessionStorage.getItem(`live-only-v23:${q.toLowerCase()}`));}catch{}
    try{
      const signal=controller().signal;const response=cached&&Date.now()-cached.time<60000?null:await fetch(`/api/search?q=${encodeURIComponent(q)}`,{signal});if(response&&!response.ok)throw new Error();const data=response?await response.json():cached.data;if(token!==generation)return;if(response)try{sessionStorage.setItem(`live-only-v23:${q.toLowerCase()}`,JSON.stringify({time:Date.now(),data}));}catch{}
      status.remove();const live=data.live||{events:[],alternatives:[],complete:false,notices:[]};
      const liveEvents=(live.events||[]).filter(aggregatorEvent);title.textContent=`${q.toUpperCase()} EVENTS:`;
      const notices={SCHEDULE_UNAVAILABLE:'PART OF THE LIVE SCHEDULE IS TEMPORARILY UNAVAILABLE.',CATALOG_UNAVAILABLE:'PART OF THE EVENT CATALOG IS TEMPORARILY UNAVAILABLE.'};
      for(const notice of [...new Set([...(data.notices||[]),...(live.notices||[])])])if(notices[notice])results.append(element('p','results-subtext',notices[notice]));
      for(const item of liveEvents)results.append(row(item,token,{expanded:liveEvents.length===1}));
      if(!liveEvents.length){results.append(element('p','results-message','NO LIVE OR UPCOMING EVENTS FOUND'));const parsed=parseQuery(q);if(live.complete&&parsed.kind==='matchup')results.append(element('p','results-subtext',`${parsed.teams.map(t=>t.name.toUpperCase()).join(' AND ')} ARE NOT CURRENTLY SCHEDULED TO PLAY IN THE AVAILABLE SCHEDULE.`));}
    }catch(error){if(token===generation&&error.name!=='AbortError')status.textContent='SEARCH UNAVAILABLE. TRY AGAIN SHORTLY.';}
  }


  form.addEventListener('submit',event=>{event.preventDefault();search();});
  return {
    stop,search,showEvent,explore,
    reset(){stop();results.hidden=true;results.replaceChildren();home.classList.remove('has-results','is-explore');filterRow.hidden=true;form.hidden=false;},
    get query(){return lastQuery;},getSources:id=>latest.get(id)||[]
  };
}
