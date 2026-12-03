import {mergeProviders} from './provider-registry.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {eachConcurrent,withSignal,aborted} from './discovery-control.js';
import {normalize,matchesParticipants} from '../public/events.js';
import {withPage,visit,resolve,clearResolved,readGscCodec} from './resolver.js';
import {AppError,WorkPool,fetchLimited} from './network.js';
import {streamedPages} from './catalog.js';
import {directoryLinks} from './directory.js';
import {CATEGORY_ALIASES} from './source-profile.js';
import {adapterRoutes,structuredEventLinks} from './provider-adapters.js';
import {cleanPlaybackHistory,historyPriority,hostOf} from '../public/playback-history.js';
import {knownGscSite,gscFeedInPage,gscEventPages,gscPagePlayers,clearGscFeed} from './gsc-feed.js';

const registry=JSON.parse(process.env.SOURCE_REGISTRY_JSON || fs.readFileSync(new URL('../sources.json',import.meta.url),'utf8'));
// Public list of the built-in sources, for the Settings > Sources page.
export function builtInSources(){
  return registry.map(site=>{
    const first=site.indexUrls?.[0]||'';
    let host=site.displayHost||'';try{if(!host)host=new URL(first).hostname;}catch{}
    return {id:String(site.id),name:String(site.name||site.id).toUpperCase(),host:String(host).replace(/^www\./i,'').toLowerCase(),url:first||(host?`https://${host}/`:''),leagues:Array.isArray(site.leagues)?site.leagues:['*'],enabled:site.enabled!==false};
  });
}
export function cleanDisabledIds(values){
  const known=new Set(registry.map(site=>String(site.id)));
  return [...new Set((Array.isArray(values)?values:[]).map(value=>String(value)).filter(value=>known.has(value)))].sort();
}
const builtinResults=new Map();
const jobs=new Map(), indexes=new Map(), indexJobs=new Map(), mirrorCache=new Map(), mirrorJobs=new Map(), routeHistory=new Map(), mirrorHistory=new Map(), eventPageHistory=new Map();
const pool=new WorkPool(Math.max(1,Math.min(4,Number(process.env.EVENT_JOB_CONCURRENCY)||2)));
const idFor=value=>crypto.createHash('sha256').update(value).digest('hex').slice(0,16);
const MEDIA=/\.(m3u8|mp4|m4v|mov|webm)(?:$|\?)/i;
const HLS=/\.m3u8(?:$|\?)/i;
const MIRROR_WORDS=/\b(stream|mirror|server|feed|source|player|english|spanish|espanol|alt|backup|hd|sd)\b|#\s*\d+/i;

