export function discoveryMessage(data){
  if(data.hasMore)return 'NO SOURCES YET';
  if(data.partial)return data.sources?.length?'MORE OPTIONS AVAILABLE':'CHECK INCOMPLETE';
  return {SOURCES_UNAVAILABLE:'SOURCES UNAVAILABLE'}[data.status]||'NO SOURCES FOUND';
}
