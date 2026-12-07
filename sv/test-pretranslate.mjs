import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SQLiteD1} from './storage.mjs';
import {pretranslate,htmlTranslationSegments} from './pretranslate.mjs';
import {cachedInlineTranslation,configureTranslationStandby,fetchWithIdentity} from '../src/index.js';
import {protectTranslationText} from '../src/translation-inline.js';

const body='Please review the update. Your project has new information and a status report for this week.';
async function fixture(fn){
 const root=await mkdtemp(join(tmpdir(),'mail-pretranslate-'));const path=join(root,'mail.db');let db=new SQLiteD1(path);
 await db.exec(`CREATE TABLE emails(id INTEGER PRIMARY KEY,subject TEXT,text_body TEXT,html_key TEXT,folder TEXT DEFAULT 'inbox',ai_tries INTEGER DEFAULT 0,created_at TEXT DEFAULT(datetime('now')),received_at TEXT);
 CREATE TABLE backup_state(k TEXT PRIMARY KEY,v TEXT);
 CREATE TABLE ai_usage(day TEXT PRIMARY KEY,calls INTEGER,in_tokens INTEGER,out_tokens INTEGER,tr_in_tokens INTEGER,tr_out_tokens INTEGER);`);
 let calls=0;let chain=Promise.resolve();
 const env={PUBLIC_HOST:'mail.example.invalid',MAILDB:db,MAIL_PRETRANSLATE_ENABLED:'1',AI_DAILY_NEURONS:'8000',AI:{run:async(model,input)=>{
  assert.equal(model,'@cf/meta/llama-3.3-70b-instruct-fp8-fast');calls++;
  return {response:{items:JSON.parse(input.messages.at(-1).content).items.map(x=>({id:x.id,text:'译 '+x.text}))},usage:{prompt_tokens:100,completion_tokens:80}};
 }},TRANSLATION_RUN:fn=>{const p=chain.then(fn);chain=p.catch(()=>{});return p;}};
 const reopen=()=>{db.close();db=new SQLiteD1(path);env.MAILDB=db;return db;};
 try{await fn({env,get db(){return db;},calls:()=>calls,reopen});}finally{db.close();await rm(root,{recursive:true,force:true});}
}

test('static extraction keeps browser text/entity boundaries and excludes hidden or executable mail',()=>{
 const html='<html><head><style>p{color:red}</style></head><body><p>'+body+'</p><table><tr><td>Tom &amp; Sony</td><td><b>Notice</b> 12</td></tr></table><p hidden>Hidden</p><span style="display: none">Preheader</span><noscript><p>Fallback text.</p></noscript><script>fetch("https://example.invalid")</script><svg><text>SVG</text></svg></body></html>';
 assert.deepEqual(htmlTranslationSegments(html),[body,'Tom & Sony','Notice','12','Fallback text.']);
 const p=protectTranslationText('Renewal: October 12, 2026 at 1:08 AM (PDT).');
 assert.equal(p.source,'Renewal: __KEEP_0_0__.');assert.equal(p.restore(p.source),'Renewal: October 12, 2026 at 1:08 AM (PDT).');
});

test('new foreign arrivals precompute the exact foreground node cache; older messages stay untouched and classification attempts do not block',()=>fixture(async f=>{
 await f.db.prepare("INSERT INTO emails(id,subject,text_body,created_at,received_at) VALUES(1,'Old mail',?,'2000-01-01','2000-01-01')").bind(body).run();
 const html='<p>'+body+'</p><p>Best,</p><p>Sony</p>';
 const rows=[[2,'Project update',body,'html/new',0],[3,'中文邮件','请查看本周项目进展和状态报告。请查看本周项目进展和状态报告。',null,0],[4,'Historical import',body,null,3],[5,'Late sender date',body,null,0]];
 for(const row of rows)await f.db.prepare('INSERT INTO emails(id,subject,text_body,html_key,ai_tries,received_at) VALUES(?,?,?,?,?,?)').bind(...row,'2001-01-01').run();
 f.env.ATTACH={get:async()=>({size:html.length,text:async()=>html})};
 const before=(await f.db.prepare('SELECT * FROM emails ORDER BY id').all()).results;
 const stats=await pretranslate(f.env,(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true}),{limit:5});
 assert.equal(stats.queued,3);assert.equal(stats.translated,3);assert.equal(f.calls(),3);
 const post=segments=>fetchWithIdentity(new Request('https://mail.example.invalid/api/email/2/translate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({format:'inline-v1',segments})}),f.env,{authenticated:true});
 const response=await post([body,'Sony']);assert.equal(response.status,200);const data=await response.json();assert.equal(data.cached,true);assert.equal(data.translated.length,3);assert.equal(f.calls(),3);
 assert.deepEqual((await f.db.prepare('SELECT * FROM emails ORDER BY id').all()).results,before);
 f.reopen();const again=await pretranslate(f.env,(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true}));assert.equal(again.queued,0);assert.equal(again.translated,0);assert.equal(f.calls(),3);
}));