function hostAllowed(host,allowedHosts=[]) {
  return !allowedHosts.length || allowedHosts.some(allowed=>host===allowed || host.endsWith(`.${allowed}`));
}
function cleanUrl(value,base) {
  try {
    const url=new URL(value,base);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return null;
    return url.href;
  } catch { return null; }
}
function eventQuery(event) {
  return event.participants?.length ? event.participants.map(p=>p.name).join(' vs ') : event.title;
}
function fillTemplate(template,event) {
  const league=String(event.league||event.sport||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
  const sport=String(event.sport||event.league||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
  return template.replaceAll('{league}',league).replaceAll('{sport}',sport).replaceAll('{query}',encodeURIComponent(eventQuery(event)));
}
function configuredUrls(site,value,event,base) {
  const items=Array.isArray(value)?value:value?[value]:[];
  return items.map(item=>cleanUrl(fillTemplate(String(item),event),base)).filter(Boolean);
}
function rootsFor(site,event) {
  return [...new Set([...(site.eventListUrls||[]),...(site.indexUrls||[]),...(site.indexUrl?[site.indexUrl]:[]),...(site.searchUrls||[])]
    .map(template=>cleanUrl(fillTemplate(template,event))).filter(Boolean))];
}
function categoryTerms(site,event) {
  const key=String(event.league||event.sport||'').toUpperCase();
  const explicit=site.categoryAliases?.[key]||site.categoryAliases?.[String(event.sport||'').toUpperCase()]||[];
  const terms=[key,String(event.sport||''),...(CATEGORY_ALIASES[key]||[]),...(Array.isArray(explicit)?explicit:[explicit])];
  return [...new Set(terms.map(normalize).filter(term=>term.length>=2))];
}
export function linkMatchesCategory(link,site,event) {
  try {
    const url=new URL(link.url);
    const text=normalize(`${link.text||''} ${decodeURIComponent(url.pathname)} ${decodeURIComponent(url.search)} ${decodeURIComponent(url.hash)}`);
    return categoryTerms(site,event).some(term=>` ${text} `.includes(` ${term} `));
  } catch { return false; }
}
export function linkMatchesEvent(link,event) {
  try {
    const url=new URL(link.url);
    const slug=decodeURIComponent(`${url.pathname} ${url.search}`).replace(/[-_+]+/g,' ');
    const haystack=normalize(`${link.text||''} ${slug}`);
    const participants=event.participants||[];
    if(participants.length>=2)return matchesParticipants(haystack,participants);
    const words=normalize(event.title||'').split(' ').filter(word=>word.length>=3);
    return words.length>0 && words.filter(word=>haystack.includes(word)).length>=Math.min(2,words.length);
  } catch { return false; }
}
function likelyMirror(text,url,site) {
  const configured=site.mirrorTextPattern;
  let custom=false;
  if(configured)try{custom=new RegExp(configured,'i').test(`${text} ${url}`);}catch{}
  return custom||MIRROR_WORDS.test(`${text} ${url}`);
}
async function readIndex(site,indexUrl,event) {
  const cacheKey=`${site.id}|${indexUrl}`;
  const old=indexes.get(cacheKey);
  if(old && Date.now()-old.time<120000) return old.links;
  if(indexJobs.has(cacheKey)) return indexJobs.get(cacheKey);
  const job=(async()=>{
    let staticLinks=[], staticError=null;
    try {
      const response=await fetchLimited(indexUrl,{limit:2*1024*1024,partial:true});
      if(gscFeedInPage(response.body.toString()))return gscEventPages(event,indexUrl,{readCodec:readGscCodec});
      staticLinks=[...directoryLinks(response.body.toString(),response.url,site.allowedHosts,site.custom?1500:600),...structuredEventLinks(response.body.toString(),response.url)].filter(link=>hostAllowed(new URL(link.url).hostname,site.allowedHosts));
      const fragmentRoute=Boolean(new URL(indexUrl).hash);
      // Hash routes (for example /#nfl) are client-side navigation. A normal HTTP
      // fetch only sees the root document, so it cannot prove the selected
      // category is loaded; dynamic sources must visit the fragment in-browser.
      if(!site.dynamic || (!fragmentRoute && staticLinks.some(link=>linkMatchesEvent(link,event)||linkMatchesCategory(link,site,event)))) {
        indexes.set(cacheKey,{time:Date.now(),links:staticLinks});
        return staticLinks;
      }
    } catch(error) { staticError=error; }
    if(!site.dynamic) {
      if(staticError) throw staticError;
      indexes.set(cacheKey,{time:Date.now(),links:staticLinks});
      return staticLinks;
    }
    try {
      const dynamicLinks=await withPage(async page=>{
        await visit(page,indexUrl);
        if(site.waitSelector)await page.locator(site.waitSelector).first().waitFor({timeout:1200}).catch(()=>{});
        const links=await page.locator('a[href],[data-href],[data-url],[onclick]').evaluateAll((nodes,max)=>nodes.slice(0,max).flatMap(node=>{
          let raw=node.href||node.getAttribute('data-href')||node.getAttribute('data-url')||'';
          if(!raw){
            const code=node.getAttribute('onclick')||'';
            raw=code.match(/(?:location(?:\.href)?\s*=|open\s*\()\s*['\"]([^'\"]+)['\"]/i)?.[1]||'';
          }
          if(!raw)return [];
          try{const u=new URL(raw,document.baseURI);if(!/^https?:$/.test(u.protocol))return [];return [{url:u.href,text:node.getAttribute('aria-label')||node.getAttribute('title')||((!node.textContent?.trim()||/^(watch|stream|play|link|source)(?:\s*\d+)?$/i.test(node.textContent.trim()))?(node.closest('tr,article,li,[data-event]')?.textContent||node.textContent||'').trim().slice(0,300):node.textContent.trim())}];}
          catch{return [];}
        }),site.custom?2200:1000);
        return links.filter(link=>{try{const u=new URL(link.url);return ['http:','https:'].includes(u.protocol)&&hostAllowed(u.hostname,site.allowedHosts);}catch{return false;}});
      });
      const merged=[...new Map([...staticLinks,...dynamicLinks].map(link=>[link.url,link])).values()];
      indexes.set(cacheKey,{time:Date.now(),links:merged});
      return merged;
    } catch(error) {
      if(staticLinks.length) return staticLinks;
      throw staticError||error;
    }
  })().finally(()=>indexJobs.delete(cacheKey));
  indexJobs.set(cacheKey,job);return job;
}

// Resolve the site's own SITE -> CATEGORY step first. Explicit category URLs are
// preferred. Light discovery stops at the first useful route; deep discovery
// follows every mapped/discovered route while the lower-level network/browser
// timeouts keep broken pages bounded.
export async function categoryPages(site,event,{light=false}={}) {
  const roots=rootsFor(site,event);
  const key=String(event.league||event.sport||'').toUpperCase();
  const configured=site.categories?.[key]??site.categories?.[String(event.sport||'').toUpperCase()]??site.categories?.['*'];
  const explicit=[...new Set(configuredUrls(site,configured,event,roots[0]))];
  if(explicit.length)return light?explicit.slice(0,1):explicit;
  const found=[];
  for(const root of roots) {
    try {
      const links=await readIndex(site,root,event);
      for(const link of links)if(linkMatchesCategory(link,site,event)){
        found.push(link.url);
        if(light)return [link.url];
      }
    } catch { /* Try the next configured root. */ }
  }
  return [...new Set(found)];
}

function structurePriority(site,link){
  try{
    const url=new URL(link.url);let score=0;
    for(const prefix of site?.structure?.eventPrefixes||[])if(prefix==='/'||url.pathname.startsWith(prefix))score+=12;
    for(const host of site?.structure?.eventHosts||[])if(url.hostname===host||url.hostname.endsWith(`.${host}`))score+=8;
    return score;
  }catch{return 0;}
}

export async function genericPages(site,event,{light=false}={}) {
  const roots=rootsFor(site,event),key=String(event.league||event.sport||'').toUpperCase();
  const feedRoot=roots.find(knownGscSite);
  if(feedRoot)return gscEventPages(event,feedRoot,{readCodec:readGscCodec});
  const configured=site.categories?.[key]??site.categories?.[String(event.sport||'').toUpperCase()]??site.categories?.['*'];
  const routeKey=`${site.id}|${key}`,learned=routeHistory.get(routeKey);
  const explicit=configuredUrls(site,configured,event,roots[0]);
  const urls=[...new Set([...(learned?[learned]:[]),...explicit,...adapterRoutes(site,event),...(site.structure?.searchTemplates||[]).map(url=>fillTemplate(url,event))])];
  const shortcut=eventPageHistory.get(`${site.id}|${event.id}`);
  if(shortcut&&Date.now()-shortcut.time<30*60*1000)return [{url:shortcut.url,text:event.title,categoryUrl:shortcut.categoryUrl||''}];
  const checked=new Set();
  async function inspect(indexUrl){
    if(checked.has(indexUrl))return [];checked.add(indexUrl);aborted();
    try{
      const links=await readIndex(site,indexUrl,event);
      const found=links.filter(link=>linkMatchesEvent(link,event)).sort((a,b)=>structurePriority(site,b)-structurePriority(site,a));
      if(found.length){routeHistory.set(routeKey,indexUrl);return found.slice(0,light?1:2).map(link=>({...link,categoryUrl:indexUrl}));}
    }catch(error){aborted();}
    return [];
  }
  // Saved current-event lists are tried before any homepage/category rediscovery.
  for(const indexUrl of urls){const found=await inspect(indexUrl);if(found.length)return found;}
  const categories=await categoryPages(site,event,{light});
  for(const indexUrl of [...categories,...roots]){const found=await inspect(indexUrl);if(found.length)return found;}
  return [];
}

function targetKey(target) {return `${target.kind||'page'}|${target.url}`;}
function addTarget(targets,target,base) {
  const url=cleanUrl(target.url,base);if(!url)return;
  const key=targetKey({...target,url});
  if(targets.has(key))return;
  targets.set(key,{...target,url});
}

// Resolve EVENT -> MIRRORS. Light mode intentionally checks only the default
// event page. Deep mode enumerates the event page, frames, media and mirror
// controls so expanding an event can reveal the complete ordered source list.
export async function mirrorTargets(site,page,event,{light=false}={}) {
  if(light)return [{kind:'page',url:page.url,text:'DEFAULT'}];
  const cacheKey=`deep|${site.id}|${page.url}`;
  const old=mirrorCache.get(cacheKey);
  if(old && Date.now()-old.time<60000)return old.targets;
  if(mirrorJobs.has(cacheKey))return mirrorJobs.get(cacheKey);
  const job=(async()=>{
    const targets=new Map();
    addTarget(targets,{kind:'page',url:page.url,text:'DEFAULT'},page.url);
    if(site.mirrors===false)return [...targets.values()];
    try {
      await withPage(async browserPage=>{
        const media=new Map();
        const rememberMedia=(url,type='')=>{
          if(!url||!/^(https?:)/i.test(url)||/doubleclick|\/ads?\/|preroll|analytics/i.test(url))return;
          if(MEDIA.test(url)||/mpegurl|^video\/(mp4|webm)/i.test(type))media.set(url,{kind:'media',url,text:'MEDIA',isHls:HLS.test(url)||/mpegurl/i.test(type)});
        };
        browserPage.on('request',request=>rememberMedia(request.url()));
        browserPage.on('response',async response=>{try{rememberMedia(response.url(),(await response.allHeaders())['content-type']||'');}catch{}});
        await visit(browserPage,page.url);

        const collect=async label=>{
          for(const frame of browserPage.frames()) {
            if(frame===browserPage.mainFrame())continue;
            const url=cleanUrl(frame.url(),page.url);if(url)addTarget(targets,{kind:'page',url,text:label||'FRAME'},page.url);
          }
          const frames=await browserPage.locator('iframe[src]').evaluateAll(nodes=>nodes.slice(0,60).map(node=>({url:node.src,text:node.title||node.getAttribute('aria-label')||''}))).catch(()=>[]);
          for(const frame of frames)addTarget(targets,{kind:'page',url:frame.url,text:frame.text||label||'FRAME'},page.url);
          for(const item of media.values())addTarget(targets,{...item,text:label||item.text},page.url);
        };
        await collect('DEFAULT');

        const selector=site.mirrorSelector||'a[href],button,[role="tab"],[role="button"],input[type="button"]';
        const controls=browserPage.locator(selector);
        const items=await controls.evaluateAll(nodes=>nodes.slice(0,240).map((node,index)=>({
          index,
          tag:node.tagName,
          href:node.href||'',
          text:(node.getAttribute('aria-label')||node.textContent||node.value||'').replace(/\s+/g,' ').trim()
        }))).catch(()=>[]);
        const historyKey=`${site.id}|${String(event.league||event.sport||'').toUpperCase()}`;
        const preferred=new Set([...(site.structure?.mirrorLabels||[]),...(mirrorHistory.get(historyKey)||[])]);
        const candidates=items.filter(item=>likelyMirror(item.text,item.href,site)).sort((a,b)=>Number(preferred.has(b.text))-Number(preferred.has(a.text)));
        for(const item of candidates) {
          if(item.href) {
            addTarget(targets,{kind:'page',url:item.href,text:item.text||'MIRROR'},page.url);
            continue;
          }
          try {
            const before=new Set(media.keys());
            await controls.nth(item.index).click({timeout:1000,force:true});
            await browserPage.waitForTimeout(Number(site.mirrorSettleMs)||250);
            await collect(item.text||'MIRROR');
            for(const [url,target] of media)if(!before.has(url))addTarget(targets,{...target,text:item.text||'MIRROR'},page.url);
          } catch { /* A broken mirror control must not block other mirrors. */ }
        }

        // Some players expose alternate servers in a <select> instead of links
        // or buttons. Treat only source/server/player-like selects as mirrors.
        const selects=browserPage.locator('select');
        const selectData=await selects.evaluateAll(nodes=>nodes.slice(0,20).map((node,index)=>({
          index,
          label:`${node.getAttribute('aria-label')||''} ${node.name||''} ${node.id||''}`.trim(),
          options:[...node.options].slice(0,30).map((option,optionIndex)=>({optionIndex,value:option.value||'',text:(option.textContent||'').replace(/\s+/g,' ').trim(),disabled:Boolean(option.disabled)}))
        }))).catch(()=>[]);
        for(const select of selectData){
          const sourceLike=/\b(source|server|mirror|player|stream|video|feed)\b/i.test(select.label);
          const options=select.options.filter(option=>!option.disabled&&option.text&&option.optionIndex>0&&(sourceLike||likelyMirror(option.text,option.value,site))).slice(0,18);
          for(const option of options){
            try{
              const before=new Set(media.keys());
              await selects.nth(select.index).selectOption({index:option.optionIndex},{timeout:1000});
              await browserPage.waitForTimeout(Number(site.mirrorSettleMs)||250);
              await collect(option.text||`SOURCE ${option.optionIndex+1}`);
              for(const [url,target] of media)if(!before.has(url))addTarget(targets,{...target,text:option.text||target.text},page.url);
            }catch{/* One bad option must not block the rest. */}
          }
        }
      });
    } catch { /* The event page itself can still be resolved as the default mirror. */ }
    const result=[...targets.values()];
    mirrorCache.set(cacheKey,{time:Date.now(),targets:result});
    return result;
  })().finally(()=>mirrorJobs.delete(cacheKey));
  mirrorJobs.set(cacheKey,job);return job;
}

function displayName(site,pageUrl='') {
  let host=site.displayHost||'';
  if(!host && site.type==='streamed')host='streamed.pk';
  if(!host) {
    const seed=site.indexUrls?.[0]||site.indexUrl||pageUrl;
    try{host=new URL(seed).hostname;}catch{}
  }
  host=host.replace(/^www\./i,'');
  return (host||site.name||'SOURCE').toUpperCase();
}
export function rank(sources) {
  const ordered=[...sources].sort((a,b)=>{
    const readyDiff=Number(Boolean(b.mediaUrl))-Number(Boolean(a.mediaUrl));
    if(readyDiff)return readyDiff;
    return (b.score||0)-(a.score||0);
  });
  const hasReady=ordered.some(source=>Boolean(source.mediaUrl)&&!source.unavailable);
  let recommendedAssigned=false;
  return ordered.map(source=>{
    const ready=Boolean(source.mediaUrl)&&!source.unavailable;
    const recommended=!recommendedAssigned && (hasReady?ready:true);
    if(recommended)recommendedAssigned=true;
    return {...source,recommended};
  });
}
export function watchable(event) {
  return Boolean(event) && event.status!=='finished';
}
export function siteSupportsEvent(site,event) {
  // Explicit adapter restrictions stay explicit. Custom/general adapters are not
  // sport-gated merely because only one route has been learned.
  if(site?.restrictLeagues!==true)return true;
  const leagues=Array.isArray(site?.leagues)?site.leagues.map(value=>String(value).toUpperCase()):[];
  const eventKeys=[event?.league,event?.sport].map(value=>String(value||'').toUpperCase()).filter(Boolean);
  return leagues.includes('*')||eventKeys.some(key=>leagues.includes(key));
}
async function fastCandidates(target,origin,onCandidate=()=>{},onOptions=()=>{}) {
  const publish=item=>onCandidate({...item,sourceUrl:target.parentUrl||target.url,provisional:true,castEligible:false});
  const result=await resolve(target.url,origin,{progress:false,onCandidate:publish,onProgress:progress=>{if(progress.totalRoutes>1)onOptions(progress.totalRoutes-1);}});aborted();
  const candidates=result.candidates.slice(0,8).map(item=>({...item,sourceUrl:target.parentUrl||target.url,provisional:true,castEligible:false}));
  return candidates;
}
export function sourceSupportState(site,event){
  const keys=[String(event?.league||'').toUpperCase(),String(event?.sport||'').toUpperCase()].filter(Boolean);
  for(const key of keys){
    if((site?.categories?.[key]||[]).length)return 'YES';
    const state=String(site?.support?.[key]||'').toUpperCase();if(['YES','NO','UNKNOWN'].includes(state))return state;
  }
  return 'UNKNOWN';
}
export function providerPriority(site,event,playbackHistory=[]){
  const host=hostOf(site.displayHost||site.sourceRoot||site.indexUrls?.[0]||'');
  const sport=String(event.league||event.sport||'OTHER').toUpperCase();
  const exact=playbackHistory.filter(value=>value.host===host&&value.sport===sport);
  const records=exact.length?exact:playbackHistory.filter(value=>value.host===host);
  const evidence=records.length?Math.max(...records.map(value=>historyPriority(value))):0;
  return evidence+(sourceSupportState(site,event)==='YES'?15:0)+(site.events?.[event.id]?25:site.type==='streamed'||site.indexUrls?.some(knownGscSite)?20:0);
}
function pendingSource(site,target,event,score=25){
  const stableId=idFor(`${event.id}|${site.id}|${target.kind||'page'}|${target.url}`);
  return {
    id:stableId,siteId:site.id,name:site.name,displayName:displayName(site,target.parentUrl||target.url),score,eventId:event.id,
    providerHost:hostOf(site.displayHost||site.sourceRoot||site.indexUrls?.[0]||''),categoryUrl:target.categoryUrl||'',pending:true,deepVerified:false,mirrorLabel:target.text||'',sourceRoot:site.sourceRoot||site.indexUrls?.[0]||'',sourceUrl:target.kind==='page'?target.url:(target.parentUrl||target.url)
  };
}
export function eventJob(event,origin,customSites=[],{mode='light',resume=false,recheck=false,playbackHistory=[],checkedProviderIds=[],disabledSiteIds=[]}={}) {
  if(!watchable(event)) throw new AppError('EVENT_UNAVAILABLE',409);
  const light=mode!=='deep';
  playbackHistory=cleanPlaybackHistory(playbackHistory);
  const customKey=idFor(customSites.map(site=>JSON.stringify({
    root:site.indexUrls?.[0]||site.id,categories:site.categories||{},eventListUrls:site.eventListUrls||[],support:site.support||{},structure:site.structure||{}
  })).sort().join('|'));
  const disabled=cleanDisabledIds(disabledSiteIds),disabledSet=new Set(disabled);
  const activeRegistry=registry.filter(site=>!disabledSet.has(String(site.id)));
  const baseKey=`${origin}|${event.id}|${customKey}|${idFor(JSON.stringify(playbackHistory))}|off:${disabled.join(',')}`;
  const key=`${baseKey}|${light?'light':'deep'}`;
  const old=jobs.get(key);
  if(!recheck&&old && !old.controller?.signal.aborted && (!old.done || (!resume&&old.expiresAt>Date.now()))) return old;
  const seed=(!recheck&&(resume?old?.sources:!light?jobs.get(`${baseKey}|light`)?.sources:[]))||[];
  const controller=new AbortController();
  const providerChecks=new Map(resume&&!recheck?old?.providerChecks||[]:[]);
  const job={sources:seed.filter(source=>source.expiresAt>Date.now()).map(source=>({...source})),done:false,status:'CHECKING',expiresAt:0,listeners:new Set(),started:false,mode:light?'light':'deep',controller,checked:resume&&!recheck?old?.cursor||0:0,total:0,partial:false,cursor:resume&&!recheck?old?.cursor||0:0,startedAt:0,firstSourceMs:null,siteOrder:resume&&!recheck?old?.siteOrder||null:null,continuation:false,completedSiteIds:new Set(resume&&!recheck?[...(old?.completedSiteIds||[]),...(Array.isArray(checkedProviderIds)?checkedProviderIds.slice(0,4000).filter(value=>typeof value==='string'&&value.length<=128):[])]:[])};
  job.cancel=()=>controller.abort(new DOMException('Cancelled','AbortError'));
  job.providerChecks=providerChecks;
  job.snapshot=()=>({type:'update',eventId:event.id,sources:rank(job.sources),done:job.done,status:job.status,mode:job.mode,checked:job.checked,total:job.total,partial:job.partial,hasMore:job.continuation,checkedProviderIds:[...job.completedSiteIds],providerChecks:[...providerChecks.values()].slice(-40),firstSourceMs:job.firstSourceMs,elapsedMs:job.startedAt?Date.now()-job.startedAt:0});
  job.publish=()=>{for(const listener of job.listeners)listener(job.snapshot());};
  const upsert=source=>{
    const existing=job.sources.find(item=>item.id===source.id||item.mediaUrl&&item.mediaUrl===source.mediaUrl);
    if(existing&&existing.score>source.score)return existing;
    if(existing)Object.assign(existing,source);
    else job.sources.push(source);
    if(job.firstSourceMs===null&&source.mediaUrl)job.firstSourceMs=Date.now()-job.startedAt;
    job.publish();
    return existing||source;
  };
  const remove=id=>{
    const index=job.sources.findIndex(item=>item.id===id);
    if(index>=0){job.sources.splice(index,1);job.publish();}
  };
  job.start=()=>{
    if(job.started)return;job.started=true;job.startedAt=Date.now();
    const feedEnabled=[...activeRegistry,...customSites].some(site=>site.enabled!==false&&site.indexUrls?.some(knownGscSite));
    const budget=Math.max(5000,Math.min(120000,Number(process.env.DISCOVERY_TIMEOUT_MS)||(light?(feedEnabled?20000:12000):25000)));
    const timer=setTimeout(()=>controller.abort(new Error('SEARCH_LIMIT_REACHED')),budget);
    job.promise=withSignal(controller.signal,()=>pool.run(async()=>{
      let sites=mergeProviders(activeRegistry,customSites).filter(site=>(['streamed','gsc'].includes(site.type)||site.custom||event.participants?.length>=2)&&siteSupportsEvent(site,event));
      const sport=String(event.league||event.sport||'OTHER').toUpperCase();
      sites=sites.map(site=>{
        const host=hostOf(site.displayHost||site.indexUrls?.[0]||'');
        const learned=playbackHistory.filter(value=>value.host===host&&value.sport===sport&&value.lastSuccessAt&&value.categoryUrl).sort((a,b)=>b.lastSuccessAt-a.lastSuccessAt)[0];
        return learned?{...site,categories:{...site.categories,[sport]:[learned.categoryUrl,...(site.categories?.[sport]||[])]}}:site;
      });
      if(job.siteOrder){const positions=new Map(job.siteOrder.map((id,index)=>[id,index]));sites.sort((a,b)=>(positions.get(a.id)??Infinity)-(positions.get(b.id)??Infinity));}
      else {sites.sort((a,b)=>providerPriority(b,event,playbackHistory)-providerPriority(a,event,playbackHistory));job.siteOrder=sites.map(site=>site.id);}
      job.total=sites.length;job.publish();
      let matched=0,unavailable=0,timedOut=0;
      const checkSite=async site=>{
        aborted();
        const status=(state,reason='')=>{providerChecks.set(site.id,{siteId:site.id,host:site.displayHost||hostOf(site.indexUrls?.[0]||''),status:state,reason});job.publish();};
        status('CHECKING');
        const cacheKey=`${origin}|${event.id}|${site.id}`;
        if(recheck){
          if(site.indexUrls?.some(knownGscSite))clearGscFeed();
          builtinResults.delete(cacheKey);eventPageHistory.delete(`${site.id}|${event.id}`);
          for(const key of indexes.keys())if(key.startsWith(site.id+'|'))indexes.delete(key);
          for(const key of mirrorCache.keys())if(key.includes('|'+site.id+'|'))mirrorCache.delete(key);
        }
        if(!site.custom&&!recheck){
          const ready=(builtinResults.get(cacheKey)||[]).filter(source=>source.expiresAt>Date.now()+3000);
          for(const source of ready)upsert({...source});
          if(light&&ready.length){status('LINKS_FOUND');return;}
        }
        const mirrorKey=`${site.id}|${String(event.league||event.sport||'').toUpperCase()}`;
        const resolveTarget=async target=>{
          const pending=pendingSource(site,target,event,25+providerPriority(site,event,playbackHistory));
          try{
            if(recheck)clearResolved(target.url,origin);
            const publish=(media,index=0)=>{
              remove(pending.id);
              const id=idFor(`${pending.id}|${media.mediaUrl||media.embedUrl||media.externalUrl}`);
              upsert({...pending,...media,id,pending:false,unavailable:Boolean(media.unavailable),score:50+providerPriority(site,event,playbackHistory),deepVerified:false});
              status('LINKS_FOUND');
            };
            const publishOptions=count=>{
              if(!job.sources.some(source=>source.mediaUrl&&source.siteId===site.id))upsert({...pending,pending:false,hasStreamOptions:true,routeCount:count,expiresAt:Date.now()+300000,score:40+providerPriority(site,event,playbackHistory)});
            };
            const candidates=(await fastCandidates(target,origin,publish,publishOptions)).sort((a,b)=>(a.startupMs||0)-(b.startupMs||0));
            if(!candidates.length)throw new AppError('SOURCE_NOT_LIVE',422);
            const durablePage=target.parentUrl||target.url;if(durablePage)eventPageHistory.set(`${site.id}|${event.id}`,{url:durablePage,time:Date.now(),categoryUrl:target.categoryUrl||''});
            for(const [index,media] of candidates.entries()){
              const score=100+providerPriority(site,event,playbackHistory)-index*.25;
              const id=idFor(`${pending.id}|${media.mediaUrl||media.embedUrl||media.externalUrl}`);
              const active=upsert({...pending,...media,id,pending:false,unavailable:false,score,deepVerified:false,verifiedAt:media.verifiedAt});
              if(!site.custom){
                const cached=builtinResults.get(cacheKey)||[];
                builtinResults.set(cacheKey,[...cached.filter(value=>value.id!==active.id&&value.expiresAt>Date.now()),{...active}]);
                if(builtinResults.size>300)builtinResults.delete(builtinResults.keys().next().value);
              }
            }
            if(target.text){const remembered=mirrorHistory.get(mirrorKey)||new Set();remembered.add(target.text);mirrorHistory.set(mirrorKey,remembered);}
          }catch(error){if(!job.sources.some(source=>source.siteId===site.id))status('CHECK_INCOMPLETE',error.code||'EXTRACTION_FAILED');}
        };
        try{
          const pages=site.events?.[event.id]?[{url:site.events[event.id],text:event.title}]:site.type==='streamed'?await streamedPages(event):await genericPages(site,event,{light});
          aborted();
          const uniquePages=[...new Map(pages.map(page=>[page.url,page])).values()];
          if(uniquePages.length&&uniquePages.every(page=>page.streamsPending)){matched++;status('WAITING_FOR_STREAMS');return;}
          const group=uniquePages.find(page=>page.parentUrl);
          if(group){
            const target={kind:'page',url:group.parentUrl,parentUrl:group.parentUrl,categoryUrl:group.categoryUrl,text:'STREAM OPTIONS'};
            const pendingGroup={...pendingSource(site,target,event,40+providerPriority(site,event,playbackHistory)),pending:false,hasStreamOptions:true,routeCount:uniquePages.length,expiresAt:Date.now()+120000};
            upsert(pendingGroup);
            const players=await gscPagePlayers(group.parentUrl,{readCodec:readGscCodec,origin});
            aborted();
            for(const player of players){
              upsert({...pendingSource(site,target,event,50+providerPriority(site,event,playbackHistory)),...player,id:idFor(`${site.id}|${player.embedUrl||player.externalUrl}`),pending:false,castEligible:false,provisional:true,expiresAt:Date.now()+120000});
            }
            if(players.length)remove(pendingGroup.id);
          }
          const pagesToCheck=light?uniquePages.slice(0,1):uniquePages;
          matched+=pagesToCheck.length;if(!pagesToCheck.length){status('NO_MATCH');return;}
          const defaultTasks=[],mirrorTasks=[];
          for(const page of pagesToCheck){
            const baseTarget={kind:'page',url:page.url,text:page.mirrorLabel||'DEFAULT',parentUrl:page.parentUrl||page.url,categoryUrl:page.categoryUrl||''};
            defaultTasks.push(resolveTarget(baseTarget));
            if(!light)mirrorTasks.push(async()=>{
              const targets=await mirrorTargets(site,page,event,{light:false});
              const unique=[...new Map(targets.map(target=>[targetKey(target),{...target,parentUrl:page.url,categoryUrl:page.categoryUrl||''}])).values()].filter(target=>target.url!==page.url||target.kind!=='page');
              await eachConcurrent(unique,2,resolveTarget);
            });
          }
          await Promise.allSettled(defaultTasks);
          if(!controller.signal.aborted)await eachConcurrent(mirrorTasks,1,task=>task());
          aborted();
          const available=job.sources.filter(source=>source.siteId===site.id);
          status(available.some(source=>source.mediaUrl)?'LINKS_FOUND':available.some(source=>source.hasStreamOptions)?'OPTIONS_FOUND':'CHECK_INCOMPLETE');
        }catch(error){unavailable++;status('CHECK_INCOMPLETE',error.code||'SOURCE_NETWORK_ERROR');}
      };
      const eligibleIds=new Set(sites.map(site=>site.id));
      job.completedSiteIds=new Set([...job.completedSiteIds].filter(id=>eligibleIds.has(id)));
      job.checked=job.completedSiteIds.size;
      const batch=sites.filter(site=>!job.completedSiteIds.has(site.id)).slice(0,4);
      await eachConcurrent(batch,4,async site=>{
        const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(light&&!site.indexUrls?.some(knownGscSite)?6500:16000)]);
        try{await withSignal(signal,()=>checkSite(site));}finally{
          if(signal.aborted&&!controller.signal.aborted)timedOut++;
          if(signal.aborted&&providerChecks.get(site.id)?.status==='CHECKING')providerChecks.set(site.id,{...providerChecks.get(site.id),status:'CHECK_INCOMPLETE',reason:'SOURCE_TIMEOUT'});
          if(!controller.signal.aborted){job.completedSiteIds.add(site.id);job.checked=job.completedSiteIds.size;job.cursor=job.checked;job.publish();}
        }
      },{signal:controller.signal});
      job.continuation=sites.some(site=>!job.completedSiteIds.has(site.id));
      job.partial=job.continuation||timedOut>0;
      const ready=job.sources.filter(source=>(source.mediaUrl||source.embedUrl||source.externalUrl||source.hasStreamOptions)&&!source.unavailable).length;
      job.status=ready?'READY':job.partial?'SEARCH_LIMIT_REACHED':unavailable===sites.length&&sites.length?'SOURCES_UNAVAILABLE':matched?'NO_WORKING_SOURCES':'NO_MATCHING_SOURCES';
    })).catch(error=>{job.partial=true;job.status=job.sources.length?'READY':error.code||'SEARCH_LIMIT_REACHED';}).finally(()=>{
      clearTimeout(timer);
      job.done=true;job.expiresAt=Date.now()+(job.sources.some(source=>source.mediaUrl)?60000:30000);job.publish();
      if(jobs.size>300)for(const [k,v] of jobs)if(v.done&&v.expiresAt<Date.now())jobs.delete(k);
    });
  };
  jobs.set(key,job);return job;
}
