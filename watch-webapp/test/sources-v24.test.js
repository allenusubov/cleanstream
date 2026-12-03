import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {loadDisabledSources,setSourceEnabled,sourceEnabled,removeLegacyCustomSources,playbackSummary,DISABLED_SOURCES_KEY,LEGACY_CUSTOM_SOURCE_KEY} from '../public/source-settings.js';
import {builtInSources,cleanDisabledIds} from '../lib/discovery.js';

const storage=()=>{const data=new Map();return {data,getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,String(value)),removeItem:key=>data.delete(key)};};
const builtIns=JSON.parse(fs.readFileSync(new URL('../sources.json',import.meta.url),'utf8'));

test('settings list every built-in source with a name, host and link',()=>{
  const list=builtInSources();
  assert.equal(list.length,builtIns.length);
  for(const item of list){assert.ok(item.id);assert.ok(item.name);assert.ok(item.host);assert.match(item.url,/^https?:\/\//);}
  assert.ok(list.some(item=>item.name==='PPV.ST'&&item.host==='ppv.st'));
});

test('built-in sources can be turned off and back on per device',()=>{
  const s=storage();
  assert.deepEqual(loadDisabledSources(s),[]);
  setSourceEnabled('ppvst',false,s);setSourceEnabled('ppvst',false,s);
  assert.deepEqual(loadDisabledSources(s),['ppvst']);assert.equal(sourceEnabled('ppvst',s),false);assert.equal(sourceEnabled('wildgames',s),true);
  setSourceEnabled('ppvst',true,s);
  assert.deepEqual(loadDisabledSources(s),[]);
  s.setItem(DISABLED_SOURCES_KEY,'not json');assert.deepEqual(loadDisabledSources(s),[]);
});

test('old custom source data is removed and playback history is left alone',()=>{
  const s=storage();
  s.setItem(LEGACY_CUSTOM_SOURCE_KEY,JSON.stringify([{url:'https://example.com/'}]));
  s.setItem('cleanstream.playbackHistory.v1','[{"host":"ppv.st"}]');
  removeLegacyCustomSources(s);
  assert.equal(s.getItem(LEGACY_CUSTOM_SOURCE_KEY),null);
  assert.equal(s.getItem('cleanstream.playbackHistory.v1'),'[{"host":"ppv.st"}]');
});

test('playback summary uses plain counts',()=>{
  assert.equal(playbackSummary([]),'NOT PLAYED ON THIS BROWSER YET');
  assert.equal(playbackSummary([{successes:1},{successes:4,failures:1}]),'PLAYED 5 TIMES · FAILED 1 TIME');
});

test('server only accepts real built-in ids when turning sources off',()=>{
  assert.deepEqual(cleanDisabledIds(['ppvst','made-up','ppvst',42]),['ppvst']);
  assert.deepEqual(cleanDisabledIds('ppvst'),[]);
});

test('HTTP sources list is served and the old custom checker is switched off',async()=>{
  const {app}=await import('../server.js');
  const server=http.createServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const list=await fetch(`${base}/api/sources`);assert.equal(list.status,200);
    const data=await list.json();assert.equal(data.sources.length,builtIns.length);
    const checker=await fetch(`${base}/api/source-test`,{method:'POST',headers:{'content-type':'application/json'},body:'{"url":"https://example.com"}'});
    assert.equal(checker.status,410);
    assert.equal((await fetch(`${base}/custom-sources.js`)).status,404);
    const page=await (await fetch(`${base}/`)).text();
    assert.ok(!page.includes('CUSTOM SOURCES'));assert.ok(page.includes('id="source-list"'));
  }finally{server.close();}
});
