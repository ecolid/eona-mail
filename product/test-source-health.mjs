import {test} from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {openStore} from './store.mjs';import {sourceHealthAPI,sourceHealth} from './source-health.mjs';
import {sourceAPI} from './source-api.mjs';
const account={id:'one',address:'owner@example.test',imap:{discovery:'all',folders:[{name:'INBOX',kind:'inbox'}]}};
const fixture=async t=>{const root=await mkdtemp(join(tmpdir(),'mail-health-')),config={mode:'personal',owner:{id:'owner'},accounts:[account],data_root:root,origin:'http://127.0.0.1:8799'},store=await openStore(config);t.after(async()=>{store.close();await rm(root,{recursive:true,force:true})});return {store,config};};
test('coverage remains unknown before inventory; new folders are discovered and gaps are counted, not reported healthy',async t=>{
 const {store,config}=await fixture(t);let time=1000000000000;const options={clock:()=>time};
 assert.equal((await sourceHealth(store.db,config,options)).accounts[0].coverage,'stale');
 const folders=[{name:'INBOX',kind:'inbox'},{name:'项目/归档',kind:'archive'},{name:'Junk',kind:'junk'}];
 await sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders},store,config,options);
 let health=await sourceHealth(store.db,config,options);assert.equal(health.accounts[0].folders.length,3);assert.equal(health.accounts[0].coverage,'stale');
 for(const f of folders)await sourceHealthAPI('/internal/product/source-coverage',{account:'one',folder:f.name,validity:'1',uids:f.name==='INBOX'?['1']:[],selected_count:Number(f.name==='INBOX')},store,config,options);
 health=await sourceHealth(store.db,config,options);assert.equal(health.accounts[0].connection,'connected');assert.equal(health.accounts[0].coverage,'incomplete');assert.equal(health.accounts[0].folders[0].missing_count,1);
 time+=300001;health=await sourceHealth(store.db,config,options);assert.equal(health.accounts[0].connection,'stale');assert.equal(health.accounts[0].coverage,'stale');assert.equal(health.accounts[0].folders[0].missing_count,null);
});
test('failed LIST retains known folders and last success; failed folder cannot report empty/complete',async t=>{
 const {store,config}=await fixture(t),folders=[{name:'INBOX',kind:'inbox'},{name:'Projects',kind:'archive'}];
 await sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders},store,config);
 for(const f of folders)await sourceHealthAPI('/internal/product/source-coverage',{account:'one',folder:f.name,validity:'1',uids:[],selected_count:0},store,config);
 assert.equal((await sourceHealth(store.db,config)).accounts[0].coverage,'complete');
 await sourceHealthAPI('/internal/product/source-coverage',{account:'one',folder:'Projects',error:'source_folder_unavailable'},store,config);
 assert.equal((await sourceHealth(store.db,config)).accounts[0].coverage,'error');
 await sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'error',folders:[]},store,config);
 const h=(await sourceHealth(store.db,config)).accounts[0];assert.equal(h.connection,'error');assert.equal(h.folders.length,2);assert.ok(h.last_success);
});
test('discovery does not expand a configured-only account or accept invented write roles',async t=>{
 const {store,config}=await fixture(t);config.accounts=[{...account,imap:{folders:account.imap.folders}}];
 await assert.rejects(()=>sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders:[{name:'Other',kind:'archive'}]},store,config),/scope_invalid/);
 config.accounts=[account];await assert.rejects(()=>sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders:[{name:'Other',kind:'trash'}]},store,config),/scope_invalid/);
 await assert.rejects(()=>sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders:[{name:'INBOX',kind:'archive'}]},store,config),/scope_invalid/);
});
test('UIDVALIDITY changes and a removed directory cannot erase an unresolved original',async t=>{
 const {store,config}=await fixture(t),folders=[...account.imap.folders,{name:'Old project',kind:'archive'}];
 await sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders},store,config);
 await store.db.prepare('INSERT INTO product_source_status(account,folder,validity,last_uid,backfill_cursor,backfill_until,state,gaps_json,checked_at) VALUES(?,?,?,?,?,?,?,?,?)').bind('one','Old project','2',9,9,9,'error',JSON.stringify([{uid:'9',validity:'1',historical:true,retry_after:0}]),new Date().toISOString()).run();
 for(const f of folders)await sourceHealthAPI('/internal/product/source-coverage',{account:'one',folder:f.name,validity:'2',uids:[],selected_count:0},store,config);
 let h=(await sourceHealth(store.db,config)).accounts[0];assert.equal(h.coverage,'pending');assert.equal(h.folders[1].missing_count,0);assert.equal(h.folders[1].pending_count,1);
 await sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders:account.imap.folders},store,config);
 h=(await sourceHealth(store.db,config)).accounts[0];assert.equal(h.coverage,'pending');assert.equal(h.folders[1].error,'source_directory_removed');assert.equal(h.folders[1].missing_count,null);assert.equal(h.folders[1].pending_count,1);
});

