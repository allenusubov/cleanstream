import {PlaybackEvidence,recordPlayback,playbackContext,loadPlaybackHistory,hostOf} from './playback-history.js';
import {eventMetadata,updatePlaybackMetadata} from './playback-metadata.js';
import {boundedCastLoad} from './cast-operation.js';
import {playResolvedCandidates} from './resolution-session.js';
import {playSourceChoices} from './playback-selection.js';
import {initSearch} from './search.js';
import {livePosition} from './live-position.js';
import {fetchBuiltInSources,loadDisabledSources,setSourceEnabled,removeLegacyCustomSources,playbackSummary} from './source-settings.js';
import {loadEventPreferences,setEventCategoryEnabled,setEventCategoryOrder,setEventFavorites,tickerEvents,compactEventTitle} from './event-preferences.js';
const $ = selector => document.querySelector(selector);
const homeView = $('[data-view="home"]');
const playerView = $('[data-view="player"]');
const settingsView = $('[data-view="settings"]');
const settingsList = $('#source-list');
const settingsMessage = $('#settings-message');
const categoryList=$('#event-category-list');
const favoritesForm=$('#favorites-form');
const favoritesInput=$('#favorites-input');
const preferencesMessage=$('#preferences-message');
const streamInput = $('#stream-url');
const homeMessage = $('#home-message');
const sourcesButton = $('#sources-button');
const sourceMenu = $('#source-menu');
const video = $('#video');
const stage = $('.player-stage');
const playerEmpty = $('#player-empty');
const emptyCopy = $('#empty-copy');
const message = $('#player-message');
const playButton = $('#play-button');
const muteButton = $('#mute-button');
const refreshButton = $('#refresh-button');
const liveButton = $('#live-button');
const tvButton = $('#tv-button');
const tickerTrack=$('#ticker-track');
const liveTicker=$('#live-ticker');
const exploreButton=$('#explore-button');
let settingsRenderVersion=0;

let hls = null;
let providerFrame=null;
let playbackAttempt=null,pendingMediaError=null;
let candidate = null;
let sourceUrl = '';
let operation = null;
let busy = false;
let localLive = false;
let segmentDuration = 6;
let buffering = true;
let lastProgress = 0;
let lastTime = -1;
let generation = 0;
let castContext = null;
let remotePlayer = null;
let remoteController = null;
let castLoading = false;
let castLoadVersion=0;
let desiredCastItem=null;
let castLoadPromise = null;
let tvMode = null;
let alternatives = [];
let currentEvent = null;
let userPaused = true;
let failedSources = new Set();
let castOwned=false;
let remoteProgress=0;
let remotePosition=-1;
let liveWindowEvents=[];
let liveWindowUpdated=0;
let tickerTimer=0,tickerPauseUntil=0,tickerSetWidth=0,tickerNormalizing=false,tickerAutoScrolling=false,tickerAutoScrollAt=0,tickerHovered=false,tickerAnimating=false,tickerAnimationFrame=0,tickerEventCount=0,tickerSuppressClickUntil=0;
let currentSettingsSection='menu';
const friendly = {
  SOURCE_LIST_TOO_LARGE:'SOURCE LIST TOO LARGE — EXPORT AND REDUCE IT',
  INVALID_URL:'ENTER A VALID PUBLIC LINK', ENTER_EVENT:'ENTER AN EVENT',
  SOURCE_UNAVAILABLE:'CLEAN STREAM COULD NOT LOAD THIS LINK — TRY REFRESH',
  RESOLVER_UNAVAILABLE:'CLEAN STREAM SERVER COULD NOT PROCESS THIS LINK — TRY REFRESH',
  EXTRACTION_FAILED:'CLEAN STREAM COULD NOT EXTRACT VIDEO FROM THIS PAGE',
  SOURCE_NETWORK_ERROR:'CLEAN STREAM COULD NOT REACH A PLAYER ON THIS PAGE',
  FEED_FORMAT_CHANGED:'THIS PROVIDER CHANGED ITS EVENT FEED — CHECK INCOMPLETE',
  FEED_UNAVAILABLE:'THE PROVIDER’S EVENT FEED COULD NOT BE READ — TRY AGAIN',
  EVENT_UNAVAILABLE:'THIS EVENT IS NOT AVAILABLE IN THE PROVIDER’S CURRENT FEED',
  STREAMS_NOT_POSTED:'THE PROVIDER HAS NOT POSTED STREAMS FOR THIS EVENT YET',
  PROVIDER_PLAYER_ONLY:'THIS OPTION USES THE PROVIDER’S PLAYER — CHOOSE A DIRECT VIDEO FOR CAST',
  ORIGINAL_SITE_REQUIRED:'THIS PROVIDER REQUIRES ITS OWN SITE — OPEN A LINK IN SOURCES',
  NO_MEDIA:'NO DIRECT VIDEO FOUND IN THE CHECKED STREAM OPTIONS',
  NO_DEVICE_PLAYBACK:'CHECKED STREAM OPTIONS COULD NOT PLAY ON THIS DEVICE',
  DIRECT_BLOCKED:"PLAYBACK BLOCKED — THIS SOURCE CAN'T PLAY DIRECTLY ON YOUR DEVICE",
  SOURCE_FROZEN:'STREAM UNAVAILABLE — THIS SOURCE HAS STOPPED UPDATING',
  DIRECT_ONLY:'THIS STREAM NEEDS TO BE OPENED AGAIN', NOT_STARTED:'THIS EVENT HAS NOT STARTED',
  CAST_UNAVAILABLE:'THIS SOURCE IS UNAVAILABLE ON YOUR TV',
  CAST_TIMED_OUT:'TV DID NOT RESPOND — TRY CAST AGAIN',
  BROWSER_UNAVAILABLE:'SOURCE CHECKER IS RESTARTING — PRESS REFRESH',
  SOURCE_TIMEOUT:'SOURCE TOOK TOO LONG — TRY REFRESH OR ANOTHER SOURCE',
  SOURCE_ACCESS_BLOCKED:'THIS SITE BLOCKED THE SOURCE CHECKER — TRY ANOTHER SOURCE',
  LIVE_AGGREGATORS_ONLY:'USE A LIVE EVENT LINK FROM AN AGGREGATOR'
};
const search = initSearch(async (item, items, event) => {
  if(item.externalUrl){openOriginalSite(item);return;}
  search.stop();currentEvent=event; alternatives=items; failedSources=new Set();
  sourceUrl=item.sourceUrl;streamInput.value=sourceUrl;
  navigate({view:'player',url:sourceUrl,q:search.query,event:event.id});
  showView('player');userPaused=false;
  const toTV=castConnected();
  await runOperation(async signal => {
    await playSourceChoices({items:[...items],selected:item,event,context:playbackContext(navigator.userAgent,toTV?'cast':'local'),history:loadPlaybackHistory(),signal,
      tryMedia:async choice=>{await playItem(choice,signal,toTV,{refreshOnFailure:false});if(!toTV&&!video.paused){try{await waitForPlaybackProgress(signal);}catch(error){recordPlaybackFailure(error);throw error;}}},
      tryPage:async choice=>{sourceUrl=choice.sourceUrl;await resolveAndPlay(signal,toTV,true);},
      onFailure:choice=>failedSources.add(choice.id)
    });
  });
},q=>{
  leavePlayer();showView('home');navigate({view:'search',q});
},()=>playbackContext(navigator.userAgent,castConnected()?'cast':video.webkitCurrentPlaybackTargetIsWireless?'airplay':'local'));