test('quota exhaustion leaves a durable next-day job and calls no model',()=>fixture(async f=>{
 await f.db.prepare('INSERT INTO emails(id,subject,text_body) VALUES(1,?,?)').bind('Project update',body).run();
 f.env.AI_DAILY_NEURONS='1';
 const r=await pretranslate(f.env,(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true}));
 assert.equal(r.stopped,'translation_budget');assert.equal(f.calls(),0);
 const job=await f.db.prepare('SELECT state,error,next_try FROM mail_pretranslate_jobs WHERE email_id=1').first();
 assert.equal(job.state,'pending');assert.equal(job.error,'translation_budget');assert.ok(job.next_try>new Date().toISOString().slice(0,10));
 f.reopen();await pretranslate(f.env,(id,s)=>cachedInlineTranslation(f.env,id,s,{automatic:true}));assert.equal(f.calls(),0);
}));

test('a failed later chunk resumes completed chunks without paying for them again',()=>fixture(async f=>{
 const segments=Array.from({length:5},(_,i)=>'Paragraph '+i+' '+body.repeat(10));const html=segments.map(x=>'<p>'+x+'</p>').join('');
 await f.db.prepare('INSERT INTO emails(id,subject,text_body,html_key) VALUES(1,?,?,?)').bind('Project update',body,'html/long').run();
 f.env.ATTACH={get:async()=>({size:html.length,text:async()=>html})};let requests=0;
 const translate=async(id,s)=>{if(++requests===2)throw Error('translation_unavailable');return cachedInlineTranslation(f.env,id,s,{automatic:true});};
 await pretranslate(f.env,translate,{limit:1});const firstCalls=f.calls();assert.equal(firstCalls,1);
 const persisted=await f.db.prepare('SELECT count(*) AS n FROM translation_segment_cache').first('n');assert.ok(persisted>1);
 f.reopen();await f.db.prepare("UPDATE mail_pretranslate_jobs SET next_try='' WHERE email_id=1").run();
 const completed=await pretranslate(f.env,(id,s)=>cachedInlineTranslation(f.env,id,s,{automatic:true}),{limit:1});
 assert.equal(completed.translated,1);assert.equal(f.calls(),3);
}));

