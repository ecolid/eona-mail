import {test} from 'node:test';import assert from 'node:assert/strict';
import {translateInline,protectTranslationText,validateInlineSegments,validateTranslatedText} from './src/translation-inline.js';
import {fetchWithIdentity,testHooks,cachedInlineTranslation,reconcileTranslationReceipts} from './src/index.js';
import {SQLiteD1} from './sv/storage.mjs';
import {cachedSegments} from './src/translation-cache.js';
import {splitTranslationNode} from './src/mail-translation-view.js';
import {needsMailTranslation,isTranslationLiteral} from './src/translation-language.js';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
const mockAI={run:async(model,input)=>({response:JSON.stringify({items:JSON.parse(input.messages.at(-1).content).items.map(x=>({id:x.id,text:'译文 '+x.text}))}),usage:{prompt_tokens:30,completion_tokens:30}})};
test('long reader nodes split losslessly without changing existing cache keys',()=>{
 const existing='a'.repeat(8000);
 assert.deepEqual(splitTranslationNode(existing),[existing]);
 const unbroken='a'.repeat(1999)+'𠮷'+'b'.repeat(7800);
 const parts=splitTranslationNode(unbroken);
 assert.equal(parts.join(''),unbroken);
 assert.equal(parts[0].length,1999);
 assert(parts.length>1&&parts.every(part=>part.length<=2000));
 for(const part of parts)assert.deepEqual(validateInlineSegments([part]),[part]);
});
test('translation preserves domains, brands, URLs, prices and verification codes',()=>{const text='OpenAI UptimeRobot status.example.test https://example.test/path?token=123 sample@example.test $18.28 2026-10-12 003480';const p=protectTranslationText(text);assert.equal(p.restore(p.source),text);assert.throws(()=>p.restore('译文'),/identifier_missing/);});
test('markers cannot move between segments, duplicate or collide with literal mail text',()=>{
 const a=protectTranslationText('Price $18.28',0),b=protectTranslationText('Code 004210',1);
 assert.throws(()=>b.restore(a.source),/identifier_unknown/);
 assert.throws(()=>a.restore(a.source+' __KEEP_0_0__'),/identifier_duplicate/);
 const text='Literal __KEEP_0__ and __KEEP_0_1__ beside 123%45';
 const p=protectTranslationText(text,2);assert.equal(p.restore(p.source),text);
 assert.equal(protectTranslationText('123$45').restore(protectTranslationText('123$45').source),'123$45');
});
test('protected-only nodes preserve exact dates, brands and codes without a model purchase',async()=>{
 const source=['OpenAI','003480','October 12, 2026 at 1:08 AM (PDT)','https://example.test/link?code=123'];
 const r=await translateInline({AI:{run:async()=>{throw Error('unnecessary_purchase');}}},source);
 assert.deepEqual(r.translated,source);
});
test('product specifications preserve identifiers while surrounding prose still translates',async()=>{
 const spec='Example Graphics Orion RTX 5070 12G GAMING TRIO OC 12GB GDDR7 PCI Express Gen 5';
 const prose='Your graphics card will ship in 2 days.';
 const db=new SQLiteD1(':memory:');
 try{
  let calls=0;
  const env={MAILDB:db,AI:{run:async(_model,input)=>{
   calls++;
   const {items}=JSON.parse(input.messages.at(-1).content);
   assert.deepEqual(items,[{id:1,text:'Your graphics card will ship in __KEEP_1_0__ days.'}]);
   return {response:{items:[{id:1,text:'您的显卡将在 __KEEP_1_0__ 天内发货。'}]}};
  }}};
  const expected=[spec,'您的显卡将在 2 天内发货。'];
  assert.deepEqual((await cachedSegments(env,1,[spec,prose])).translated,expected);
  const cached=await cachedSegments(env,1,[spec,prose],{cacheOnly:true});
  assert.deepEqual(cached.translated,expected);
  assert.equal(calls,1);
 }finally{db.close();}
});
test('fragment repair leaves the protected values outside model output',async()=>{
 let calls=0;
 const r=await translateInline({AI:{run:async(model,input)=>{
  calls++;const packet=JSON.parse(input.messages.at(-1).content);
  if(calls===1)return {response:{items:[{id:0,text:'wrong __KEEP_99_0__'}]}};
  assert.equal(packet.read_only_context,undefined);assert.equal(packet.items.length,2);
  assert(packet.items.every(x=>!/__KEEP_|003480|OpenAI/.test(x.text)));
  return {response:{items:packet.items.map((x,i)=>({...x,text:i===0?'登录 ':' 验证码 '}))}};
 }}},['Login OpenAI verification code 003480']);
 assert.equal(r.translated[0],'登录 OpenAI 验证码 003480');
});
test('only invalid items are repaired and every additional call passes the quota gate',async()=>{
 let calls=0,gates=0;const committed=[];
 const r=await translateInline({AI:{run:async(model,input)=>{
  const items=JSON.parse(input.messages.at(-1).content).items;calls++;
  if(calls===1)items[1].text='wrong __KEEP_0_0__';else assert.equal(items.length,1);
  return {response:{items}};
 }}},['Price 123','Code 004210','Hello'],{gate:async()=>{gates++;return true;},onValidated:async(id)=>committed.push(id)});
 assert.deepEqual(r.translated,['Price 123','Code 004210','Hello']);assert.equal(calls,2);assert.equal(gates,2);assert.deepEqual(committed,[0,2,1]);
});
test('validated nodes survive a failed repair and the next request resumes only missing nodes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'translation-partial-'));const db=new SQLiteD1(join(root,'mail.db'));
 try{
  let calls=0;const env={MAILDB:db,AI:{run:async(model,input)=>{calls++;const packet=JSON.parse(input.messages.at(-1).content),items=packet.items;
   return {response:{items:items.map(x=>({...x,text:calls===2||x.id===1?'wrong __KEEP_99_0__':x.text}))}};
  }}};
  await assert.rejects(cachedSegments(env,1,['Price 123','Code 456','Hello']),/fragment_identifier/);
  assert.equal(await db.prepare('SELECT count(*) n FROM translation_segment_cache').first('n'),2);
  env.AI.run=async(model,input)=>{calls++;const items=JSON.parse(input.messages.at(-1).content).items;assert.equal(items.length,1);return {response:{items}};};
  const r=await cachedSegments(env,1,['Price 123','Code 456','Hello']);assert.deepEqual(r.translated,['Price 123','Code 456','Hello']);assert.equal(calls,3);
 }finally{db.close();await rm(root,{recursive:true,force:true});}
});
test('multiple faulty nodes share one repair without passing identifiers back to the model',async()=>{
 let calls=0;
 const input=['Payment $18.28 is due','Your code is 004210','Read https://example.test before Monday'];
 const result=await translateInline({AI:{run:async(model,request)=>{
  const packet=JSON.parse(request.messages.at(-1).content);
  if(++calls===1)return {response:{items:packet.items.map(x=>({...x,text:'missing identifier'}))}};
  assert.equal(calls,2);
  assert.doesNotMatch(JSON.stringify(packet),/__KEEP_|18\.28|004210|example\.test/);
  return {response:{items:packet.items.map(x=>({...x,text:'译 '+x.text.trim()}))}};
 }}},input,{neighborContext:'A nearby cached invoice uses $1.50.'});
 assert.equal(calls,2);
 assert.deepEqual(result.translated,['译 Payment $18.28 译 is due','译 Your code is 004210','译 Read https://example.test 译 before Monday']);
});