function sourceKey(item){return item?.id||item?.mediaUrl||item?.embedUrl||item?.externalUrl||item?.sourceUrl||'';}
function openOriginalSite(item){
  const url=new URL(item.externalUrl);if(!['https:','http:'].includes(url.protocol))return;
  if(busy){operation?.abort();operation=null;setBusy(false);}
  window.open(url.href,'_blank','noopener,noreferrer');
}
function sourceLabel(item,index=0){
  if(item?.displayName||item?.name)return String(item.displayName||item.name).toUpperCase()+((item.embedUrl||item.externalUrl)&&item.mirrorLabel?' — '+item.mirrorLabel:'');
  const seed=item?.sourceUrl||item?.mediaUrl;
  try{return new URL(seed).hostname.replace(/^www\./i,'').toUpperCase();}catch{}
  return `SOURCE ${String(index+1).padStart(2,'0')}`;
}
function playerSources(){
  const all=[candidate,...alternatives,...(currentEvent?search.getSources(currentEvent.id):[])].filter(Boolean);
  const map=new Map();
  for(const item of all){
    if(!item.mediaUrl&&!item.embedUrl&&!item.externalUrl&&!item.hasStreamOptions)continue;
    const key=sourceKey(item);if(key&&!map.has(key))map.set(key,item);
  }
  return [...map.values()];
}
function closeSourceMenu(){sourceMenu.hidden=true;sourcesButton.setAttribute('aria-expanded','false');}
function renderSourceMenu(){
  const items=playerSources();sourceMenu.replaceChildren();
  if(!items.length){const empty=document.createElement('div');empty.className='source-menu-empty';empty.textContent='NO SOURCES';sourceMenu.append(empty);}
  for(const [index,item] of items.entries()){
    const row=document.createElement('button');row.type='button';row.className='source-menu-row';row.setAttribute('role','menuitem');
    const label=document.createElement('span');label.className='source-menu-name';label.textContent=sourceLabel(item,index);row.append(label);
    const playing=sourceKey(item)===sourceKey(candidate);
    if(item.externalUrl){const note=document.createElement('span');note.className='source-menu-state';note.textContent='OPEN ORIGINAL SITE';row.append(note);}
    if(playing){const state=document.createElement('span');state.className='source-menu-state';state.textContent=item.embedUrl?'SELECTED':'PLAYING';row.append(state);}
    row.addEventListener('click',async()=>{
      closeSourceMenu();if(item.externalUrl){openOriginalSite(item);return;}if(playing||busy)return;userPaused=false;
      await runOperation(async signal=>{if(item.mediaUrl||item.embedUrl)await playItem(item,signal,Boolean(casting()));else{sourceUrl=item.sourceUrl;await resolveAndPlay(signal,Boolean(casting()));}});
    });
    sourceMenu.append(row);
  }
  sourcesButton.disabled=!items.length;
}

sourcesButton.addEventListener('click',event=>{
  event.stopPropagation();
  if(sourceMenu.hidden){renderSourceMenu();sourceMenu.hidden=false;sourcesButton.setAttribute('aria-expanded','true');}
  else closeSourceMenu();
});
document.addEventListener('pointerdown',event=>{if(!sourceMenu.hidden&&!sourceMenu.contains(event.target)&&event.target!==sourcesButton)closeSourceMenu();});
document.addEventListener('keydown',event=>{if(event.key==='Escape')closeSourceMenu();});
window.addEventListener('cleanstream:sources-updated',event=>{if(currentEvent?.id===event.detail?.eventId&&!sourceMenu.hidden)renderSourceMenu();});