test('scheduled inbox freshness is independent of full coverage and rolls back to legacy evidence',async t=>{
 const {store,config}=await fixture(t);
 let time=1000000000000;const options={clock:()=>time};
 const inbox={account:'one',folder:'INBOX'};
 const catalog={account:'one',state:'connected',folders:account.imap.folders};
 const read=async()=>(await sourceHealth(store.db,config,options)).accounts[0];
 await sourceHealthAPI('/internal/product/source-inventory',{...catalog,scheduled:true},store,config,options);
 await sourceHealthAPI('/internal/product/source-coverage',{...inbox,validity:'1',uids:[],selected_count:0},store,config,options);
 await sourceHealthAPI('/internal/product/source-poll',{...inbox,error:''},store,config,options);
 const first=await read();
 assert.equal(first.folders[0].poll.state,'ok');
 time+=6*60_000;
 const expired=await read();
 assert.equal(expired.folders[0].poll.state,'stale');
 assert.equal(expired.folders[0].state,'complete');
 assert.equal(expired.connection,'stale');
 await sourceHealthAPI('/internal/product/source-coverage',{...inbox,error:'source_folder_unavailable'},store,config,options);
 await sourceHealthAPI('/internal/product/source-poll',{...inbox,error:''},store,config,options);
 const archivedError=await read();
 assert.equal(archivedError.folders[0].state,'error');
 assert.equal(archivedError.folders[0].poll.state,'ok');
 time+=1000;
 await sourceHealthAPI('/internal/product/source-poll',{...inbox,error:'source_new_pending'},store,config,options);
 const pending=await read();
 assert.equal(pending.folders[0].poll.state,'error');
 assert.equal(pending.folders[0].poll.last_success,archivedError.folders[0].poll.checked_at);
 await assert.rejects(()=>sourceHealthAPI('/internal/product/source-poll',{...inbox,folder:'Archive',error:''},store,config,options),/source_poll_invalid/);
 await sourceHealthAPI('/internal/product/source-inventory',catalog,store,config,options);
 assert.equal((await read()).folders[0].poll,undefined);
});