test('an output-capped batch is split and cached during the same inbox pass',()=>fixture(async f=>{
 const paragraphs=[body,body+' Please review the next steps.',body+' The project will be launched next week.',body+' You can review the report tomorrow.'];
 const html=paragraphs.map(text=>'<p>'+text+'</p>').join('');
 await f.db.prepare('INSERT INTO emails(id,subject,text_body,html_key) VALUES(1,?,?,?)').bind('Project update',body,'html/long').run();
 f.env.ATTACH={get:async()=>({text:async()=>html})};
 const batches=[];
 f.env.TRANSLATION_RECEIPTS={
  run:async(model,input)=>{
   const items=JSON.parse(input.messages.at(-1).content).items;
   batches.push(items.map(item=>item.id));
   const result=items.length===5
    ? {response:'{"items":[{"id":0,"text":"项目进展',usage:{prompt_tokens:75,completion_tokens:input.max_tokens}}
    : await f.env.AI.run(model,input);
   return {state:'completed',result};
  },
  read:async()=>assert.fail('truncation has a settled receipt'),
 };
 const result=await pretranslate(f.env,(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true}));
 assert.equal(result.translated,1);
 assert.deepEqual(batches,[[0,1,2,3,4],[0,1,2],[3,4]]);
 const job=await f.db.prepare('SELECT state,attempts,error FROM mail_pretranslate_jobs WHERE email_id=1').first();
 assert.deepEqual({...job},{state:'done',attempts:0,error:null});
 const usage=await f.db.prepare('SELECT calls,out_tokens FROM ai_usage').first();
 assert.equal(usage.calls,3);
 assert.ok(usage.out_tokens>160);
 const reserved=await f.db.prepare("SELECT SUM(CAST(v AS REAL)) AS n FROM backup_state WHERE k GLOB 'translation_reserved:*'").first('n');
 assert.equal(reserved,0);
 const reader=await fetchWithIdentity(new Request('https://mail.example.invalid/api/email/1/translate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({format:'inline-v1',segments:paragraphs})}),f.env,{authenticated:true});
 assert.equal(reader.status,200);
 const read=await reader.json();
 assert.equal(read.cached,true);
 assert.deepEqual(read.translated,['译 Project update',...paragraphs.map(text=>'译 '+text)]);
 assert.equal(batches.length,3);
}));

test('concurrent foreground/background requests share one successful purchase',()=>fixture(async f=>{
 const source=['Project update',body,'Sony'];
 const [a,b]=await Promise.all([cachedInlineTranslation(f.env,1,source,{automatic:true}),cachedInlineTranslation(f.env,1,source)]);
 assert.equal(f.calls(),1);assert.deepEqual([a.cached,b.cached].sort(),[false,true]);assert.deepEqual(a.translated,b.translated);
}));

test('truncated replies keep complete translations before buying only missing mail segments',()=>fixture(async f=>{
 const subject='Project update';
 const paragraphs=[body,'Please confirm the delivery date.','The contract will be ready tomorrow.','Please reply when convenient.'];
 await f.db.prepare('INSERT INTO emails(id,subject,text_body,html_key) VALUES(1,?,?,?)').bind(subject,body,'html/partial').run();
 f.env.ATTACH={get:async()=>({text:async()=>paragraphs.map(text=>`<p>${text}</p>`).join('')})};
 const existing=['项目进展','请查看更新。','请确认交货日期。'];
 const batches=[];
 f.env.TRANSLATION_RECEIPTS={
  run:async(_model,input)=>{
   const items=JSON.parse(input.messages.at(-1).content).items;
   batches.push(items.map(item=>item.id));
   if(batches.length===1){
    const complete=existing.map((text,id)=>JSON.stringify({id,text})).join(',');
    const reply={response:'{"items":['+complete+',{"id":3,"text":"合同',usage:{prompt_tokens:100,completion_tokens:input.max_tokens}};
    return {state:'completed',result:reply};
   }
   assert.deepEqual(batches.at(-1),[3,4]);
   assert.equal(await f.db.prepare('SELECT COUNT(*) AS n FROM translation_segment_cache WHERE email_id=1').first('n'),3);
   return {state:'completed',result:{response:{items:[{id:3,text:'合同明天就会准备好。'},{id:4,text:'方便时请回复。'}]},usage:{prompt_tokens:55,completion_tokens:35}}};
  },
  read:async()=>assert.fail('each response already provided a receipt'),
 };
 const stats=await pretranslate(f.env,(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true}));
 assert.equal(stats.translated,1);
 assert.deepEqual(batches,[[0,1,2,3,4],[3,4]]);
 assert.equal(await f.db.prepare('SELECT calls FROM ai_usage').first('calls'),2);
 assert.equal(await f.db.prepare("SELECT json_extract(v,'$.reason') AS reason FROM backup_state WHERE k GLOB 'translation_batch:1:*'").first('reason'),'truncated');
 f.reopen();
 const reader=await fetchWithIdentity(new Request('https://mail.example.invalid/api/email/1/translate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({format:'inline-v1',segments:paragraphs})}),f.env,{authenticated:true});
 assert.equal(reader.status,200);
 const value=await reader.json();
 assert.equal(value.cached,true);
 assert.deepEqual(value.translated,[...existing,'合同明天就会准备好。','方便时请回复。']);
 assert.equal(batches.length,2);
}));

test('unknown provider usage remains reserved across restarts and stops further purchases',()=>fixture(async f=>{
 let purchases=0;f.env.AI.run=async()=>{purchases++;throw Error('upstream_timeout');};
 await assert.rejects(cachedInlineTranslation(f.env,1,['Project update',body]),/timeout/);
 const key='translation_reserved:'+new Date().toISOString().slice(0,10);
 const reserved=Number(await f.db.prepare('SELECT v FROM backup_state WHERE k=?').bind(key).first('v'));assert.ok(reserved>0);assert.equal(purchases,1);
 f.reopen();f.env.AI_DAILY_NEURONS=String(reserved+1);
 await assert.rejects(cachedInlineTranslation(f.env,2,['Other update',body]),/translation_budget/);assert.equal(purchases,1);
 assert.equal(Number(await f.db.prepare('SELECT v FROM backup_state WHERE k=?').bind(key).first('v')),reserved);
}));

test('a ready mail cache returns while a different background translation is still running',()=>fixture(async f=>{
 const ready=['Project update',body];await cachedInlineTranslation(f.env,1,ready);
 const original=f.env.AI.run;let release,started;
 const running=new Promise(resolve=>{started=resolve;});
 f.env.AI.run=async(...args)=>{started();await new Promise(resolve=>{release=resolve;});return original(...args);};
 const background=cachedInlineTranslation(f.env,2,['Another project',body+' Additional information.'],{automatic:true});
 await running;
 try{
  const result=await Promise.race([cachedInlineTranslation(f.env,1,ready),new Promise((_,reject)=>setTimeout(()=>reject(Error('ready_cache_blocked')),100))]);
  assert.equal(result.cached,true);
 }finally{release();await background;}
}));

test('account-aware queue wakes old budget deferrals and retries a low balance within minutes',()=>fixture(async f=>{
 await f.db.prepare('INSERT INTO emails(id,subject,text_body) VALUES(1,?,?)').bind('Project update',body).run();
 f.env.AI_DAILY_NEURONS='1';
 const translate=(id,s)=>cachedInlineTranslation(f.env,id,s,{automatic:true});
 await pretranslate(f.env,translate);
 f.env.TRANSLATION_QUOTA=async()=>null;
 const retryAt=new Date(Date.now()+240000).toISOString();
 const after=await pretranslate(f.env,async()=>{throw Object.assign(Error('translation_budget'),{budget:{retry_at:retryAt}});});
 assert.equal(after.stopped,'translation_budget');
 const job=await f.db.prepare('SELECT next_try FROM mail_pretranslate_jobs WHERE email_id=1').first();
 assert.equal(job.next_try,retryAt.slice(0,19).replace('T',' '));
 await pretranslate(f.env,()=>assert.fail('fresh pause was replayed prematurely'));
 assert.equal(f.calls(),0);
}));

test('multilingual, subject-only, and overlong HTML arrive in the same durable queue',()=>fixture(async f=>{
 const japanese='ご注文の発送準備が整いました。';
 const korean='주문이 접수되었습니다.';
 const large=Array.from({length:550},(_,i)=>i+'番目の案内の内容をご確認ください。').join('\n');
 const rows=[
  [1,'請確認','中文前言。'+japanese.repeat(8),null],
  [2,korean,'',null],
  [3,'通知','', 'html/large'],
  [4,'中文通知','系统运转正常。暂不需要处理。',null]
 ];
 for(const row of rows)await f.db.prepare('INSERT INTO emails(id,subject,text_body,html_key) VALUES(?,?,?,?)').bind(...row).run();
 f.env.ATTACH={get:async()=>({size:large.length,text:async()=>'<p>'+large+'</p>'})};
 const stats=await pretranslate(f.env,(id,s)=>cachedInlineTranslation(f.env,id,s,{automatic:true}),{limit:6});
 assert.equal(stats.translated,3);
 assert.equal(stats.stopped,'');
 const [titleOnly,long]=await Promise.all([
  f.db.prepare('SELECT translated AS value FROM translation_segment_cache WHERE email_id=2').first('value'),
  f.db.prepare('SELECT count(*) AS n FROM translation_segment_cache WHERE email_id=3').first('n')
 ]);
 assert.match(titleOnly,/^译 /u);
 assert(long>2);
 assert.equal(await f.db.prepare('SELECT count(*) AS n FROM mail_pretranslate_jobs WHERE state!=\'done\'').first('n'),0);
}));

test('a transient failed mail leaves a retry and the next due mail can finish',()=>fixture(async f=>{
 for(const id of [1,2])await f.db.prepare('INSERT INTO emails(id,subject,text_body) VALUES(?,?,?)').bind(id,'Status update',body).run();
 const deadline=new Date(Date.now()+15*60000).toISOString();
 const translate=(id,s)=>id===2?Promise.reject(Object.assign(Error('translation_unavailable'),{retryAt:deadline})):cachedInlineTranslation(f.env,id,s,{automatic:true});
 const stats=await pretranslate(f.env,translate);
 assert.equal(stats.translated,1);
 const rows=(await f.db.prepare('SELECT state,error FROM mail_pretranslate_jobs ORDER BY email_id').all()).results;
 assert.deepEqual(rows.map(row=>({...row})),[{state:'done',error:null},{state:'pending',error:'translation_unavailable'}]);
 assert.equal(await f.db.prepare('SELECT next_try FROM mail_pretranslate_jobs WHERE email_id=2').first('next_try'),deadline.slice(0,19).replace('T',' '));
}));

test('provider quota refusal creates one shared retry without keeping a reservation',()=>fixture(async f=>{
 for(const id of [1,2])await f.db.prepare('INSERT INTO emails(id,subject,text_body) VALUES(?,?,?)').bind(id,'Status update',body).run();
 let runs=0,blocked=true;
 f.env.TRANSLATION_RECEIPTS={
  run:async(model,input)=>{
   runs++;
   if(blocked)return {state:'rejected',reason:'provider_quota',code:4006,at:Date.now()};
   return {state:'completed',result:await f.env.AI.run(model,input)};
  },
  read:async()=>assert.fail('an immediate rejection leaves no pending receipt'),
 };
 const translate=(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true});
 const first=await pretranslate(f.env,translate);
 assert.equal(first.stopped,'translation_provider_quota');assert.equal(runs,1);
 const day=new Date().toISOString().slice(0,10);
 const reserved=()=>f.db.prepare('SELECT v FROM backup_state WHERE k=?').bind('translation_reserved:'+day).first('v');
 assert.equal(Number(await reserved()),0);
 assert.equal(await f.db.prepare("SELECT count(*) AS n FROM backup_state WHERE k GLOB 'translation_hold:*'").first('n'),0);
 f.reopen();
 const second=await pretranslate(f.env,translate);
 assert.equal(second.stopped,'translation_provider_quota');assert.equal(runs,1);
 const jobs=(await f.db.prepare('SELECT state,error,next_try FROM mail_pretranslate_jobs ORDER BY email_id').all()).results;
 assert.equal(jobs[0].next_try,jobs[1].next_try);
 assert.ok(jobs.every(row=>row.state==='pending'&&row.error==='translation_provider_quota'));

 blocked=false;
 await f.db.prepare("UPDATE backup_state SET v='0' WHERE k='translation_provider_quota_until'").run();
 await f.db.prepare("UPDATE mail_pretranslate_jobs SET next_try=''").run();
 const resumed=await pretranslate(f.env,translate);
 assert.equal(resumed.translated,2);assert.equal(runs,3);assert.equal(Number(await reserved()),0);
}));

test('a quota refusal shifts the queue to the separately metered standby and the primary resumes after its pause',()=>fixture(async f=>{
 const day=new Date().toISOString().slice(0,10);
 const stamps=[];
 const receipt=async(model,input)=>({state:'completed',result:await f.env.AI.run(model,input)});
 let refused=false,standbyUsed=0,initialStandbyRead=true;
 f.env.TRANSLATION_RECEIPTS={run:async(model,input)=>{
  stamps.push('primary');
  return refused?{state:'rejected',reason:'provider_quota',code:4006,at:Date.now()}:receipt(model,input);
 },read:async()=>assert.fail('no outstanding primary receipt')};
 await configureTranslationStandby(f.env,{account:'secondary',quota:async({day,booked,refresh})=>{
  if(initialStandbyRead&&!refresh)return null;
  initialStandbyRead=false;
  return {day,booked,used:standbyUsed,limit:10000,verified:true,at:new Date().toISOString()};
 },receipts:{run:async(model,input)=>{stamps.push('standby');return receipt(model,input);},read:async()=>assert.fail('no outstanding standby receipt')}});
 const add=id=>f.db.prepare('INSERT INTO emails(id,subject,text_body) VALUES(?,?,?)').bind(id,'Project update',body).run();
 const translate=(id,s)=>cachedInlineTranslation(f.env,id,s,{automatic:true});
 await add(1);
 assert.equal((await pretranslate(f.env,translate)).translated,1);
 refused=true;
 await add(2);
 await add(3);
 assert.equal((await pretranslate(f.env,translate)).translated,2);
 assert.deepEqual(stamps,['primary','primary','standby','standby']);
 assert.equal(await f.db.prepare('SELECT calls FROM ai_usage WHERE day=?').bind(day).first('calls'),1);
 assert.equal(await f.db.prepare('SELECT calls FROM translation_account_usage WHERE day=?').bind('secondary:'+day).first('calls'),2);
 const reserved=(key)=>f.db.prepare('SELECT v FROM backup_state WHERE k=?').bind('translation_reserved:'+key).first('v');
 assert.equal(Number(await reserved(day)),0);
 assert.equal(Number(await reserved('secondary:'+day)),0);
 assert.equal((await cachedInlineTranslation(f.env,2,['Project update',body])).cached,true);
 standbyUsed=10000;
 await add(4);
 assert.equal((await pretranslate(f.env,translate)).stopped,'translation_budget');
 assert.equal(stamps.length,4);
 await f.db.prepare("UPDATE backup_state SET v='0' WHERE k='translation_provider_quota_until'").run();
 await f.db.prepare("UPDATE mail_pretranslate_jobs SET next_try='' WHERE email_id=4").run();
 refused=false;
 assert.equal((await pretranslate(f.env,translate)).translated,1);
 assert.deepEqual(stamps,['primary','primary','standby','standby','primary']);
}));

test('unknown receipts stay with the originating account while a translation is in flight',()=>fixture(async f=>{
 let mode='unknown',standbyRuns=0,primaryRuns=0;
 const read=async()=>({state:'unknown'});
 f.env.TRANSLATION_RECEIPTS={run:async()=>{
  primaryRuns++;
  return mode==='unknown'?{state:'unknown'}:{state:'rejected',reason:'provider_quota',code:4006};
 },read};
 await configureTranslationStandby(f.env,{account:'secondary',quota:async({day,booked})=>({day,booked,used:0,limit:10000,verified:true,at:new Date().toISOString()}),
  receipts:{run:async()=>{standbyRuns++;return {state:'unknown'};},read}});
 const source=['Project update',body];
 await assert.rejects(cachedInlineTranslation(f.env,1,source),/translation_unavailable/);
 assert.equal(standbyRuns,0);
 mode='quota';
 await assert.rejects(cachedInlineTranslation(f.env,2,source),/translation_unavailable/);
 assert.equal(standbyRuns,1);
 f.reopen();
 await f.db.prepare("UPDATE backup_state SET v='0' WHERE k='translation_provider_quota_until'").run();
 await assert.rejects(cachedInlineTranslation(f.env,2,source),/translation_result_pending/);
 assert.equal(primaryRuns,2);
 assert.equal(standbyRuns,1);
}));

test('both provider refusals settle once and resume at the first account retry',()=>fixture(async f=>{
 const now=Date.now();
 const calls=[];
 let blocked=true;
 const quota=async({day,booked})=>({day,booked,used:0,limit:10000,verified:true,at:new Date().toISOString()});
 const receipts=(account,refusedAt)=>({
  run:async(model,input)=>{
   calls.push(account);
   return blocked?{state:'rejected',reason:'provider_quota',code:4006,at:refusedAt}
    :{state:'completed',result:await f.env.AI.run(model,input)};
  },
  read:async()=>assert.fail('provider refusal has already settled'),
 });
 f.env.TRANSLATION_QUOTA=quota;
 f.env.TRANSLATION_RECEIPTS=receipts('primary',now-120000);
 await configureTranslationStandby(f.env,{account:'secondary',quota,receipts:receipts('standby',now)});
 await f.db.prepare('INSERT INTO emails(id,subject,text_body) VALUES(1,?,?)').bind('Project update',body).run();
 const translate=(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true});
 const first=await pretranslate(f.env,translate);
 assert.equal(first.stopped,'translation_provider_quota');
 assert.deepEqual(calls,['primary','standby']);
 const jobDue=await f.db.prepare('SELECT next_try FROM mail_pretranslate_jobs WHERE email_id=1').first('next_try');
 assert.equal(jobDue,new Date(now+180000).toISOString().slice(0,19).replace('T',' '));
 assert.equal(await f.db.prepare("SELECT SUM(CAST(v AS REAL)) AS n FROM backup_state WHERE k GLOB 'translation_reserved:*'").first('n'),0);
 assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM backup_state WHERE k GLOB 'translation_hold:*'").first('n'),0);
 f.reopen();
 await pretranslate(f.env,translate);
 assert.deepEqual(calls,['primary','standby']);
 blocked=false;
 await f.db.prepare("UPDATE backup_state SET v='0' WHERE k='translation_provider_quota_until'").run();
 await f.db.prepare("UPDATE mail_pretranslate_jobs SET next_try=datetime('now') WHERE email_id=1").run();
 assert.equal((await pretranslate(f.env,translate)).translated,1);
 assert.deepEqual(calls,['primary','standby','primary']);
}));