function tickerEventButton(event){
  const button=document.createElement('button');button.type='button';button.className='ticker-event';
  const title=document.createElement('span');title.className='ticker-event-title';title.textContent=compactEventTitle(event);button.append(title);
  if(event.status==='live'){
    const live=document.createElement('span');live.className='inline-live';const dot=document.createElement('span');dot.className='live-separator';dot.textContent='·';const label=document.createElement('span');label.className='live-label';label.textContent='LIVE';live.append(document.createTextNode(' '),dot,document.createTextNode(' '),label);button.append(live);
  }else{
    const when=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'}).format(new Date(event.startTime)).toUpperCase();button.append(document.createTextNode(` · ${when}`));
  }
  button.addEventListener('click',eventClick=>{
    if(performance.now()<tickerSuppressClickUntil)return;
    eventClick.preventDefault();leavePlayer();showView('home');navigate({view:'event',event:event.id,q:event.title});search.showEvent(event);
  });
  return button;
}
const TICKER_HOLD_MS=1500;
const TICKER_SLIDE_MS=180;
function scheduleTicker(delay=TICKER_HOLD_MS){
  clearTimeout(tickerTimer);
  tickerTimer=setTimeout(stepTicker,Math.max(40,delay));
}
function pauseTicker(ms=3500){
  tickerPauseUntil=Math.max(tickerPauseUntil,performance.now()+ms);
  scheduleTicker(Math.max(60,tickerPauseUntil-performance.now()));
}
function markTickerProgrammaticScroll(){
  tickerAutoScrolling=true;tickerAutoScrollAt=performance.now();
  requestAnimationFrame(()=>{tickerAutoScrolling=false;});
}
function normalizeTickerPosition(){
  if(!tickerSetWidth||tickerNormalizing)return;
  tickerNormalizing=true;
  if(liveTicker.scrollLeft<tickerSetWidth*.45){markTickerProgrammaticScroll();liveTicker.scrollLeft+=tickerSetWidth;}
  else if(liveTicker.scrollLeft>tickerSetWidth*1.55){markTickerProgrammaticScroll();liveTicker.scrollLeft-=tickerSetWidth;}
  tickerNormalizing=false;
}
function tickerSets(){return [...tickerTrack.querySelectorAll('.ticker-set')];}
function sizeTickerItems(){
  const width=Math.max(1,Math.floor(liveTicker.clientWidth));
  for(const item of tickerTrack.querySelectorAll('.ticker-event'))item.style.width=`${width}px`;
}
function tickerTargetLeft(item){
  if(!item)return liveTicker.scrollLeft;
  const viewport=liveTicker.getBoundingClientRect(),rect=item.getBoundingClientRect();
  return liveTicker.scrollLeft+(rect.left-viewport.left);
}
function animateTickerTo(target,duration=TICKER_SLIDE_MS){
  cancelAnimationFrame(tickerAnimationFrame);
  const start=liveTicker.scrollLeft,distance=target-start;
  if(Math.abs(distance)<1){liveTicker.scrollLeft=target;return Promise.resolve();}
  tickerAnimating=true;
  return new Promise(resolve=>{
    const started=performance.now();
    const frame=now=>{
      const t=Math.min(1,(now-started)/duration);
      const eased=1-Math.pow(1-t,3);
      markTickerProgrammaticScroll();
      liveTicker.scrollLeft=start+distance*eased;
      if(t<1){tickerAnimationFrame=requestAnimationFrame(frame);return;}
      liveTicker.scrollLeft=target;tickerAnimating=false;resolve();
    };
    tickerAnimationFrame=requestAnimationFrame(frame);
  });
}
async function stepTicker(){
  const now=performance.now();
  if(!tickerSetWidth||tickerEventCount<2||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  if(tickerHovered){scheduleTicker(120);return;}
  if(tickerAnimating){scheduleTicker(60);return;}
  if(now<tickerPauseUntil){scheduleTicker(tickerPauseUntil-now);return;}
  normalizeTickerPosition();
  const sets=tickerSets(),middle=sets[1],third=sets[2];
  const middleButtons=[...(middle?.querySelectorAll('.ticker-event')||[])];
  const thirdButtons=[...(third?.querySelectorAll('.ticker-event')||[])];
  if(!middleButtons.length||!thirdButtons.length){scheduleTicker();return;}
  const left=liveTicker.scrollLeft;
  let target=middleButtons.find(button=>tickerTargetLeft(button)>left+4);
  let wrap=false;
  if(!target){target=thirdButtons[0];wrap=true;}
  await animateTickerTo(tickerTargetLeft(target),TICKER_SLIDE_MS);
  if(wrap){
    markTickerProgrammaticScroll();
    liveTicker.scrollLeft=tickerTargetLeft(middleButtons[0]);
  }
  scheduleTicker(TICKER_HOLD_MS);
}
function startTickerMotion(){
  clearTimeout(tickerTimer);cancelAnimationFrame(tickerAnimationFrame);tickerAnimating=false;
  requestAnimationFrame(()=>{
    sizeTickerItems();
    const sets=tickerSets(),first=sets[0],middle=sets[1];
    tickerSetWidth=first?.getBoundingClientRect().width||0;
    const firstMiddle=middle?.querySelector('.ticker-event');
    if(tickerSetWidth&&firstMiddle){markTickerProgrammaticScroll();liveTicker.scrollLeft=tickerTargetLeft(firstMiddle);}
    if(tickerEventCount>1&&!matchMedia('(prefers-reduced-motion: reduce)').matches)scheduleTicker(TICKER_HOLD_MS);
  });
}
function renderTicker(events){
  const prefs=loadEventPreferences();liveWindowEvents=Array.isArray(events)?events:[];
  clearTimeout(tickerTimer);cancelAnimationFrame(tickerAnimationFrame);tickerAnimating=false;
  const visible=tickerEvents(liveWindowEvents,prefs);tickerTrack.replaceChildren();tickerSetWidth=0;tickerEventCount=visible.length;
  if(!visible.length){const empty=document.createElement('span');empty.className='ticker-empty';empty.textContent='NO LIVE / UPCOMING EVENTS';tickerTrack.append(empty);return;}
  const makeSet=()=>{const set=document.createElement('div');set.className='ticker-set';for(const event of visible)set.append(tickerEventButton(event));return set;};
  tickerTrack.append(makeSet(),makeSet(),makeSet());startTickerMotion();
}
async function loadLiveWindow(force=false){
  const key='cleanstream.liveWindow.v2';
  if(!force){
    try{const saved=JSON.parse(sessionStorage.getItem(key)||'null');if(saved&&Date.now()-saved.time<60000){liveWindowUpdated=saved.time;renderTicker(saved.data.events||[]);return saved.data;}}catch{}
  }
  try{
    const response=await fetch('/api/live-window?hours=24',{cache:'no-store'});if(!response.ok)throw new Error();
    const data=await response.json();liveWindowUpdated=Date.now();renderTicker(data.events||[]);
    try{sessionStorage.setItem(key,JSON.stringify({time:liveWindowUpdated,data}));}catch{}
    return data;
  }catch{
    if(!liveWindowEvents.length){tickerTrack.replaceChildren();const empty=document.createElement('span');empty.className='ticker-empty';empty.textContent='LIVE SCHEDULE UNAVAILABLE';tickerTrack.append(empty);}
    return {events:liveWindowEvents};
  }
}
liveTicker.addEventListener('mouseenter',()=>{tickerHovered=true;pauseTicker(1200);});
liveTicker.addEventListener('mouseleave',()=>{tickerHovered=false;pauseTicker(600);});
liveTicker.addEventListener('pointerdown',()=>pauseTicker(4500));
liveTicker.addEventListener('touchstart',()=>pauseTicker(4500),{passive:true});
liveTicker.addEventListener('scroll',()=>{const manual=!tickerAnimating&&!tickerAutoScrolling&&performance.now()-tickerAutoScrollAt>120;if(manual){pauseTicker(2200);normalizeTickerPosition();}},{passive:true});
liveTicker.addEventListener('wheel',event=>{
  if(Math.abs(event.deltaY)>Math.abs(event.deltaX)){event.preventDefault();liveTicker.scrollLeft+=event.deltaY;}
  pauseTicker(3500);normalizeTickerPosition();
},{passive:false});
let tickerDrag=null;
liveTicker.addEventListener('pointerdown',event=>{
  if(event.pointerType==='touch')return;
  tickerDrag={id:event.pointerId,x:event.clientX,left:liveTicker.scrollLeft,moved:false,captured:false};
});
liveTicker.addEventListener('pointermove',event=>{
  if(!tickerDrag||tickerDrag.id!==event.pointerId)return;
  const delta=event.clientX-tickerDrag.x;
  if(!tickerDrag.moved&&Math.abs(delta)<5)return;
  tickerDrag.moved=true;
  if(!tickerDrag.captured){liveTicker.setPointerCapture?.(event.pointerId);tickerDrag.captured=true;}
  liveTicker.scrollLeft=tickerDrag.left-delta;pauseTicker(3500);
});
liveTicker.addEventListener('pointerup',event=>{
  if(!tickerDrag||tickerDrag.id!==event.pointerId)return;
  const moved=tickerDrag.moved;tickerDrag=null;
  if(moved){tickerSuppressClickUntil=performance.now()+300;pauseTicker(3500);}
});
liveTicker.addEventListener('pointercancel',()=>{tickerDrag=null;});

const tickerResizeObserver=new ResizeObserver(()=>{
  if(!tickerEventCount)return;
  requestAnimationFrame(()=>startTickerMotion());
});
tickerResizeObserver.observe(liveTicker);
addEventListener('cleanstream:event-preferences-changed',()=>renderTicker(liveWindowEvents));
exploreButton.addEventListener('click',async()=>{
  if(!liveWindowEvents.length||Date.now()-liveWindowUpdated>60000)await loadLiveWindow(true);
  leavePlayer();showView('home');navigate({view:'explore'});search.explore(liveWindowEvents);
});
async function playItem(item,signal,toTV=false,{refreshOnFailure=true}={}) {
  sourceUrl=item.sourceUrl||sourceUrl;
  if(item.embedUrl){
    if(toTV)throw new Error('PROVIDER_PLAYER_ONLY');
    await attachProviderPlayer(item,signal);return;
  }
  if(item.expiresAt && item.expiresAt<Date.now()) {
    const data=await apiResolve(signal,true);
    item={...item,...data[0]};
  }
  try{
    if(toTV){await loadOnTV(item,signal);candidate=item;}
    else await attachLocal(item,signal);
  }catch(error){
    if(signal?.aborted)throw error;
    // A signed URL may have expired. One fresh extraction belongs to this click.
    if(refreshOnFailure&&!toTV&&['TIMEOUT','TOKEN_EXPIRED','ACCESS_DENIED'].includes(failureReason(error))){
      try{const fresh=(await apiResolve(signal,true))[0];if(fresh?.mediaUrl&&fresh.mediaUrl!==item.mediaUrl){item={...item,...fresh};await attachLocal(item,signal);return;}}catch(next){if(signal?.aborted)throw next;error=next;}
    }
    recordPlaybackFailure(error);throw error;
  }
  const route=new URL(location.href);
  if(route.searchParams.has('watch') && route.searchParams.get('watch')!==sourceUrl) {
    route.searchParams.set('watch',sourceUrl);history.replaceState(history.state,'',route);
  }
  userPaused=false;
  if(!sourceMenu.hidden)renderSourceMenu();
}
function readable(error) {
  if(friendly[error?.message])return friendly[error.message];
  if(error?.name==='AbortError')return 'CONNECTION INTERRUPTED — TRY AGAIN';
  return 'STREAM UNAVAILABLE — TRY REFRESH OR ANOTHER SOURCE';
}
function startPlaybackFeedback(item,mode='local'){
  const event=currentEvent,context=playbackContext(navigator.userAgent,mode);
  const attempt={item,event,context,startedAt:Date.now(),failed:false,firstProgressAt:0};
  attempt.evidence=new PlaybackEvidence(()=>{
    if(playbackAttempt!==attempt)return;
    const startupMs=Math.max(0,(attempt.firstProgressAt||Date.now())-attempt.startedAt);
    recordPlayback(item,event,context,'success',{startupMs});
    window.dispatchEvent(new CustomEvent('cleanstream:playback-history-changed'));
  });
  playbackAttempt=attempt;
}
function samplePlayback(){
  const attempt=playbackAttempt;if(!attempt)return;
  const onTV=casting(),mode=onTV?'cast':video.webkitCurrentPlaybackTargetIsWireless?'airplay':'local';
  if(attempt.context!==playbackContext(navigator.userAgent,mode)){startPlaybackFeedback(attempt.item,mode);return;}
  const position=onTV?remotePlayer?.currentTime:video.currentTime;
  const playing=onTV?remotePlayer?.playerState==='PLAYING'&&!remotePlayer.isPaused:!video.paused&&!video.ended&&video.readyState>=3&&video.videoWidth>0&&!buffering;
  if(playing&&attempt.evidence.last&&position>attempt.evidence.last.position&&!attempt.firstProgressAt)attempt.firstProgressAt=Date.now();
  attempt.evidence.sample(position,playing);
}
function failureReason(error){
  const code=String(error?.code||error?.message||'');
  if(/401|403/.test(code))return 'ACCESS_DENIED';
  if(/404|EXPIRED/.test(code))return 'TOKEN_EXPIRED';
  if(/TIMED OUT|TIMEOUT|TIMED_OUT/.test(code))return 'TIMEOUT';
  if(/DECODE|CODEC|SUPPORTED/.test(code))return 'FORMAT_UNSUPPORTED';
  if(/NETWORK/.test(code))return 'NETWORK_ERROR';
  return 'PLAYBACK_FAILED';
}
function recordPlaybackFailure(error){
  if(error?.name==='AbortError'||!playbackAttempt||playbackAttempt.failed)return;
  playbackAttempt.failed=true;playbackAttempt.evidence.finished=true;
  recordPlayback(playbackAttempt.item,playbackAttempt.event,playbackAttempt.context,'failure',{reason:failureReason(error)});
}
function playbackInterrupted(error=new Error('PLAYBACK_FAILED')){
  if(!candidate||busy||userPaused||document.hidden||video.webkitCurrentPlaybackTargetIsWireless)return;
  recordPlaybackFailure(error);userPaused=true;say('STREAM INTERRUPTED — PRESS REFRESH OR CHOOSE ANOTHER SOURCE');
}

function showView(name) {
  homeView.classList.toggle('is-active', name === 'home');
  playerView.classList.toggle('is-active', name === 'player');
  settingsView.classList.toggle('is-active', name === 'settings');
  homeView.setAttribute('aria-hidden', String(name !== 'home'));
  playerView.setAttribute('aria-hidden', String(name !== 'player'));
  settingsView.setAttribute('aria-hidden', String(name !== 'settings'));
}
function showSettingsPage(section='menu') {
  const allowed=new Set(['menu','sources','preferences']);currentSettingsSection=allowed.has(section)?section:'menu';
  document.querySelectorAll('[data-settings-page]').forEach(page=>{
    const active=page.dataset.settingsPage===currentSettingsSection;page.hidden=!active;page.classList.toggle('is-active',active);
  });
  settingsMessage.textContent='';preferencesMessage.textContent='';
  if(currentSettingsSection==='sources')renderSettingsSources();
  if(currentSettingsSection==='preferences')renderEventPreferences();
}
function openSettingsPage(section='menu',push=true){
  showView('settings');showSettingsPage(section);if(push)navigate({view:'settings',section});
}
function renderEventPreferences(){
  const prefs=loadEventPreferences();categoryList.replaceChildren();favoritesInput.value=prefs.favorites.join('\n');
  for(const item of prefs.categories){
    const row=document.createElement('div');row.className=`preference-row${item.enabled?'':' is-off'}`;row.dataset.key=item.key;
    const handle=document.createElement('button');handle.type='button';handle.className='preference-drag';handle.setAttribute('aria-label',`Reorder ${item.key}`);handle.textContent='≡';
    const name=document.createElement('span');name.className='preference-name';name.textContent=item.key;
    const toggle=document.createElement('button');toggle.type='button';toggle.className='text-action preference-toggle';toggle.textContent=item.enabled?'ON':'OFF';
    toggle.addEventListener('click',()=>{setEventCategoryEnabled(item.key,!item.enabled);renderEventPreferences();});
    let drag=null;
    handle.addEventListener('pointerdown',event=>{
      event.preventDefault();drag={id:event.pointerId};row.classList.add('is-dragging');handle.setPointerCapture?.(event.pointerId);pauseTicker(5000);
    });
    handle.addEventListener('pointermove',event=>{
      if(!drag||drag.id!==event.pointerId)return;
      const target=document.elementFromPoint(event.clientX,event.clientY)?.closest('.preference-row');
      if(!target||target===row||target.parentElement!==categoryList)return;
      const rect=target.getBoundingClientRect();categoryList.insertBefore(row,event.clientY<rect.top+rect.height/2?target:target.nextSibling);
    });
    const finish=event=>{
      if(!drag||event&&drag.id!==event.pointerId)return;drag=null;row.classList.remove('is-dragging');
      setEventCategoryOrder([...categoryList.children].map(node=>node.dataset.key));renderEventPreferences();
    };
    handle.addEventListener('pointerup',finish);handle.addEventListener('pointercancel',finish);
    row.append(handle,name,toggle);categoryList.append(row);
  }
}
function sourceRow(item,disabled,history){
  const on=item.enabled&&!disabled.has(item.id);
  const row=document.createElement('div');row.className=`custom-source-row builtin-source-row${on?'':' is-off'}`;
  const copy=document.createElement('div');copy.className='custom-source-copy';
  const name=document.createElement('div');name.className='custom-source-domain';name.textContent=item.name;
  const link=document.createElement(item.url?'a':'span');link.className='custom-source-status builtin-source-link';link.textContent=item.host.toUpperCase();
  if(item.url){link.href=item.url;link.target='_blank';link.rel='noopener noreferrer';}
  const played=document.createElement('div');played.className='custom-source-status';
  played.textContent=playbackSummary(history.filter(record=>record.host===item.host));
  copy.append(name,link);
  if(!item.enabled){const status=document.createElement('div');status.className='custom-source-status';status.textContent='TURNED OFF IN THE APP CODE';copy.append(status);}
  copy.append(played);
  const actions=document.createElement('div');actions.className='custom-source-actions';
  if(item.enabled){
    const toggle=document.createElement('button');toggle.type='button';toggle.className='text-action';toggle.textContent=on?'ON':'OFF';
    toggle.setAttribute('aria-label',`${item.name} is ${on?'on':'off'}. Turn ${on?'off':'on'}`);
    toggle.addEventListener('click',()=>{setSourceEnabled(item.id,!on);renderSettingsSources();});
    actions.append(toggle);
  }
  row.append(copy,actions);return row;
}
async function renderSettingsSources() {
  const version=++settingsRenderVersion;
  if(!settingsList.childNodes.length){const loading=document.createElement('div');loading.className='custom-source-empty';loading.textContent='LOADING SOURCES';settingsList.append(loading);}
  let items;
  try{items=await fetchBuiltInSources();}
  catch{if(version!==settingsRenderVersion)return;settingsList.replaceChildren();settingsMessage.textContent='SOURCES COULD NOT LOAD — TRY AGAIN';return;}
  if(version!==settingsRenderVersion)return;
  const disabled=new Set(loadDisabledSources()),history=loadPlaybackHistory();
  settingsList.replaceChildren();settingsMessage.textContent='';
  if(!items.length){const empty=document.createElement('div');empty.className='custom-source-empty';empty.textContent='NO SOURCES';settingsList.append(empty);return;}
  for(const item of items)settingsList.append(sourceRow(item,disabled,history));
}
function openSettings() {openSettingsPage('menu');}

function say(text = '') { message.textContent = text; }
function placeholder(text) {
  emptyCopy.textContent = text;
  playerEmpty.classList.remove('is-hidden');
}
function castSession() { return castContext?.getCurrentSession() || null; }
function stopCastForRouteExit(){
  if(!castOwned||!castSession()||!castContext)return;
  castOwned=false;
  Promise.resolve(castContext.endCurrentSession(true)).catch(()=>{});
}
function castConnected() {
  return Boolean(castSession() && remotePlayer?.isMediaLoaded &&
    remotePlayer.mediaInfo?.customData?.cleanStreamOrigin === location.origin);
}
function casting(){return castConnected()&&remotePlayer.mediaInfo?.customData?.sourceUrl===sourceUrl;}
function setBusy(value) {
  busy = value;
  refreshButton.disabled = value || !sourceUrl;
  refreshButton.textContent = value ? 'LOADING' : 'REFRESH';
  playButton.disabled = value || (!candidate&&!sourceUrl);
  syncControls();
}
function destroyLocal() {
  generation++;playbackAttempt=null;pendingMediaError=null;
  providerFrame?.remove();providerFrame=null;
  hls?.destroy();
  hls = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.classList.remove('is-visible');
  localLive = false;
  buffering = true;
  lastProgress = 0;
  lastTime = -1;
}
function latestLocalPosition() {
  return livePosition({live:localLive||video.duration===Infinity,seekable:video.seekable,syncPosition:hls?.liveSyncPosition,segmentDuration});
}
function knownLive() {
  if(providerFrame)return false;
  return localLive||candidate?.live===true||(candidate?.live!==false&&currentEvent?.status==='live')||video.duration===Infinity||Boolean(casting()&&remotePlayer?.liveSeekableRange&&!remotePlayer.liveSeekableRange.isLiveDone);
}
async function waitForLocalLiveTarget(timeout=2500) {
  const started=Date.now();
  while(Date.now()-started<timeout){
    const target=latestLocalPosition();if(target!==null)return target;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  return latestLocalPosition();
}
function remoteLivePosition() {
  const range = remotePlayer?.liveSeekableRange;
  if (!range || range.isLiveDone || !Number.isFinite(range.end)) return null;
  return Math.max(range.start, range.end - Math.max(2, segmentDuration));
}
function syncControls() {
  const onTV = casting();
  const paused = onTV ? remotePlayer.isPaused : video.paused;
  playButton.textContent = paused ? 'PLAY' : 'PAUSE';
  playButton.classList.toggle('is-active',!paused);playButton.setAttribute('aria-pressed',String(!paused));
  const muted=onTV?remotePlayer.isMuted:video.muted;
  muteButton.classList.toggle('is-active',Boolean(muted));muteButton.setAttribute('aria-pressed',String(Boolean(muted)));
  $('#fullscreen-button').classList.toggle('is-active',Boolean(document.fullscreenElement));
  updatePlaybackMetadata(currentEvent,candidate,{active:playerView.classList.contains('is-active')&&Boolean(candidate),paused});
  muteButton.textContent = (onTV ? remotePlayer.isMuted : video.muted) ? 'UNMUTE' : 'MUTE';
  const target = onTV ? remoteLivePosition() : latestLocalPosition();
  const position = onTV ? remotePlayer.currentTime : video.currentTime;
  const progressing = onTV
    ? remotePlayer.playerState === 'PLAYING'
    : !buffering && !video.ended && Date.now() - lastProgress < 5000;
  const live=knownLive();
  const atLive = target !== null && !paused && progressing && !busy && !castLoading &&
    position >= target - Math.max(2, segmentDuration / 2);
  liveButton.disabled = busy || !live;
  liveButton.classList.toggle('has-live', live);
  liveButton.classList.toggle('is-live', atLive);
  liveButton.setAttribute('aria-label', atLive ? 'Playing live' : 'Go to live');
  liveButton.title = live ? (atLive ? 'At the latest available video' : 'Jump to live') : 'Live position unavailable';
  stage.classList.toggle('is-casting', onTV);
  if (onTV && !busy) placeholder('PLAYING ON TV');
  sourcesButton.disabled=!playerSources().length;
  updateTVButton();
  if(providerFrame){playButton.disabled=true;muteButton.disabled=true;liveButton.disabled=true;tvButton.disabled=true;tvButton.title='Use the provider player’s controls';}
  else muteButton.disabled=busy;
}
async function attachProviderPlayer(item,signal){
  const target=new URL(item.embedUrl);if(!['https:','http:'].includes(target.protocol)||target.origin===location.origin)throw new Error('INVALID_URL');
  destroyLocal();candidate=item;userPaused=false;placeholder('LOADING PROVIDER PLAYER');
  const frame=document.createElement('iframe');frame.className='provider-player';frame.title=item.mirrorLabel||'Provider live player';
  frame.setAttribute('sandbox','allow-scripts allow-same-origin allow-presentation');
  frame.setAttribute('allow','autoplay; encrypted-media; picture-in-picture');frame.allowFullscreen=true;frame.referrerPolicy='no-referrer';
  providerFrame=frame;
  if(signal.aborted){providerFrame=null;throw signal.reason||new DOMException('Cancelled','AbortError');}
  // A provider owns its loading/play button. Do not wait for every ad/image in
  // a cross-origin frame, or treat its load event as playback confirmation.
  frame.src=target.href;stage.append(frame);
  playerEmpty.classList.add('is-hidden');say('PROVIDER PLAYER — USE ITS CONTROLS');syncControls();
}

async function apiResolve(signal, refresh = false) {
  const response = await fetch('/api/resolve', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({url: sourceUrl, refresh}), signal
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error('RESOLVER_UNAVAILABLE'); }
  if (!response.ok) throw new Error(data.code || 'RESOLVER_UNAVAILABLE');
  if (!data.candidates?.length) throw new Error('NO PLAYABLE MEDIA FOUND');
  return data.candidates;
}
async function probeManifest(item, signal, url = item.mediaUrl, depth = 0) {
  if (!item.isHls || depth > 3) return null;
  const response = await fetch(url, {signal, cache: 'no-store'});
  if (!response.ok) throw new Error('SOURCE_UNAVAILABLE');
  const text = await response.text();
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('INVALID STREAM PLAYLIST');
  if (text.includes('#EXT-X-STREAM-INF:')) {
    const lines = text.split(/\r?\n/);
    const index = lines.findIndex(line => line.startsWith('#EXT-X-STREAM-INF:'));
    const next = lines.slice(index + 1).find(line => line.trim() && !line.startsWith('#'));
    return next ? probeManifest(item, signal, new URL(next.trim(), response.url || new URL(url, location.href)).href, depth + 1) : null;
  }
  return {
    live: !text.includes('#EXT-X-ENDLIST') && !text.includes('#EXT-X-PLAYLIST-TYPE:VOD'),
    duration: Number(text.match(/#EXT-X-TARGETDURATION:(\d+)/)?.[1]) || 6
  };
}
function waitForMedia(signal) {
  return new Promise((resolve, reject) => {
    let timer;
    const finish = error => {
      clearTimeout(timer);
      video.removeEventListener('canplay', ready);
      video.removeEventListener('error', failed);
      signal.removeEventListener('abort', cancelled);
      error ? reject(error) : resolve();
    };
    const ready = () => finish();
    const failed = () => finish(pendingMediaError||new Error(video.error?.code===3?'DECODE_ERROR':'VIDEO COULD NOT LOAD'));
    const cancelled = () => finish(new DOMException('Cancelled', 'AbortError'));
    if (signal.aborted) return cancelled();
    video.addEventListener('canplay', ready);
    video.addEventListener('error', failed);
    signal.addEventListener('abort', cancelled, {once: true});
    timer = setTimeout(() => finish(new Error('STREAM TIMED OUT')), 14000);
  });
}
async function attachLocal(item,signal,engine='preferred'){
  destroyLocal();
  const thisGeneration = generation;
  candidate=item;pendingMediaError=null;startPlaybackFeedback(item);
  localLive=item.live===true;
  segmentDuration=item.segmentDuration||6;
  stage.classList.remove('is-casting');
  placeholder('LOADING');
  const ready = waitForMedia(signal);
  // Attach rejection handling immediately, even if setup throws synchronously.
  ready.catch(() => {});
  video.classList.add('is-visible');
  const safari=/iPhone|iPad|iPod/.test(navigator.userAgent)||/Safari/.test(navigator.userAgent)&&!/Chrome|Chromium|Edg\/|CriOS|FxiOS/.test(navigator.userAgent);
  const useHls=item.isHls&&window.Hls?.isSupported()&&(engine==='hls'||!safari||!video.canPlayType('application/vnd.apple.mpegurl'));
  if(useHls){
    if (!window.Hls?.isSupported()) throw new Error('HLS IS NOT SUPPORTED IN THIS BROWSER');
    hls = new Hls({enableWorker: true, lowLatencyMode: true, liveSyncDurationCount: 3});
    hls.on(Hls.Events.LEVEL_UPDATED, (_event, data) => {
      if (generation !== thisGeneration) return;
      localLive = Boolean(data.details.live);
      segmentDuration = data.details.targetduration || 6;
      syncControls();
    });
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (generation !== thisGeneration || !data.fatal) return;
      pendingMediaError=new Error(data.response?.code?`HTTP_${data.response.code}`:data.type==='mediaError'?'DECODE_ERROR':'NETWORK_ERROR');
      buffering = true;
      say('STREAM INTERRUPTED — PRESS REFRESH');
      syncControls();
      // Trigger readiness failure so refresh can re-extract the source.
      video.dispatchEvent(new Event('error'));
      if(!busy)playbackInterrupted(pendingMediaError);
    });
    hls.loadSource(item.mediaUrl);
    hls.attachMedia(video);
  } else {
    video.src = item.mediaUrl;
    video.load();
    if (item.isHls) {
      probeManifest(item, signal).then(info => {
        if (info && generation === thisGeneration) {
          localLive = info.live; segmentDuration = info.duration; syncControls();
        }
      }).catch(() => {});
    }
  }
  try{await ready;}catch(error){if(!signal.aborted&&item.isHls&&!useHls&&engine==='preferred'&&window.Hls?.isSupported())return attachLocal(item,signal,'hls');throw error;}
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  segmentDuration=item.segmentDuration||segmentDuration;
  playerEmpty.classList.add('is-hidden');
  try { await video.play(); say(); }
  catch(error) {if(error.name!=='NotAllowedError')throw error;say('READY — PRESS PLAY');}
  syncControls();
}
async function resolveAndPlay(signal, toTV = false, refresh = false) {
  const root=sourceUrl;
  await playResolvedCandidates({signal,
    open:networkSignal=>fetch('/api/resolve',{method:'POST',headers:{'content-type':'application/json'},signal:networkSignal,
      body:JSON.stringify({url:root,refresh,stream:true,playbackHistory:loadPlaybackHistory().filter(value=>value.context===playbackContext(navigator.userAgent,toTV?'cast':'local'))})}),
    onCandidate:item=>{const key=item.mediaUrl||item.embedUrl||item.externalUrl;if(!alternatives.some(value=>(value.mediaUrl||value.embedUrl||value.externalUrl)===key))alternatives.push(item);if(!sourceMenu.hidden)renderSourceMenu();},
    onProgress:progress=>{if(!candidate)say(`CHECKING STREAM OPTIONS · ${progress.checkedRoutes}/${progress.totalRoutes}`);},
    play:async item=>{
      await playItem(item,signal,toTV&&Boolean(castSession()),{refreshOnFailure:false});
      if(toTV||video.paused)return;
      try{await waitForPlaybackProgress(signal);}catch(error){recordPlaybackFailure(error);throw error;}
    }
  });
}
function waitForPlaybackProgress(signal){
  return new Promise((resolve,reject)=>{
    const proof=new PlaybackEvidence(()=>finish()),deadline=Date.now()+10000;let timer;
    const finish=error=>{clearInterval(timer);signal.removeEventListener('abort',cancel);error?reject(error):resolve();};
    const cancel=()=>finish(signal.reason||new DOMException('Cancelled','AbortError'));
    const sample=()=>{
      if(signal.aborted)return cancel();
      if(pendingMediaError||video.error)return finish(pendingMediaError||new Error('PLAYBACK_FAILED'));
      if(Date.now()>deadline)return finish(new Error('STREAM TIMED OUT'));
      proof.sample(video.currentTime,!video.paused&&!video.ended&&video.readyState>=3&&video.videoWidth>0&&!buffering);
    };
    signal.addEventListener('abort',cancel,{once:true});timer=setInterval(sample,250);sample();
  });
}
async function runOperation(task) {
  operation?.abort();
  const controller = new AbortController();
  operation = controller;
  setBusy(true);
  say();
  try { await task(controller.signal); }
  catch (error) {
    if (!controller.signal.aborted) {
      userPaused=true;
      placeholder(error.message==='ORIGINAL_SITE_REQUIRED'?'PROVIDER SITE REQUIRED':'TRY REFRESH');
      console.warn('Playback failed', error.name, error.message);
      say(readable(error));
    }
  } finally {
    if (operation === controller) { operation = null; setBusy(false); }
  }
}
async function openStream(push=true,restoreEvent=null) {
  search.stop(); currentEvent=restoreEvent;alternatives=[];failedSources=new Set();userPaused=false;
  let url;
  try {
    const raw = streamInput.value.trim();
    if (!raw) throw new Error();
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
  } catch { homeMessage.textContent = 'ENTER A VALID URL'; streamInput.focus(); return; }
  homeMessage.textContent = '';
  sourceUrl = url.href;
  showView('player');
  if(push)navigate({view:'player',url:sourceUrl});
  const toTV = castConnected();
  await runOperation(async signal => {
    return resolveAndPlay(signal,toTV);
  });
}
async function refreshStream() {
  if (busy || !sourceUrl) return;
  const toTV = castConnected();
  userPaused=false;failedSources.clear();
  await runOperation(async signal => {
    if (candidate) {
      try {
        await playItem(candidate,signal,toTV);
        return;
      } catch (error) { if (signal.aborted) throw error; }
    }
    say('RECONNECTING TO SOURCE');
    await resolveAndPlay(signal, toTV, true);
  });
}

function updateTVButton() {
  const airplay = typeof video.webkitShowPlaybackTargetPicker === 'function';
  const castReady = Boolean(castContext);
  const chromium=/Chrome|Chromium|Edg\//.test(navigator.userAgent);
  tvMode = chromium?(castReady?'cast':null):airplay?'airplay':castReady?'cast':null;
  tvButton.hidden = !tvMode;
  tvButton.textContent = tvMode === 'airplay' ? 'AIRPLAY' : 'CAST';
  tvButton.classList.toggle('is-connected', castConnected() || Boolean(video.webkitCurrentPlaybackTargetIsWireless));
  tvButton.disabled = busy || castLoading || !candidate;
  tvButton.title = tvMode === 'cast' ? 'Choose a Google Cast device' : 'Choose an AirPlay device';
}
function mediaMime(item) {
  if (item.isHls) return 'application/vnd.apple.mpegurl';
  const type = item.contentType?.split(';')[0];
  if (type?.startsWith('video/')) return type;
  const url = item.mediaUrl || '';
  return /\.webm(?:$|\?)/i.test(url) ? 'video/webm' : 'video/mp4';
}
async function loadOnTV(item, signal) {
  const session = castSession();
  if (!session) throw new Error('NO CAST DEVICE CONNECTED');
  const loadVersion=++castLoadVersion;desiredCastItem=item;
  startPlaybackFeedback(item,'cast');
  castLoading = true;
  updateTVButton();
  try {
    const live=Boolean(item.live);
    segmentDuration=item.segmentDuration || segmentDuration;
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const media = new chrome.cast.media.MediaInfo(new URL(item.mediaUrl, location.href).href, mediaMime(item));
    media.streamType = live ? chrome.cast.media.StreamType.LIVE : chrome.cast.media.StreamType.BUFFERED;
    media.metadata = new chrome.cast.media.GenericMediaMetadata();
    const metadata=eventMetadata(currentEvent,item,location.origin);
    media.metadata.title=metadata.title;media.metadata.subtitle=metadata.artist;
    if(metadata.artwork.length)media.metadata.images=metadata.artwork.map(image=>new chrome.cast.Image(image.src));
    media.customData = {event:currentEvent,loadVersion:loadVersion,cleanStreamOrigin:location.origin, sourceUrl, isHls:item.isHls, segmentDuration, live, id:item.id, castEligible:item.castEligible, expiresAt:item.expiresAt};
    const request = new chrome.cast.media.LoadRequest(media);
    request.autoplay = true;
    if (!live && video.currentTime > 0) request.currentTime = video.currentTime;
    await boundedCastLoad(session,request,{signal,onLateResolution:()=>{
      if(loadVersion!==castLoadVersion&&desiredCastItem&&castOwned&&!castLoading&&playerView.classList.contains('is-active')&&castSession()===session)loadOnTV(desiredCastItem).catch(()=>say('TV CONNECTION INTERRUPTED — TRY CAST AGAIN'));
    }});
    if(loadVersion!==castLoadVersion||signal?.aborted)throw new DOMException('Cancelled','AbortError');
    castOwned=true;remoteProgress=Date.now();remotePosition=-1;userPaused=false;
    // Only stop the local download after the receiver accepts the media.
    destroyLocal();startPlaybackFeedback(item,'cast');
    placeholder('PLAYING ON TV');
    say();
  } catch (error) {
    if(error.name==='AbortError')throw error;
    recordPlaybackFailure(error);console.warn('Cast load failed',error.code);throw error.message==='CAST_TIMED_OUT'?error:new Error('CAST_UNAVAILABLE');
  } finally {if(loadVersion===castLoadVersion){castLoading=false;syncControls();}}
}
function adoptCastMedia() {
  const media = castSession()?.getMediaSession()?.media;
  if (!media) return;
  try {
    const url = new URL(media.contentId);
    const intended=new URL(location.href).searchParams.get('watch');
    if(operation||busy||castLoading||!intended||intended!==media.customData?.sourceUrl||media.customData?.cleanStreamOrigin!==location.origin||url.protocol!=='https:')return;
    if(currentEvent&&currentEvent.id!==media.customData?.event?.id)return;
    currentEvent=media.customData?.event||currentEvent;
    candidate = {...media.customData, mediaUrl:url.href, isHls:Boolean(media.customData?.isHls), contentType:media.contentType};
    castOwned=true;remoteProgress=Date.now();userPaused=Boolean(remotePlayer?.isPaused);
    sourceUrl = media.customData?.sourceUrl || sourceUrl;
      streamInput.value = sourceUrl;
    segmentDuration = media.customData?.segmentDuration || 6;
    showView('player');
    navigate({view:'player',url:sourceUrl},true);
    destroyLocal();
    setBusy(false);
  } catch { /* A different receiver session must not replace our current source. */ }
}
window.__onGCastApiAvailable = available => {
  if (!available || !window.cast?.framework || castContext) return;
  castContext = cast.framework.CastContext.getInstance();
  castContext.setOptions({
    receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    autoJoinPolicy: chrome.cast.AutoJoinPolicy.TAB_AND_ORIGIN_SCOPED
  });
  remotePlayer = new cast.framework.RemotePlayer();
  remoteController = new cast.framework.RemotePlayerController(remotePlayer);
  remoteController.addEventListener(cast.framework.RemotePlayerEventType.ANY_CHANGE, syncControls);
  castContext.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, updateTVButton);
  castContext.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, event => {
    if (event.sessionState === cast.framework.SessionState.SESSION_RESUMED) adoptCastMedia();
    if (event.sessionState === cast.framework.SessionState.SESSION_ENDED) {
      castOwned=false;
      stage.classList.remove('is-casting');
      if (candidate && playerView.classList.contains('is-active') && !busy) {
        refreshStream();
      }
    }
    syncControls();
  });
  updateTVButton();
};

