import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import {mergeProviders} from '../lib/provider-registry.js';
import {WorkPool,publicURL} from '../lib/network.js';
import {eachConcurrent,withSignal} from '../lib/discovery-control.js';
import {discoveryMessage} from '../public/source-request.js';
import {eventMetadata} from '../public/playback-metadata.js';
import {boundedCastLoad} from '../public/cast-operation.js';

test('custom routes merge without replacing built-in adapters or dropping other roots',()=>{
  const sites=mergeProviders([{id:'streamed',type:'streamed',displayHost:'streamed.pk',enabled:true,restrictLeagues:true,leagues:['NBA']}],[
    {id:'custom',custom:true,enabled:true,displayHost:'streamed.pk',indexUrls:['https://streamed.pk/nba'],categories:{NBA:['https://streamed.pk/basketball']}},
    {id:'a',custom:true,enabled:true,displayHost:'example.com',indexUrls:['https://example.com/live']},
    {id:'b',custom:true,enabled:true,displayHost:'example.com',indexUrls:['https://example.com/nba']}
  ]);
  assert.equal(sites.length,2);assert.equal(sites[0].type,'streamed');assert.equal(sites[0].restrictLeagues,true);assert.deepEqual(sites[1].indexUrls,['https://example.com/live','https://example.com/nba']);
});

test('cancellation removes queued browser work and stops scheduled providers',async()=>{
  const pool=new WorkPool(1),controller=new AbortController();let release;
  const first=pool.run(()=>new Promise(resolve=>release=resolve));
  const next=pool.run(()=>assert.fail('Cancelled work must not start'),controller.signal);controller.abort();await assert.rejects(next);assert.equal(pool.queue.length,0);release();await first;assert.equal(pool.active,0);
  const abort=new AbortController();let calls=0;
  await withSignal(abort.signal,()=>eachConcurrent(Array.from({length:1400}),2,async()=>{calls++;abort.abort();}));
  assert.ok(calls<=2);
});

test('all providers beyond twelve can be scheduled with bounded concurrency',async()=>{
  let active=0,peak=0,calls=0;
  const cursor=await eachConcurrent(Array.from({length:25}),3,async()=>{active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,1));calls++;active--;});
  assert.equal(calls,25);assert.equal(cursor,25);assert.equal(peak,3);
});

test('partial checks never claim exhaustive absence',()=>{assert.match(discoveryMessage({partial:true}),/INCOMPLETE/);assert.match(discoveryMessage({hasMore:true}),/YET/);});

test('event titles and transparent league artwork replace generic playback branding',()=>{
  const meta=eventMetadata({title:'KNICKS VS CELTICS',league:'NBA'},{},'https://app.example');
  assert.equal(meta.title,'KNICKS VS CELTICS');assert.equal(meta.artwork[0].src,'https://app.example/artwork/nba.png');
  assert.equal(eventMetadata({title:'UFC MAIN EVENT',league:'UFC'}).title,'UFC MAIN EVENT');
});

test('Cast load has a timeout and responds to cancellation',async()=>{
  await assert.rejects(boundedCastLoad({loadMedia:()=>new Promise(()=>{})},{},{timeout:10}),/CAST_TIMED_OUT/);
  const controller=new AbortController();const pending=boundedCastLoad({loadMedia:()=>new Promise(()=>{})},{},{signal:controller.signal});controller.abort();await assert.rejects(pending,error=>error.name==='AbortError');
});