test('smaller batches save partial translations when a full request exceeds local quota',async()=>{
 const input=Array.from({length:4},(_,i)=>'Paragraph '+i+' '+('English words '.repeat(38)));
 let calls=0,remaining=310;
 const committed=[];
 const env={AI:{run:async(...args)=>{calls++;return mockAI.run(...args);}}};
 await assert.rejects(translateInline(env,input,{gate:async reserve=>{
  if(reserve>remaining)throw Object.assign(Error('translation_budget'),{budget:{remaining}});
  remaining-=reserve;return true;
 },onValidated:async id=>committed.push(id)}),/translation_budget/);
 assert.equal(calls,1);
 assert.deepEqual(committed,[0]);
});
test('full translation splits long input without truncation and checks every segment',async()=>{const source=Array.from({length:25},(_,i)=>'Paragraph '+i+' '+('word '.repeat(80)));let calls=0;const r=await translateInline({AI:{run:async(...args)=>{calls++;return mockAI.run(...args)}},TRANSLATE_MODEL:'@cf/meta/llama-3.3-70b-instruct-fp8-fast'},source);assert.ok(calls>1);assert.equal(r.truncated,false);assert.equal(r.translated.length,source.length);assert.ok(r.translated.at(-1).endsWith(source.at(-1)));});
test('missing IDs cannot be cached as a successful translation',async()=>{await assert.rejects(translateInline({AI:{run:async()=>({response:'{"items":[]}'})}},['First','Second']),/segment_count/);});
test('an invalid segment id does not discard other translations or accept an ambiguous value',async()=>{
 const source=['Your update is ready.','The invoice is available.','Please review the latest report.','We will contact you tomorrow.'];
 const requests=[];
 const beforeRetry=[];
 const result=await translateInline({AI:{run:async(_model,input)=>{
  const ids=JSON.parse(input.messages.at(-1).content).items.map(item=>item.id);
  requests.push(ids);
  if(requests.length===1)return {response:{items:[{id:3,text:'我们明天联系您。'},{id:1,text:'发票已准备好。'},
   {id:0,text:'您的更新已就绪。'},{id:2,text:42},{id:1,text:'不要采用这个有冲突的译文。'},{id:91,text:'没有来源。'}]}};
  assert.deepEqual(ids,[1,2]);
  assert.deepEqual(beforeRetry,[0,3]);
  return {response:{items:[{id:1,text:'可以查看发票了。'},{id:2,text:'请查看最新报告。'}]}};
 }}},source,{onValidated:async id=>{if(requests.length===1)beforeRetry.push(id);}});
 assert.deepEqual(requests,[[0,1,2,3],[1,2]]);
 assert.deepEqual(result.translated,['您的更新已就绪。','可以查看发票了。','请查看最新报告。','我们明天联系您。']);
});
test('input bounds and quota prevent unbounded model calls',async()=>{assert.throws(()=>validateInlineSegments(['x'.repeat(8001)]),/size_limit/);let called=false;await assert.rejects(translateInline({AI:{run:async()=>{called=true;}}},['mail'],{gate:async()=>false}),/budget/);assert.equal(called,false);});
test('authenticated root labels own login mode before scripts execute',async()=>{
 const db=new SQLiteD1(':memory:');try{
  const r=await fetchWithIdentity(new Request('https://inbox.example.test/'),{PUBLIC_HOST:'inbox.example.test',MAILDB:db}, {authenticated:true});
  const html=await r.text();assert.equal(r.status,200);assert.match(html,/<body data-account-auth="true" data-mail-density="compact" class="e-ui">/);assert.match(html,/#login\{[^}]*display:none/);assert.match(html,/body\[data-account-auth\] #login\{display:none!important/);assert.equal(r.headers.get('cache-control'),'no-store');
 }finally{db.close()}
});
test('real HTML response permits parent text translation while prohibiting active mail content',async()=>{const source='<table><tr><td>Hello</td></tr></table><script>throw Error("untrusted")</script>';const env={PUBLIC_HOST:'inbox.example.test',MAILDB:{prepare:()=>({bind:()=>({first:async()=>({html_key:'html/test'})})})},ATTACH:{get:async()=>({body:source})}};const r=await fetchWithIdentity(new Request('https://inbox.example.test/api/email/1/html'),env,{authenticated:true});assert.equal(r.status,200);const policy=r.headers.get('content-security-policy');assert.match(policy,/sandbox allow-same-origin;/);assert.match(policy,/script-src 'none'/);assert.match(policy,/connect-src 'none'/);assert.match(policy,/form-action 'none'/);assert.doesNotMatch(policy,/allow-scripts|allow-forms|allow-popups|allow-top-navigation/);const rendered=await r.text();assert.match(rendered,/<td>Hello<\/td>/);assert.doesNotMatch(rendered,/<script\b/);assert.match(source,/<script\b/);assert.equal(r.headers.get('cache-control'),'no-store');});
test('browser input translates once, cache reuses exact source and leaves originals unchanged',async()=>{const root=await mkdtemp(join(tmpdir(),'translation-cache-'));const db=new SQLiteD1(join(root,'mail.db'));try{await db.exec('CREATE TABLE emails(id INTEGER PRIMARY KEY,subject TEXT,text_body TEXT);INSERT INTO emails VALUES(1,\'Monitor is UP: status.example.test\',\'Original body\');CREATE TABLE backup_state(k TEXT PRIMARY KEY,v TEXT);CREATE TABLE ai_usage(day TEXT PRIMARY KEY,calls INTEGER,in_tokens INTEGER,out_tokens INTEGER,tr_in_tokens INTEGER,tr_out_tokens INTEGER);');let calls=0;const env={PUBLIC_HOST:'inbox.example.test',MAILDB:db,AI:{run:async(...args)=>{calls++;return mockAI.run(...args);}},AI_DAILY_NEURONS:'8000'};const post=()=>fetchWithIdentity(new Request('https://inbox.example.test/api/email/1/translate',{method:'POST',headers:{origin:'https://inbox.example.test','content-type':'application/json'},body:JSON.stringify({format:'inline-v1',segments:['Hello','Best,']})}),env,{authenticated:true});let r=await post();assert.equal(r.status,200,await r.clone().text());assert.equal((await r.json()).cached,false);r=await post();assert.equal((await r.json()).cached,true);assert.equal(calls,1);const other=()=>fetchWithIdentity(new Request('https://inbox.example.test/api/email/1/translate',{method:'POST',headers:{origin:'https://inbox.example.test','content-type':'application/json'},body:JSON.stringify({format:'inline-v1',segments:['Another section']})}),env,{authenticated:true});assert.equal((await(await other()).json()).cached,false);assert.equal((await(await post()).json()).cached,true);assert.equal(calls,2);assert.equal(await db.prepare('SELECT count(*) AS n FROM translations_inline_parts').first('n'),2);assert.equal((await db.prepare('SELECT text_body FROM emails WHERE id=1').first()).text_body,'Original body');}finally{db.close();await rm(root,{recursive:true,force:true});}});
test('invalid old cached translation is replaced by validated text',async()=>{
 const root=await mkdtemp(join(tmpdir(),'translation-repair-')),db=new SQLiteD1(join(root,'mail.db'));
 const env={MAILDB:db,AI:mockAI},source=['could replace him? ('];
 const fetch=cacheOnly=>cachedSegments(env,1,source,{cacheOnly});
 try{
  await fetch(false);
  await db.prepare('UPDATE translation_segment_cache SET translated=?').bind('可能取代他（'+']}]]'.repeat(130)).run();
  assert.equal(await fetch(true),null);
  assert.equal((await fetch(false)).cached,false);
  assert.equal((await fetch(false)).cached,true);
  await db.prepare("UPDATE translation_segment_cache SET model='mail-history-source-retained-v1',translated=source_text").run();
  assert.deepEqual((await fetch(true)).translated,source);
  await db.prepare("UPDATE translation_segment_cache SET translated='不一致的译文'").run();
  assert.equal(await fetch(true),null);
 }finally{db.close();await rm(root,{recursive:true,force:true});}
});

test('provider JSON tails cannot enter cached prose',()=>{assert.throws(()=>validateTranslatedText('will not renew the contract (','不会续约（"}, {'),/text_invalid/);});

test('session-cached HTML transport preserves the sandbox document and an equally restrictive content policy',async()=>{
 const html='<p>Original mail</p><script>unsafe()</script>',env={MAILDB:{prepare:()=>({bind:()=>({first:async()=>({html_key:'fixture'})})})},ATTACH:{get:async()=>({body:html})}};
 const r=await fetchWithIdentity(new Request('https://inbox.example.test/api/email/1/html?format=json'),env,{authenticated:true});const content=await r.json();assert.match(content.html,/<p>Original mail<\/p>/);assert.doesNotMatch(content.html,/<script\b/);assert.match(html,/<script\b/);for(const directive of ["script-src 'none'","connect-src 'none'","form-action 'none'","base-uri 'none'"])assert(content.policy.includes(directive));assert.equal(r.headers.get('cache-control'),'no-store');
});


test('read-only context is reserved as input only and cannot inflate translated output',async()=>{
 let maxTokens=0,reserved=0;
 const result=await translateInline({AI:{run:async(model,input)=>{maxTokens=input.max_tokens;assert.equal(JSON.parse(input.messages.at(-1).content).read_only_context.length,4000);return mockAI.run(model,input);}}},['The service is available.'],{neighborContext:'x'.repeat(4000),gate:async(value)=>{reserved=value;return value<500;}});
 assert.ok(maxTokens<200);assert.ok(reserved<500);assert.equal(result.translated.length,1);
});

test('background pauses before the manual allowance while explicit translation remains usable',async()=>{
 const root=await mkdtemp(join(tmpdir(),'translation-manual-reserve-')),db=new SQLiteD1(join(root,'mail.db'));
 try{
  await db.exec('CREATE TABLE backup_state(k TEXT PRIMARY KEY,v TEXT);CREATE TABLE ai_usage(day TEXT PRIMARY KEY,calls INTEGER,in_tokens INTEGER,out_tokens INTEGER,tr_in_tokens INTEGER,tr_out_tokens INTEGER);');
  await db.prepare('INSERT INTO backup_state VALUES(?,?)').bind('tag_model_extra:'+new Date().toISOString().slice(0,10),'7100').run();
  let calls=0;const env={MAILDB:db,AI_DAILY_NEURONS:'8000',AI:{run:async(...args)=>{calls++;return mockAI.run(...args);}}};
  await assert.rejects(cachedInlineTranslation(env,1,['The service is available.'],{automatic:true}),error=>error.message==='translation_budget'&&error.budget.limit===7000);
  assert.equal(calls,0);const translated=await cachedInlineTranslation(env,1,['The service is available.']);assert.equal(translated.translated.length,1);assert.equal(calls,1);
  await db.prepare('UPDATE backup_state SET v=? WHERE k=?').bind('8000','tag_model_extra:'+new Date().toISOString().slice(0,10)).run();
  assert.equal((await cachedInlineTranslation(env,1,['The service is available.'])).cached,true,'existing translations work after budget closes');assert.equal(calls,1);
 }finally{db.close();await rm(root,{recursive:true,force:true});}
});

test('budget rejection distinguishes remaining allowance from exhaustion and retains source',async()=>{
 const root=await mkdtemp(join(tmpdir(),'translation-budget-response-')),db=new SQLiteD1(join(root,'mail.db'));
 try{
  await db.exec("CREATE TABLE emails(id INTEGER PRIMARY KEY,subject TEXT,text_body TEXT);INSERT INTO emails VALUES(1,'Hello','Original body');CREATE TABLE backup_state(k TEXT PRIMARY KEY,v TEXT);CREATE TABLE ai_usage(day TEXT PRIMARY KEY,calls INTEGER,in_tokens INTEGER,out_tokens INTEGER,tr_in_tokens INTEGER,tr_out_tokens INTEGER);");
  const day=new Date().toISOString().slice(0,10);await db.prepare('INSERT INTO backup_state VALUES(?,?)').bind('tag_model_extra:'+day,'7999').run();const env={MAILDB:db,AI:mockAI,AI_DAILY_NEURONS:'8000',PUBLIC_HOST:'mail.example.test'};
  const post=()=>fetchWithIdentity(new Request('https://mail.example.test/api/email/1/translate',{method:'POST',headers:{origin:'https://mail.example.test','content-type':'application/json'},body:JSON.stringify({format:'inline-v1',segments:['Hello world']})}),env,{authenticated:true});
  let r=await post();assert.equal(r.status,429);let body=await r.json();assert.equal(body.budget.remaining,1);assert.match(body.error,/余量不足/);assert.equal(body.budget.reset_at,new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString());
  await db.prepare('UPDATE backup_state SET v=?').bind('8000').run();r=await post();body=await r.json();assert.equal(body.budget.remaining,0);assert.match(body.error,/已用完/);assert.equal((await db.prepare('SELECT text_body FROM emails WHERE id=1').first()).text_body,'Original body');
 }finally{db.close();await rm(root,{recursive:true,force:true});}
});

async function quotaFixture(run){
 const root=await mkdtemp(join(tmpdir(),'translation-account-quota-')),db=new SQLiteD1(join(root,'mail.db'));
 try{
  await db.exec('CREATE TABLE backup_state(k TEXT PRIMARY KEY,v TEXT);CREATE TABLE ai_usage(day TEXT PRIMARY KEY,calls INTEGER,in_tokens INTEGER,out_tokens INTEGER,tr_in_tokens INTEGER,tr_out_tokens INTEGER);');
  await run(db,new Date().toISOString().slice(0,10));
 }finally{db.close();await rm(root,{recursive:true,force:true});}
}

test('live Workers AI quota opens the old local freeze and honors the account-wide limit',()=>quotaFixture(async(db,day)=>{
 await db.prepare('INSERT INTO backup_state VALUES(?,?)').bind('tag_model_extra:'+day,'6900').run();
 const inputs=[];
 let used=5302,verified=true;
 const env={MAILDB:db,AI:mockAI,TRANSLATION_QUOTA:async options=>{
  inputs.push(options);return {day,used,limit:10000,booked:6800,verified};
 }};
 const incoming=['The existing queue can now continue. '.repeat(10)];
 await assert.rejects(cachedInlineTranslation({...env,TRANSLATION_QUOTA:undefined},1,incoming,{automatic:true}),/translation_budget/);
 const first=await cachedInlineTranslation(env,1,incoming,{automatic:true});
 assert.equal(first.translated.length,1);
 assert.ok(inputs[0].booked>=6900);
 used=8990;
 await assert.rejects(cachedInlineTranslation(env,2,['This part requires more than the real remaining balance.'],{automatic:true}),error=>
  error.message==='translation_budget'&&error.budget.limit===9000&&!!error.budget.retry_at);
 used=5302;verified=false;
 await db.prepare('UPDATE backup_state SET v=? WHERE k=?').bind('7000','tag_model_extra:'+day).run();
 await assert.rejects(cachedInlineTranslation(env,3,['A degraded snapshot cannot raise the limit.'],{automatic:true}),error=>
  error.message==='translation_budget'&&error.budget.limit===7000);
}));

test('a lost response is settled once from its persisted receipt, and confirmed rejection releases the hold',()=>quotaFixture(async(db,day)=>{
 let id,receipt={state:'pending'},reads=0;
 const env={MAILDB:db,AI:mockAI,TRANSLATION_RECEIPTS:{
  run:async(_model,_input,value)=>{id=value;throw new DOMException('timed out','TimeoutError');},
  read:async value=>{assert.equal(value,id);reads++;return receipt;}
 }};
 const pending=()=>db.prepare('SELECT k,v FROM backup_state WHERE k GLOB ?').bind('translation_hold:'+day+':*').first();
 const reserved=async()=>Number(await db.prepare('SELECT v FROM backup_state WHERE k=?').bind('translation_reserved:'+day).first('v'));
 const due=async()=>{const hold=await pending();await db.prepare("UPDATE backup_state SET v=json_set(v,'$.checkAfter',0) WHERE k=?").bind(hold.k).run();};
 await assert.rejects(cachedInlineTranslation(env,1,['The response was lost after dispatch.']),{name:'TimeoutError'});
 assert.ok(await reserved()>0);assert.ok((await pending()).k.endsWith(id));
 await due();await reconcileTranslationReceipts(env);assert.ok(await reserved()>0);
 receipt={state:'completed',usage:{input:31,output:42}};
 await due();await reconcileTranslationReceipts(env);await reconcileTranslationReceipts(env);
 assert.equal(await pending(),null);assert.equal(await reserved(),0);assert.equal(reads,2);
 assert.deepEqual({...await db.prepare('SELECT calls,in_tokens,out_tokens FROM ai_usage WHERE day=?').bind(day).first()},
  {calls:1,in_tokens:31,out_tokens:42});

 env.TRANSLATION_RECEIPTS.run=async()=>({state:'rejected'});
 await assert.rejects(cachedInlineTranslation(env,2,['This request was rejected before inference.']),/translation_unavailable/);
 assert.equal(await pending(),null);assert.equal(await reserved(),0);
 assert.equal(await db.prepare('SELECT calls FROM ai_usage WHERE day=?').bind(day).first('calls'),1);
}));

test('the same failed batch cannot reserve twice before its receipt deadline',()=>quotaFixture(async(db,day)=>{
 const requests=[];
 const env={MAILDB:db,AI:mockAI,TRANSLATION_RECEIPTS:{
  run:async(_model,_input,id)=>{requests.push(id);return {state:'unknown'};},
  read:async()=>({state:'unknown'}),
 }};
 const source=['The delivery status needs a translation.'];
 let deadline;
 await assert.rejects(cachedInlineTranslation(env,1,source,{automatic:true}),error=>{
  deadline=error.retryAt;
  return error.message==='translation_unavailable'&&Date.parse(deadline)>Date.now();
 });
 await assert.rejects(cachedInlineTranslation(env,1,source),error=>
  error.message==='translation_result_pending'&&error.retryAt===deadline);
 assert.equal(requests.length,1);
 await assert.rejects(cachedInlineTranslation(env,2,source),/translation_unavailable/);
 assert.equal(requests.length,2);
 assert.equal(await db.prepare('SELECT count(*) AS n FROM backup_state WHERE k GLOB ?')
  .bind('translation_hold:'+day+':*').first('n'),2);
}));

test('expired estimates stop taking quota after a fresh observation and a late receipt settles once',()=>quotaFixture(async(db,day)=>{
 let reply,missingId,receipt={state:'unknown'},observation=null;
 const env={MAILDB:db,AI:mockAI,TRANSLATION_QUOTA:async()=>observation,TRANSLATION_RECEIPTS:{
  run:async(model,input,id)=>{
   if(!reply){missingId=id;return {state:'unknown'};}
   if(reply==='unknown')return {state:'unknown'};
   return {state:'completed',result:await mockAI.run(model,input)};
  },
  read:async id=>id===missingId?receipt:{state:'unknown'},
 }};
 const source=['This dispatch is still awaiting a receipt.'];
 const key='translation_reserved:'+day;
 const reserved=async()=>Number(await db.prepare('SELECT v FROM backup_state WHERE k=?').bind(key).first('v'));
 const holdKey='translation_hold:'+day+':';
 await assert.rejects(cachedInlineTranslation(env,1,source),/translation_unavailable/);
 const estimate=await reserved(),expiredAt=Date.now()-1000;
 await db.prepare("UPDATE backup_state SET v=json_set(v,'$.expiresAt',?,'$.checkAfter',0) WHERE k=?")
  .bind(expiredAt,holdKey+missingId).run();
 await reconcileTranslationReceipts(env);
 assert.equal(await reserved(),0);
 assert.ok(await db.prepare('SELECT k FROM backup_state WHERE k=?').bind(holdKey+missingId).first());

 env.AI_DAILY_NEURONS=String(estimate+1);
 reply='complete';
 await assert.rejects(cachedInlineTranslation(env,1,source),/translation_budget/);
 observation={day,limit:estimate+1,used:0,booked:0,verified:true,at:new Date(expiredAt-1).toISOString()};
 await assert.rejects(cachedInlineTranslation(env,1,source),/translation_budget/);
 observation={...observation,at:new Date().toISOString()};
 assert.equal((await cachedInlineTranslation(env,1,source)).translated.length,1);
 assert.equal((await cachedInlineTranslation(env,1,source)).cached,true);

 observation={...observation,limit:10000};
 reply='unknown';
 await assert.rejects(cachedInlineTranslation(env,2,source),/translation_unavailable/);
 const activeEstimate=await reserved();
 assert.ok(activeEstimate>0);
 receipt={state:'completed',usage:{input:31,output:42}};
 await db.prepare("UPDATE backup_state SET v=json_set(v,'$.checkAfter',0) WHERE k=?").bind(holdKey+missingId).run();
 await reconcileTranslationReceipts(env);
 await reconcileTranslationReceipts(env);
 assert.equal(await reserved(),activeEstimate);
 assert.equal(await db.prepare('SELECT k FROM backup_state WHERE k=?').bind(holdKey+missingId).first(),null);
 assert.equal(await db.prepare('SELECT calls FROM ai_usage WHERE day=?').bind(day).first('calls'),2);
}));

test('reservation expiration is independent of the receipt polling limit and migrates legacy holds once',()=>quotaFixture(async(db,day)=>{
 const key='translation_reserved:'+day,prefix='translation_hold:'+day+':';
 await db.prepare('INSERT INTO backup_state VALUES(?,?)').bind(key,'350').run();
 const upsert=db.prepare('INSERT INTO backup_state VALUES(?,?)');
 const now=Date.now();
 for(let i=0;i<7;i++){
  const id=prefix+i;
  await upsert.bind(id,JSON.stringify({day,key:id,reserve:50,checkAfter:now+60000,...(i<6?{expiresAt:now-1}:{})})).run();
 }
 const env={MAILDB:db,TRANSLATION_RECEIPTS:{read:async()=>assert.fail('premature receipt polling')}};
 await reconcileTranslationReceipts(env);
 const keys=()=>db.prepare('SELECT v FROM backup_state WHERE k GLOB ? ORDER BY k').bind(prefix+'*').all();
 const first=(await keys()).results.map(row=>JSON.parse(row.v));
 assert.equal(first.filter(row=>row.releasedAt).length,6);
 assert.ok(first[6].expiresAt>now);
 await reconcileTranslationReceipts(env);
 assert.deepEqual((await keys()).results.map(row=>JSON.parse(row.v)),first);
 assert.equal(Number(await db.prepare('SELECT v FROM backup_state WHERE k=?').bind(key).first('v')),50);
}));

test('late paid receipt blocks resending the same batch but allows smaller batches',()=>quotaFixture(async(db,day)=>{
 const source=['The package was delivered this morning.','Please check the delivery instructions.'];
 const calls=[];
 let lostId,recovered=false;
 const env={MAILDB:db,AI:mockAI,TRANSLATION_RECEIPTS:{
  run:async(model,input,id)=>{
   const items=JSON.parse(input.messages.at(-1).content).items;
   calls.push(items.length);
   if(!recovered){lostId=id;return {state:'unknown'};}
   return {state:'completed',result:await mockAI.run(model,input)};
  },
  read:async id=>{assert.equal(id,lostId);return {state:'completed',usage:{input:1106,output:1188}};},
 }};
 await assert.rejects(cachedInlineTranslation(env,1,source),/translation_unavailable/);
 await db.prepare("UPDATE backup_state SET v=json_set(v,'$.checkAfter',0) WHERE k=?").bind('translation_hold:'+day+':'+lostId).run();
 await reconcileTranslationReceipts(env);
 const paid=(await db.prepare("SELECT v FROM backup_state WHERE k GLOB 'translation_batch:1:*'").all()).results;
 assert.equal(paid.length,1);
 assert.equal(JSON.parse(paid[0].v).reason,'result_lost');
 recovered=true;
 const result=await cachedInlineTranslation(env,1,[...source].reverse());
 assert.equal(result.translated.length,2);
 assert.deepEqual(calls,[2,1,1]);
 assert.equal(await db.prepare('SELECT calls FROM ai_usage WHERE day=?').bind(day).first('calls'),3);
}));

test('legacy translation does not buy empty results again when force is set',()=>quotaFixture(async(db,day)=>{
 await db.exec("CREATE TABLE emails(id INTEGER PRIMARY KEY,subject TEXT,text_body TEXT);INSERT INTO emails VALUES(1,'Hello','The office opens early tomorrow.');");
 let purchases=0;
 const env={MAILDB:db,PUBLIC_HOST:'mail.example.test',AI:{run:async()=>{
  purchases++;
  return {response:'',usage:{prompt_tokens:1106,completion_tokens:0}};
 }}};
 for(let i=0;i<2;i++){
  const request=new Request('https://mail.example.test/api/email/1/translate?force=1',{method:'POST',body:'{}',headers:{'content-type':'application/json'}});
  assert.equal((await fetchWithIdentity(request,env,{authenticated:true})).status,422);
 }
 assert.equal(purchases,1);
 assert.deepEqual({...await db.prepare('SELECT calls,in_tokens,out_tokens FROM ai_usage WHERE day=?').bind(day).first()},
  {calls:1,in_tokens:1106,out_tokens:0});
}));

test('non-Latin prose is sent to the translator, and a copied Korean result is repaired',async()=>{
 const source=['배송이 완료되었습니다.','معلومات الحساب الجديدة','お届け予定のお知らせ','Оплата успешно получена.','原本就是中文。'];
 const answers=['已完成配送。','新的账户信息','预计配送通知','付款到账。'];
 let calls=0;const received=[];
 const result=await translateInline({AI:{run:async(_model,input)=>{
  const {items}=JSON.parse(input.messages.at(-1).content);
  received.push(...items.map(i=>i.text));
  if(++calls===1)return {response:{items:items.map(i=>({id:i.id,text:i.id===0?i.text:answers[i.id]}))}};
  return {response:{items:[{id:0,text:answers[0]}]}};
 }}},source);
 assert.deepEqual(received.slice(0,4),source.slice(0,4));
 assert.deepEqual(result.translated,[...answers,source.at(-1)]);
 assert.equal(calls,2);
});

test('validated pre-existing full-body translation is accessible via the reader without a model call',async()=>{
 const db=new SQLiteD1(':memory:');
 try{
  await db.exec("CREATE TABLE emails(id INTEGER PRIMARY KEY,subject TEXT,text_body TEXT);CREATE TABLE translations(email_id INTEGER PRIMARY KEY,lang TEXT,model TEXT,paragraphs TEXT,translated TEXT,truncated INTEGER);");
  const source=['Shipment has arrived.','The package was collected.'],target=['货物已到达。','包裹已被领取。'];
  await db.prepare('INSERT INTO emails VALUES(?,?,?)').bind(1,'Delivery',source.join('\n\n')).run();
  await db.prepare('INSERT INTO translations VALUES(?,?,?,?,?,?)').bind(1,'zh','fixture',JSON.stringify(source),JSON.stringify(target),0).run();
  const get=async()=>await(await fetchWithIdentity(new Request('https://mail.example.test/api/email/1/translation?complete=1'),{MAILDB:db}, {authenticated:true})).json();
  assert.deepEqual(await get(),{ok:true,cached:true,paragraphs:source,translated:target,model:'fixture'});
  const combined=[target.join('')];
  await db.prepare('UPDATE translations SET translated=?').bind(JSON.stringify(combined)).run();
  assert.deepEqual(await get(),{ok:true,cached:true,paragraphs:source,translated:combined,model:'fixture'});
  await db.prepare('UPDATE translations SET truncated=1').run();
  assert.deepEqual(await get(),{ok:true,cached:false});
 }finally{db.close();}
});

test('brand and contact name literals stay intact while actionable title-case phrases translate',async()=>{
 const original=['Google AI Ultra','TeamViewer Germany GmbH','Jane Example','订单来自 Google Play','此更新适用于 GPT Work 和 GPT API，GPT 接入使用 Sol，请通过 GPT Work 和 GPT API 检查 GPT 配置。','openai/gpt-6-example','Mozilla/5.0 (Macintosh) AppleWebKit/100 Chrome/100','登录活动来自 Apple iPhone','操作：rows_read','Mac mini 今晚更新','100 3rd Street','Example Company s. r. o.','Example, Inc. ・42 Main Street ・San Francisco, CA 99999','/ wiki','2606:4700::1234','ref:ABC123:ref','VS Code','Payment Confirmation'];
 const result=await translateInline({AI:{run:async(_model,input)=>{
  const {items}=JSON.parse(input.messages.at(-1).content);
  assert.deepEqual(items,[{id:17,text:original[17]}]);
  return {response:{items:[{id:17,text:'付款确认'}]}};
 }}},original);
 assert.deepEqual(result.translated,[...original.slice(0,17),'付款确认']);
 assert.equal(needsMailTranslation('推荐人物，在动态中查看 mia and loren 和更多帐户','关注 jane example 并查看照片。\nThe New York Times\nF I L M Y G Y A N'),false);
 assert.equal(needsMailTranslation('通知','Ϊ���ܹ�������ʾ�ʼ�����,���齫��������'),false);
 assert.equal(needsMailTranslation('[Task Update] AI 工具提醒','这是一条中文提醒，详细内容如下。'),true);
 assert.equal(needsMailTranslation('产品动态','无论何时离开，Windows Hello 都会使设备保持锁定。'),false);
 for(const value of ['[math]ax^2 + bx + c = 0[/math]','client = Client()','npm i -g @example/thing','9ABC-10200-18DE','SKU: xyz-123','Demo RT14:en_US(en-US):312','© 2026 Example LLC | 42 Market Street'])assert.equal(isTranslationLiteral(value),true,value);
 for(const value of ['Please pay invoice 31415.','Put the client in standby.','Payment: 123456','Desk reservation: Confirmed'])assert.equal(isTranslationLiteral(value),false,value);
 assert.equal(needsMailTranslation('通知','以下是外文正文，其中包括账单和金额。付款说明原文：Your invoice is ready.'),true);
});