tvButton.addEventListener('click', async () => {
  if(busy)return;
  if(!candidate&&sourceUrl){await runOperation(signal=>resolveAndPlay(signal));return;}
  if(!candidate)return;
  if (tvMode === 'airplay') {
    video.webkitShowPlaybackTargetPicker();
    return;
  }
  if (tvMode !== 'cast') return;
  try {
    // Called directly from the click, preserving the browser's user gesture.
    await castContext.requestSession();
    if (castSession() && !casting() && !castLoadPromise) {
      castLoadPromise = loadOnTV(candidate);
      await castLoadPromise;
    }
  } catch (error) {
    if (error !== 'cancel' && error?.code !== 'cancel') {
      say('CAST UNAVAILABLE — CHECK YOUR TV AND LOCAL NETWORK PERMISSION');
    }
  } finally { castLoadPromise = null; updateTVButton(); }
});
$('#link-form').addEventListener('submit', event => {event.preventDefault();openStream();});
$('#settings-button').addEventListener('click', openSettings);
document.querySelectorAll('[data-open-settings]').forEach(button=>button.addEventListener('click',()=>openSettingsPage(button.dataset.openSettings)));
favoritesForm.addEventListener('submit',event=>{event.preventDefault();const prefs=setEventFavorites(favoritesInput.value);favoritesInput.value=prefs.favorites.join('\n');preferencesMessage.textContent='FAVORITES SAVED';});
$('#settings-back').addEventListener('click',()=>{
  if(currentSettingsSection!=='menu'){showSettingsPage('menu');navigate({view:'settings',section:'menu'},true);return;}
  if(history.state?.cleanStream&&history.state.depth>0)history.back();
  else {navigate({view:'home'},true);restoreRoute();}
});
refreshButton.addEventListener('click', refreshStream);
$('#back-button').addEventListener('click', () => {
  if(history.state?.cleanStream && history.state.depth>0)history.back();
  else {const q=new URL(location.href).searchParams.get('q');navigate(q?{view:'search',q}:{view:'home'},true);restoreRoute();}
});
playButton.addEventListener('click', async () => {
  if (casting()) { userPaused=!remotePlayer.isPaused;remoteController.playOrPause(); return; }
  if(busy)return;
  if(!candidate&&sourceUrl){await runOperation(signal=>resolveAndPlay(signal));return;}
  if(!candidate)return;
  if (!video.paused) {userPaused=true;video.pause();}
  else {
    try { userPaused=false;await video.play(); say(); }
    catch { say('PLAYBACK COULD NOT START — PRESS REFRESH'); }
  }
});
muteButton.addEventListener('click', () => {
  if (casting()) remoteController.muteOrUnmute();
  else video.muted = !video.muted;
  syncControls();
});
liveButton.addEventListener('click', async () => {
  if (casting()) {
    const target = remoteLivePosition();
    if (target === null) {say('LIVE POSITION IS STILL LOADING');return;}
    const media = castSession()?.getMediaSession();
    const request = new chrome.cast.media.SeekRequest();
    userPaused=false;request.currentTime = target;
    request.resumeState = chrome.cast.media.ResumeState.PLAYBACK_START;
    media?.seek(request, () => say(), () => say('COULD NOT JUMP TO LIVE — PRESS REFRESH'));
    return;
  }
  const target = await waitForLocalLiveTarget();
  if (target === null) {say('LIVE POSITION IS STILL LOADING');return;}
  userPaused=false;video.currentTime = target;
  try { await video.play(); say(); }
  catch { say('PRESS PLAY TO RESUME'); }
});
$('#fullscreen-button').addEventListener('click', async () => {
  if (casting()) { say('VIDEO IS PLAYING ON YOUR TV'); return; }
  try {
    if(providerFrame){if(document.fullscreenElement)await document.exitFullscreen();else if(stage.requestFullscreen)await stage.requestFullscreen();else say('USE THE PROVIDER PLAYER’S FULLSCREEN BUTTON');return;}
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    else await stage.requestFullscreen?.();
  } catch { say('FULLSCREEN IS UNAVAILABLE'); }
});
for (const name of ['play', 'pause', 'volumechange', 'durationchange', 'progress', 'seeked', 'webkitcurrentplaybacktargetiswirelesschanged']) {
  video.addEventListener(name, syncControls);
}
video.addEventListener('playing', () => { userPaused=false;buffering = false; lastProgress = Date.now(); syncControls(); });
video.addEventListener('waiting', () => { buffering = true; syncControls(); });
video.addEventListener('ended', () => { buffering = true; syncControls(); });
video.addEventListener('error', () => {
  buffering = true;
  if(!busy&&candidate&&!casting())playbackInterrupted(pendingMediaError||new Error(video.error?.code===3?'DECODE_ERROR':'PLAYBACK_FAILED'));
  syncControls();
});
video.addEventListener('timeupdate', () => {
  if (video.currentTime !== lastTime) { lastTime = video.currentTime; lastProgress = Date.now(); }
  syncControls();samplePlayback();
});
video.addEventListener('pause', () => {if(!busy && !castLoading && !casting() && !video.ended && !video.error)userPaused=true;});
setInterval(() => {
  if (!playerView.classList.contains('is-active')) return;
  syncControls();
  if(!userPaused&&!busy&&!casting()&&!document.hidden&&!video.webkitCurrentPlaybackTargetIsWireless&&lastProgress&&Date.now()-lastProgress>18000)playbackInterrupted(new Error('TIMEOUT'));
  if(castOwned && castSession() && !busy && !castLoading){
    if(remotePlayer?.isMediaLoaded && remotePlayer.isPaused)userPaused=true;
    if(remotePlayer?.playerState==='PLAYING'){userPaused=false;if(remotePosition!==remotePlayer.currentTime){remotePosition=remotePlayer.currentTime;remoteProgress=Date.now();}}
    if(!userPaused&&remoteProgress&&Date.now()-remoteProgress>18000)playbackInterrupted(new Error('TIMEOUT'));
  }
  samplePlayback();
}, 1000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){lastProgress=Date.now();syncControls();}});
document.addEventListener('fullscreenchange',syncControls);
if(navigator.mediaSession){
  for(const [action,handler] of Object.entries({
    play:()=>{if(casting()){if(remotePlayer.isPaused)remoteController.playOrPause();}else video.play().catch(()=>{});userPaused=false;},
    pause:()=>{if(casting()){if(!remotePlayer.isPaused)remoteController.playOrPause();}else video.pause();userPaused=true;},
    seekto:details=>{if(knownLive())liveButton.click();else if(casting()){remotePlayer.currentTime=details.seekTime;remoteController.seek();}else video.currentTime=details.seekTime;}
  }))try{navigator.mediaSession.setActionHandler(action,handler);}catch{}
}
updateTVButton();
syncControls();