test('validated source membership closes an index discrepancy without closing a missing original',async t=>{
 const {store,config}=await fixture(t);
 let time=1000000000000;
 const options={clock:()=>time,secrets:()=> 'test-source-worker'};
 const post=(path,body)=>sourceAPI(new Request('http://fixture.test/internal/product/'+path,{
  method:'POST',headers:{authorization:'Bearer test-source-worker','content-type':'application/json'},body:JSON.stringify(body)
 }),store,config,options);
 const scope={account:'one',folder:'INBOX',validity:'1'};
 const original={historical:true,retry_after:253402300799,attempts:4,reason:'original',validity:'1'};
 const gaps=[{...original,uid:'7'},{...original,uid:'8'},{...original,uid:'9'}];
 const status={...scope,state:'error',last_uid:10,backfill_cursor:10,backfill_until:10,gaps};
 assert.equal((await post('source-inventory',{account:'one',folders:account.imap.folders,state:'connected'})).status,200);
 assert.equal((await post('source-status',status)).status,200);

 const checks=[{uid:'7',indexed:true},{uid:'8',indexed:true},{uid:'9',indexed:false}];
 const mismatched=await post('source-coverage',{...scope,uids:['8'],selected_count:2,index_checks:checks});
 assert.equal(mismatched.status,400);
 assert.equal((await mismatched.json()).error,'source_inventory_unverified');
 const unknown=(await sourceHealth(store.db,config,options)).accounts[0].folders[0];
 assert.equal(unknown.missing_count,null);assert.equal(unknown.pending_count,3);
 const checked=await post('source-coverage',{...scope,uids:['8'],selected_count:1,index_checks:checks});
 const evidence=await checked.json();
 assert.deepEqual(evidence.membership,{checked_at:time,present:['8'],index_only:['7'],absent:['9']});
 assert.deepEqual(evidence.missing,['8']);
 const flag=gap=>({...gap,index_only_at:time,membership_checked_at:time});
 assert.equal((await post('source-status',{...status,gaps:gaps.map(flag)})).status,409);
 assert.equal((await post('source-status',{...status,gaps:[flag(gaps[0]),gaps[1],
  {...gaps[2],source_absent_at:time,membership_checked_at:time}]})).status,200);
 assert.equal((await post('source-status',{...status,gaps:[gaps[1]]})).status,409);
 const folder=() => sourceHealth(store.db,config,options).then(health=>health.accounts[0].folders[0]);
 assert.equal((await folder()).missing_count,1);
 assert.equal((await folder()).index_only_count,1);
 assert.equal((await folder()).source_absent_count,1);
 assert.equal((await folder()).state,'incomplete');

 time+=60_000;
 await post('source-coverage',{...scope,uids:['7','8'],selected_count:2,index_checks:checks});
 assert.equal((await folder()).missing_count,2);
 assert.equal((await post('source-status',status)).status,200);
 assert.equal((await folder()).index_only_count,undefined);
 assert.equal((await folder()).source_absent_count,undefined);
});


test('reported gaps require a fresh source snapshot and resolve against exact current receipts',async t=>{
 const {store,config}=await fixture(t);
 let time=1000000000000;
 const options={clock:()=>time};
 const scope={account:'one',folder:'INBOX',validity:'2'};
 const oldGap={uid:'99',validity:'2',historical:true,retry_after:253402300799,attempts:4};
 const newGap={...oldGap,uid:'8',validity:'2'};
 await sourceHealthAPI('/internal/product/source-inventory',{account:'one',state:'connected',folders:account.imap.folders},store,config,options);
 const add=store.db.prepare('INSERT INTO product_source_status (account,folder,validity,last_uid,backfill_cursor,backfill_until,state,checked_at,gaps_json) VALUES(?,?,?,?,?,?,?,?,?)');
 await add.bind('one','INBOX','2',100,100,100,'error',new Date(time).toISOString(),JSON.stringify([oldGap,newGap])).run();
 const verify=body=>sourceHealthAPI('/internal/product/source-coverage',{...scope,...body},store,config,options);
 const read=async()=>(await sourceHealth(store.db,config,options)).accounts[0].folders[0];
 await verify({uids:['8']}); // A collector without a checked count cannot publish an exact gap.
 assert.equal((await read()).missing_count,null);assert.equal((await read()).pending_count,2);
 time++;
 await verify({uids:['8'],selected_count:1});
 assert.equal((await read()).missing_count,1);assert.equal((await read()).pending_count,1);
 const raw=Buffer.from('From: fixture@example.test\r\nTo: owner@example.test\r\nDate: Sun, 25 Oct 2026 10:00:00 +0000\r\nSubject: Exact receipt\r\n\r\nBody\r\n');
 await store.ingest(raw,{...scope,uid:'8',kind:'inbox',historical:true,validity:'1'});
 assert.equal((await read()).missing_count,1);
 await store.ingest(raw,{...scope,uid:'8',kind:'inbox',historical:true});
 const archived=await read();
 assert.deepEqual([archived.archived_count,archived.remote_count,archived.missing_count,archived.pending_count],[1,1,0,1]);
 assert.equal(archived.state,'pending');
 time++;
 await verify({error:'source_folder_unavailable'});
 const failed=await read();
 assert.equal(failed.state,'error');assert.equal(failed.verified_at,archived.verified_at);
 assert.deepEqual([failed.remote_count,failed.archived_count,failed.missing_count,failed.pending_count],[null,null,null,1]);
 time++;
 await verify({uids:['8','9'],selected_count:2});
 assert.equal((await read()).missing_count,1);
 await store.db.prepare("UPDATE product_source_status SET validity='3' WHERE account='one' AND folder='INBOX'").run();
 assert.equal((await read()).missing_count,null);
});
