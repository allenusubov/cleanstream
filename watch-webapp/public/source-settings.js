// Built-in sources are listed by the server. This device only remembers which
// ones the viewer switched off.
export const DISABLED_SOURCES_KEY='cleanstream.disabledSources.v1';
// Old custom-source data from earlier versions. Removed on startup.
export const LEGACY_CUSTOM_SOURCE_KEY='cleanstream.customSources.v1';

export function loadDisabledSources(storage=globalThis.localStorage){
  let parsed=[];try{parsed=JSON.parse(storage?.getItem(DISABLED_SOURCES_KEY)||'[]');}catch{}
  if(!Array.isArray(parsed))return [];
  return [...new Set(parsed.map(value=>String(value||'').trim()).filter(value=>value&&value.length<=128))].sort();
}
export function setSourceEnabled(id,enabled,storage=globalThis.localStorage){
  const off=new Set(loadDisabledSources(storage));
  if(enabled)off.delete(String(id));else off.add(String(id));
  const list=[...off].sort();
  try{storage?.setItem(DISABLED_SOURCES_KEY,JSON.stringify(list));}catch{}
  return list;
}
export function sourceEnabled(id,storage=globalThis.localStorage){return !loadDisabledSources(storage).includes(String(id));}
export function disabledSourcesKey(storage=globalThis.localStorage){return loadDisabledSources(storage).join(',');}
export function removeLegacyCustomSources(storage=globalThis.localStorage){
  try{storage?.removeItem(LEGACY_CUSTOM_SOURCE_KEY);}catch{}
}
export async function fetchBuiltInSources(fetcher=globalThis.fetch){
  const response=await fetcher('/api/sources',{cache:'no-store'});
  if(!response.ok)throw new Error('SOURCES UNAVAILABLE');
  const data=await response.json();
  return Array.isArray(data?.sources)?data.sources:[];
}
// Plain-words summary of how a site has done on this browser.
export function playbackSummary(records=[]){
  const played=records.reduce((n,row)=>n+(Number(row.successes)||0),0);
  const failed=records.reduce((n,row)=>n+(Number(row.failures)||0),0);
  if(!played&&!failed)return 'NOT PLAYED ON THIS BROWSER YET';
  const parts=[];
  if(played)parts.push(`PLAYED ${played} TIME${played===1?'':'S'}`);
  if(failed)parts.push(`FAILED ${failed} TIME${failed===1?'':'S'}`);
  return parts.join(' · ');
}