test('charged invalid batches stop repeating across the reader, account switch, and restart',()=>fixture(async f=>{
 const subject='Project update';
 const bad='This particular update has no valid translation.';
 const good='A different message has a valid translation.';
 const calls=[];
 const quota=async({day,booked})=>({day,booked,used:0,limit:10000,verified:true,at:new Date().toISOString()});
 const malformed={state:'completed',result:{response:'{"items":[',usage:{prompt_tokens:1186,completion_tokens:114}}};
 const read=async()=>assert.fail('received results have already settled');
 const contents=input=>JSON.parse(input.messages.at(-1).content).items.map(item=>item.text);
 f.env.TRANSLATION_QUOTA=quota;
 f.env.TRANSLATION_RECEIPTS={run:async(_model,input)=>{
  const texts=contents(input);
  calls.push({account:'primary',texts});
  if(texts.length===2)return malformed;
  return {state:'rejected',reason:'provider_quota',code:4006,at:Date.now()};
 },read};
 await configureTranslationStandby(f.env,{account:'secondary',quota,receipts:{run:async(model,input)=>{
  const texts=contents(input);
  calls.push({account:'standby',texts});
  if(texts.includes(bad))return malformed;
  return {state:'completed',result:await f.env.AI.run(model,input)};
 },read}});
 await f.db.exec('CREATE TABLE event_log(kind TEXT,detail TEXT);');
 const add=(id,value)=>f.db.prepare('INSERT INTO emails(id,subject,text_body) VALUES(?,?,?)').bind(id,subject,value).run();
 await add(2,bad);
 await add(1,good);
 const translate=(id,segments)=>cachedInlineTranslation(f.env,id,segments,{automatic:true});
 const first=await pretranslate(f.env,translate);
 assert.equal(first.translated,1);
 assert.equal(first.stopped,'translation_no_progress');
 const jobs=(await f.db.prepare('SELECT state,error FROM mail_pretranslate_jobs ORDER BY email_id').all()).results;
 assert.deepEqual(jobs.map(row=>({...row})),[{state:'done',error:null},{state:'blocked',error:'translation_no_progress'}]);
 assert.equal(calls.filter(x=>x.texts.includes(bad)&&x.texts.length===2).length,1);
 assert.equal(calls.filter(x=>x.texts[0]===bad&&x.texts.length===1).length,2,'one smaller batch and one changed repair');
 const events=(await f.db.prepare("SELECT detail FROM event_log WHERE kind='translation_unusable_output'").all()).results;
 assert.equal(events.length,3);
 assert.ok(events.every(row=>JSON.parse(row.detail).output===114));
 const held=(await f.db.prepare("SELECT SUM(CAST(v AS REAL)) AS n FROM backup_state WHERE k GLOB 'translation_reserved:*'").first()).n;
 assert.equal(held,0);

 f.reopen();
 await f.db.prepare("UPDATE backup_state SET v='0' WHERE k='translation_provider_quota_until'").run();
 const count=calls.length;
 for(let i=0;i<55;i++)await pretranslate(f.env,translate);
 const mailRequest=new Request('https://mail.example.invalid/api/email/2/translate',{method:'POST',
  headers:{'content-type':'application/json'},body:JSON.stringify({format:'inline-v1',segments:[bad]})});
 const response=await fetchWithIdentity(mailRequest,f.env,{authenticated:true});
 assert.equal(response.status,422);
 assert.match((await response.json()).error,/已停止重复翻译/);
 assert.equal(calls.length,count);
 assert.equal((await cachedInlineTranslation(f.env,2,[subject])).cached,true,'validated parts remain available');
 assert.equal(await f.db.prepare('SELECT text_body FROM emails WHERE id=2').first('text_body'),bad);
}));
