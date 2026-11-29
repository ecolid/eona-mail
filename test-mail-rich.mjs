import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import PostalMime from 'postal-mime';import {createRequire} from 'node:module';const nodemailer=createRequire(new URL('./sv/mail-sender.mjs',import.meta.url))('nodemailer');
import {fetchWithIdentity} from './src/index.js';import {SQLiteD1} from './sv/storage.mjs';import {normalizeMailDocument,renderMailDocument} from './src/mail-rich-document.js';import {createMailSender} from './sv/mail-sender.mjs';
import {compileMailMime} from './sv/mail-mime.mjs';
import {mailQuoteDraft} from './src/mail-list-actions.js';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
function fixture(){const db=new SQLiteD1(':memory:');db.db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));let sent,calls=0;const objects=new Map();const env={MAILDB:db,ATTACH:{get:async key=>objects.has(key)?{body:objects.get(key)}:null},MAIL_SENDER:{list:async()=>[{id:'own',address:'owner@example.test'}],send:async(owner,m)=>{calls++;sent=m;return {accepted:['to@example.test'],rejected:[]}}}};const call=(path,method='GET',input,owner='owner')=>fetchWithIdentity(new Request('https://inbox.example.test/api/mail-workspace'+path,{method,headers:{origin:'https://inbox.example.test','content-type':'application/json'},body:input===undefined?undefined:JSON.stringify(input)}),env,{authenticated:true,subject:owner});return {db,call,objects,get sent(){return sent},get calls(){return calls}}}
const basic={rev:0,to:'to@example.test',subject:'排版验收',body:'',from_id:'own'};
test('rich formatting, inline image and attachment survive save, readback and a single SMTP submission',async()=>{const s=fixture();try{
 await s.call('/drafts/one','PUT',basic);
 const image=(await(await s.call('/assets','POST',{draft_id:'one',name:'image.png',type:'image/png',data:png.toString('base64')})).json()).asset;
 const file=(await(await s.call('/assets','POST',{draft_id:'one',name:'附件.txt',type:'text/plain',data:Buffer.from('attachment content').toString('base64')})).json()).asset;
 const document={ops:[{insert:'标题',attributes:{bold:true,color:'#123abc'}},{insert:'\n',attributes:{header:2}},{insert:'链接',attributes:{link:'https://example.test'}},{insert:'\n',attributes:{list:'bullet'}},{insert:{image:'https://inbox.example.test'+image.url}},{insert:'\n'},{insert:{divider:true}},{insert:'代码\n',attributes:{'code-block':true}}]};
 const save=await s.call('/drafts/one','PUT',{...basic,rev:1,document,attachments:[file]});assert.equal(save.status,200);const d=(await save.json()).draft;assert.equal(d.document.ops.length,8);assert.equal(d.attachments[0].id,file.id);
 const loaded=await(await s.call('')).json();assert.deepEqual(loaded.drafts[0].document,d.document);assert.equal(loaded.drafts[0].attachments[0].name,'附件.txt');
 const response=await s.call('/send','POST',{draft_id:'one',rev:2,attempt_id:'rich-send'});assert.equal(response.status,200);const receipt=(await response.json()).message;assert.equal(receipt.state,'sent');assert.match(s.sent.html,/<h2/);assert.match(s.sent.html,/<strong>/);assert.match(s.sent.html,/<ul>/);assert.match(s.sent.html,/cid:/);assert.equal(s.sent.files.length,2);assert.equal(s.sent.files[0].cid,image.id+'@eona.mail');assert.equal(s.sent.files[1].content,Buffer.from('attachment content').toString('base64'));assert.match(receipt.view_html,/\/api\/mail-workspace\/assets\//);assert.doesNotMatch(JSON.stringify(receipt),/data_base64/);
 const download=await s.call(image.url.slice('/api/mail-workspace'.length));assert.deepEqual(Buffer.from(await download.arrayBuffer()),png);assert.equal((await s.call(image.url.slice('/api/mail-workspace'.length),'GET',undefined,'other')).status,404);
 assert.equal(s.calls,1);
 }finally{s.db.close()}});
test('mail renderer escapes hostile HTML and discards unsupported attributes and protocols',()=>{const doc=normalizeMailDocument({ops:[{insert:'<img onerror=alert(1)>',attributes:{link:'javascript:alert(1)',color:'red;position:fixed',onclick:'evil',bold:true}},{insert:'\n'}]});const {html}=renderMailDocument(doc);assert.match(html,/&lt;img/);assert.doesNotMatch(html,/href=|position:fixed|onclick=/);assert.throws(()=>normalizeMailDocument({ops:[{insert:{image:'data:image/svg+xml;base64,aaa'}}]}));assert.throws(()=>normalizeMailDocument({ops:[{insert:{video:'https://example.test'}}]}))});
test('asset ownership, size, spoofed image and detached attachment cleanup are enforced',async()=>{const s=fixture();try{await s.call('/drafts/one','PUT',basic);assert.equal((await s.call('/assets','POST',{draft_id:'one',name:'fake.png',type:'image/png',data:Buffer.from('<svg/>').toString('base64')})).status,400);const image=(await(await s.call('/assets','POST',{draft_id:'one',name:'image.png',type:'image/png',data:png.toString('base64')})).json()).asset;assert.equal((await s.call('/drafts/stolen','PUT',{...basic,attachments:[image]},'other')).status,400);await s.call('/drafts/one','PUT',{...basic,rev:1,attachments:[image]});assert.equal((await s.call('/assets/'+image.id,'DELETE',{draft_id:'one',rev:2})).status,409);await s.call('/drafts/one','PUT',{...basic,rev:2,attachments:[]});assert.equal((await s.call('/assets/'+image.id,'DELETE',{draft_id:'one',rev:3})).status,200);assert.equal((await s.call('/assets/'+image.id)).status,404)}finally{s.db.close()}});
test('copying a rich draft keeps owner-owned media when the original is discarded',async()=>{const s=fixture();try{await s.call('/drafts/one','PUT',basic);const image=(await(await s.call('/assets','POST',{draft_id:'one',name:'image.png',type:'image/png',data:png.toString('base64')})).json()).asset;await s.call('/drafts/copy','PUT',{...basic,attachments:[image]});await s.call('/drafts/one','DELETE',{rev:1});assert.equal((await s.call('/assets/'+image.id)).status,200)}finally{s.db.close()}});
test('transport emits multipart alternative plus actual related image and attachment bytes without network access',async()=>{let captured;const service=createMailSender({authorized_owners:['owner'],loadAccounts:async()=>[{id:'own',address:'owner@example.test',user:'owner@example.test',host:'smtp.example.test',port:465,password:'fixture'}]},opts=>{const stream=nodemailer.createTransport({streamTransport:true,buffer:true,newline:'unix'});return {sendMail:async msg=>{captured=(await stream.sendMail(msg)).message;return {accepted:['to@example.test'],rejected:[]}}}});await service.send('owner',{from_id:'own',from:{address:'owner@example.test'},to:[{address:'to@example.test'}],cc:[],bcc:[],subject:'Rich',body:'plain alternative',html:'<p><b>formatted</b><img src="cid:asset@eona.mail"></p>',files:[{filename:'image.png',content:png.toString('base64'),encoding:'base64',contentType:'image/png',cid:'asset@eona.mail'},{filename:'file.txt',content:Buffer.from('bytes').toString('base64'),encoding:'base64',contentType:'text/plain'}]});const mail=await PostalMime.parse(captured);assert.match(mail.html,/<b>formatted<\/b>/);assert.match(mail.text,/plain alternative/);assert.equal(mail.attachments.length,2);assert.deepEqual(Buffer.from(mail.attachments.find(a=>a.filename==='image.png').content),png);assert.equal(Buffer.from(mail.attachments.find(a=>a.filename==='file.txt').content).toString(),'bytes')});

 test('unsupported formula embeds cannot reach HTML export',()=>{assert.throws(()=>normalizeMailDocument({ops:[{insert:{formula:'<img src=x onerror=alert(1)>'}}]}));});

test('received forward keeps archived tables, image placement, and link text through draft and MIME',async()=>{
 const s=fixture();
 try{
  const href='https://newsletter.example.test/click?tracking='+'x'.repeat(1200);
  s.objects.set('html-original','<table cellspacing="0"><tr><td style="color:#192532;background-color:#f0f0f0"><h2>Issue 12</h2><img src="https://newsletter.example.test/banner.png" width="320" alt="Banner"><p><a href="'+href+'">Read the issue</a></p></td></tr></table><style>.not-a-quote{display:none}</style>');
  s.db.db.prepare("INSERT INTO emails(id,alias,from_addr,received_at,subject,text_body,html_key) VALUES(25,'own','source@example.test','2026-11-29','Newsletter',?,'html-original')").run('['+href+']');
  const quoted=await s.call('/quote/received/25');
  assert.equal(quoted.status,200);
  const source=await quoted.json();
  assert.equal(source.quote.text,'Issue 12\n\nRead the issue');
  assert.match(source.quote.html,/<table/);
  assert.match(source.quote.html,/color:#192532/);
  assert.doesNotMatch(source.quote.html,/<style>/);
  const draft=mailQuoteDraft([source]);
  assert.equal(draft.subject,'Fwd: Newsletter');
  assert.equal(draft.address,'');
  const saved=await s.call('/drafts/new-forward','PUT',{...basic,subject:draft.subject,document:draft.document,attachments:[]});
  assert.equal(saved.status,200);
  const reopen=await(await s.call('')).json();
  assert.deepEqual(reopen.drafts[0].document,(await saved.json()).draft.document);
  assert.match(reopen.drafts[0].view_html,/alt="Banner"/);
  const send=await s.call('/send','POST',{draft_id:'new-forward',rev:1,attempt_id:'newsletter-forward'});
  assert.equal(send.status,200);
  assert.equal((await send.json()).message.state,'sent');
  const outgoing=await compileMailMime({...s.sent});
  const mail=await PostalMime.parse(outgoing.raw);
  assert.match(mail.html,/<table/);
  assert.match(mail.html,/alt="Banner"/);
  assert.ok(mail.html.includes('href="'+href+'"'));
  assert.match(mail.html,/>Read the issue<\/a>/);
  assert.doesNotMatch(mail.text,/tracking=/);
  const sent=await(await s.call('/quote/sent/newsletter-forward')).json();
  const batch=mailQuoteDraft([sent, source],{batch:true});
  assert.equal(batch.subject,'转发 2 封邮件');
  assert.equal(batch.document.ops.filter(op=>op.insert.mailQuote).length,2);
  assert.match(renderMailDocument(batch.document).html,/转发邮件 · Fwd: Newsletter/);
  assert.equal((await s.call('/quote/sent/newsletter-forward','GET',undefined,'other')).status,404);
 }finally{s.db.close()}
});

test('reply preserves plain-text quoting and reports a missing archived HTML body',async()=>{
 const s=fixture();
 try{
  s.db.db.prepare("INSERT INTO emails(id,alias,from_addr,received_at,subject,text_body) VALUES(25,'own','source@example.test','2026-11-29','Re: note','First paragraph\nSecond paragraph')").run();
  const source=await(await s.call('/quote/received/25')).json();
  const draft=mailQuoteDraft([source],{reply:true});
  assert.equal(draft.subject,'Re: note');
  assert.equal(draft.address,'source@example.test');
  const rendered=renderMailDocument(draft.document);
  assert.match(rendered.html,/First paragraph<br>Second paragraph/);
  assert.match(rendered.text,/原邮件\nFirst paragraph\nSecond paragraph/);
  s.db.db.prepare("UPDATE emails SET html_key='missing' WHERE id=25").run();
  assert.equal((await s.call('/quote/received/25')).status,503);
 }finally{s.db.close()}
});

test('quoted private inline images retain ownership and are rebuilt as related image bytes',async()=>{
 const s=fixture();
 try{
  await s.call('/drafts/original','PUT',basic);
  const response=await s.call('/assets','POST',{draft_id:'original',name:'banner.png',type:'image/png',data:png.toString('base64')});
  const {asset}=await response.json();
  const document={ops:[{insert:{mailQuote:{title:'Original',html:'<table><tr><td><img src="'+asset.url+'" alt="Banner"></td></tr></table>',text:''}}}]};
  assert.equal((await s.call('/drafts/foreign','PUT',{...basic,document},'other')).status,400);
  assert.equal((await s.call('/drafts/quoted','PUT',{...basic,document})).status,200);
  await s.call('/send','POST',{draft_id:'quoted',rev:1,attempt_id:'inline-quote'});
  assert.match(s.sent.html,/cid:/);
  const mail=await PostalMime.parse((await compileMailMime(s.sent)).raw);
  assert.deepEqual(Buffer.from(mail.attachments[0].content),png);
  assert.match(mail.html,/<table/);
 }finally{s.db.close()}
});