if(window.__castReady || window.cast?.framework) window.__onGCastApiAvailable(true);

function leavePlayer() {
  closeSourceMenu();
  operation?.abort();operation=null;userPaused=true;
  castLoadVersion++;desiredCastItem=null;castLoading=false;
  destroyLocal();candidate=null;currentEvent=null;alternatives=[];sourceUrl='';setBusy(false);say();
}
function navigate(state,replace=false) {
  if(new URL(location.href).searchParams.has('watch') && state.view!=='player')stopCastForRouteExit();
  const url=new URL('/',location.origin);
  if(state.q)url.searchParams.set('q',state.q);
  if(state.view==='settings')url.searchParams.set('settings',state.section||'menu');
  if(state.view==='explore')url.searchParams.set('explore','1');
  if(state.view==='event'&&state.event)url.searchParams.set('event',state.event);
  if(state.view==='player') {
    url.searchParams.set('watch',state.url);
    if(state.event)url.searchParams.set('event',state.event);
    if(state.live!==undefined && state.live!==null)url.searchParams.set('live',state.live?'1':'0');
  }
  const same=url.href===location.href;
  const depth=(history.state?.cleanStream?history.state.depth:0)+(replace||same?0:1);
  history[replace||same?'replaceState':'pushState']({cleanStream:true,depth},'',url);
}
let routeGeneration=0;
async function restoreRoute() {
  const token=++routeGeneration;
  const params=new URL(location.href).searchParams;
  if(playerView.classList.contains('is-active')&&!params.has('watch'))stopCastForRouteExit();
  search.stop();leavePlayer();
  const q=params.get('q'),url=params.get('watch');
  if(params.has('settings')){
    const section=params.get('settings');showView('settings');showSettingsPage(section==='1'?'menu':section||'menu');return;
  }
  if(url) {
    streamInput.value=url;let restoreEvent=null;
    if(!restoreEvent&&params.get('event')){
      try{const response=await fetch(`/api/event/${encodeURIComponent(params.get('event'))}`);if(response.ok)restoreEvent=(await response.json()).event;}catch{}
      if(!restoreEvent&&q){try{const response=await fetch(`/api/events?q=${encodeURIComponent(q)}`);if(response.ok)restoreEvent=(await response.json()).events?.find(item=>item.id===params.get('event'))||null;}catch{}}
    }
    if(token!==routeGeneration)return;
    sourceUrl=url;currentEvent=restoreEvent;showView('player');placeholder('PRESS PLAY OR REFRESH TO LOAD STREAM');setBusy(false);
    if(token!==routeGeneration)return;
    if(!restoreEvent&&q && params.get('event')) {
      try {
        const response=await fetch(`/api/events?q=${encodeURIComponent(q)}`);
        const data=await response.json();
        if(token===routeGeneration)currentEvent=data.events?.find(e=>e.id===params.get('event'))||null;
      }catch{}
    }
    syncControls();
  } else if(params.get('explore')==='1') {
    showView('home');
    const data=await loadLiveWindow(false);if(token!==routeGeneration)return;
    search.explore(data.events||[]);
  } else if(params.get('event')) {
    showView('home');
    let event=null;
    try{const response=await fetch(`/api/event/${encodeURIComponent(params.get('event'))}`);if(response.ok)event=(await response.json()).event;}catch{}
    if(!event&&q){
      try{const response=await fetch(`/api/events?q=${encodeURIComponent(q)}`);if(response.ok)event=(await response.json()).events?.find(item=>item.id===params.get('event'))||null;}catch{}
    }
    if(token!==routeGeneration)return;
    if(event)search.showEvent(event);else if(q)await search.search(q,false);else search.reset();
  } else {
    showView('home');
    if(q)await search.search(q,false);
    else {search.reset();$('#event-query').value='';streamInput.value='';homeMessage.textContent='';}
  }
}
document.querySelectorAll('.home-link').forEach(link=>link.addEventListener('click',event=>{
  event.preventDefault();navigate({view:'home'});restoreRoute();
}));
addEventListener('popstate',restoreRoute);
if(!history.state?.cleanStream)history.replaceState({cleanStream:true,depth:0},'');
async function bootstrap(){
  removeLegacyCustomSources();
  await restoreRoute();
  loadLiveWindow(false);
}
bootstrap();
setInterval(()=>{if(homeView.classList.contains('is-active')&&!homeView.classList.contains('has-results'))loadLiveWindow(true);},60000);

function fitMasthead() {
  const title=$('.masthead');
  if(!homeView.classList.contains('is-active'))return;
  title.style.fontSize='';
  const available=$('.site-header').clientWidth;
  const range=document.createRange();range.selectNodeContents(title);
  const width=range.getBoundingClientRect().width;
  if(width>available)title.style.fontSize=`${parseFloat(getComputedStyle(title).fontSize)*available/width}px`;
}
new ResizeObserver(()=>requestAnimationFrame(fitMasthead)).observe($('.site-header'));
new MutationObserver(()=>requestAnimationFrame(fitMasthead)).observe(homeView,{attributes:true,attributeFilter:['class']});
document.fonts.ready.then(fitMasthead);
