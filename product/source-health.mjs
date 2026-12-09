import {accountSyncEnabled} from './config.mjs';
const stamp=clock=>new Date(clock()).toISOString();
export const SOURCE_KINDS=['inbox','sent','drafts','trash','archive','junk'];
const POLL_ERRORS=['source_inbox_unavailable','source_new_pending','source_imap_quota'];
const POLL_FRESH_MS=5*60_000;
const SCHEDULED_INVENTORY_FRESH_MS=30*60_000;
const scheduledCoverageFreshMs=kind=>(kind==='inbox'?90:180)*60_000;
export const unresolvedSourceGaps=gaps=>gaps.filter(gap=>!gap.index_only_at&&!gap.source_absent_at);
export async function initializeSourceHealth(db){await db.exec(`CREATE TABLE IF NOT EXISTS product_source_inventory(account TEXT PRIMARY KEY,folders_json TEXT NOT NULL DEFAULT '[]',state TEXT NOT NULL,checked_at TEXT NOT NULL,last_success TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS product_source_audit(account TEXT,folder TEXT,validity TEXT,remote_count INTEGER NOT NULL,proven_count INTEGER NOT NULL,missing_json TEXT NOT NULL,checked_at TEXT NOT NULL,error TEXT NOT NULL DEFAULT '',PRIMARY KEY(account,folder));
CREATE TABLE IF NOT EXISTS product_source_discards(account TEXT NOT NULL,folder TEXT NOT NULL,validity TEXT NOT NULL,uid TEXT NOT NULL,discarded_at TEXT NOT NULL,PRIMARY KEY(account,folder,validity,uid));
CREATE TABLE IF NOT EXISTS product_source_polls(account TEXT NOT NULL,folder TEXT NOT NULL,checked_at TEXT NOT NULL,last_success TEXT NOT NULL,error TEXT NOT NULL,PRIMARY KEY(account,folder));
CREATE TABLE IF NOT EXISTS product_source_membership(account TEXT NOT NULL,folder TEXT NOT NULL,validity TEXT NOT NULL,checked_at INTEGER NOT NULL,index_only_json TEXT NOT NULL,absent_json TEXT NOT NULL,PRIMARY KEY(account,folder));`);}
export async function discardedSourceUids(db,account,folder,validity){
 const rows=(await db.prepare('SELECT uid FROM product_source_discards WHERE account=? AND folder=? AND validity=?').bind(account,folder,validity).all()).results;
 return new Set(rows.map(row=>row.uid));
}
export async function sourceFolders(db,account){
 const configured=account.imap?.folders||[];if(account.imap?.discovery!=='all')return configured;
 const row=await db.prepare('SELECT folders_json FROM product_source_inventory WHERE account=?').bind(account.id).first();
 return [...new Map([...configured,...JSON.parse(row?.folders_json||'[]')].map(f=>[f.name,f])).values()];
}
export async function sourceHealth(db,config,{clock=Date.now}={}){
 const inventories=(await db.prepare('SELECT * FROM product_source_inventory').all()).results,audits=(await db.prepare('SELECT * FROM product_source_audit').all()).results,statuses=(await db.prepare('SELECT * FROM product_source_status').all()).results;
 const polls=(await db.prepare('SELECT * FROM product_source_polls').all()).results;
 const accounts=[];
 for(const account of config.accounts.filter(a=>a.imap)){
  const inventory=inventories.find(x=>x.account===account.id),folders=await sourceFolders(db,account);
  const accountPolls=polls.filter(x=>x.account===account.id&&folders.some(f=>f.name===x.folder&&f.kind==='inbox'));
  const scheduled=accountPolls.length>0;
  const fresh=!!inventory&&clock()-Date.parse(inventory.checked_at)<(scheduled?SCHEDULED_INVENTORY_FRESH_MS:POLL_FRESH_MS);
  const orphaned=statuses.filter(s=>s.account===account.id&&!folders.some(f=>f.name===s.folder)&&unresolvedSourceGaps(JSON.parse(s.gaps_json||'[]')).length);
  const rows=folders.map(f=>{
   const audit=audits.find(x=>x.account===account.id&&x.folder===f.name);
   const source=statuses.find(x=>x.account===account.id&&x.folder===f.name);
   const gaps=JSON.parse(source?.gaps_json||'[]');
   const pending=unresolvedSourceGaps(gaps);
   const missing=audit?new Set([...JSON.parse(audit.missing_json).map(uid=>audit.validity+':'+uid),...pending.map(g=>g.validity+':'+g.uid)]).size:null;
   const stale=!audit||clock()-Date.parse(audit.checked_at)>=(scheduled?scheduledCoverageFreshMs(f.kind):POLL_FRESH_MS);
   const result={name:f.name,kind:f.kind,state:stale?'stale':audit.error?'error':missing?'incomplete':'complete',remote_count:audit?.remote_count??null,archived_count:audit?.proven_count??null,missing_count:missing,checked_at:audit?.checked_at||null,error:audit?.error||''};
   const indexOnly=gaps.filter(g=>g.index_only_at).length;
   const absent=gaps.filter(g=>g.source_absent_at).length;
   if(indexOnly)result.index_only_count=indexOnly;
   if(absent)result.source_absent_count=absent;
   const poll=accountPolls.find(x=>x.folder===f.name);
   if(poll)result.poll={
    state:clock()-Date.parse(poll.checked_at)>=POLL_FRESH_MS?'stale':poll.error?'error':'ok',
    checked_at:poll.checked_at,last_success:poll.last_success||null,error:poll.error,
   };
   return result;
  });
  rows.push(...orphaned.map(s=>({name:s.folder,kind:'archive',state:'incomplete',remote_count:null,archived_count:null,missing_count:unresolvedSourceGaps(JSON.parse(s.gaps_json)).length,checked_at:s.checked_at,error:'source_directory_removed'})));
  const coverage=!fresh||rows.some(f=>f.state==='stale')?'stale':inventory.state!=='connected'||rows.some(f=>f.state==='error')?'error':rows.some(f=>f.state==='incomplete')?'incomplete':'complete';
  const primary=rows.find(f=>f.kind==='inbox'&&f.poll)?.poll;
  const connection=primary?(primary.state==='stale'?'stale':primary.error==='source_inbox_unavailable'?'error':'connected'):!fresh?'stale':inventory.state;
  accounts.push({id:account.id,address:account.address,discovery:account.imap.discovery||'configured',connection,
   checked_at:primary?.checked_at||inventory?.checked_at||null,last_success:primary?primary.last_success:inventory?.last_success||null,
   error:primary?.error||inventory?.error||'',coverage,folders:rows});
 }
 const unlocated=config.sync?.enabled?(await db.prepare("SELECT COUNT(*) n FROM product_state_intents i WHERE i.state<>'confirmed' AND NOT EXISTS(SELECT 1 FROM product_source_copies c WHERE c.email_id=i.email_id)").first()).n:null;
 return {checked_at:stamp(clock),accounts,unlocated_state_changes:unlocated};
}
export async function sourceHealthAPI(path,body,store,config,{clock=Date.now}={}){
 const account=config.accounts.find(a=>a.id===body.account);if(!account?.imap)throw Error('source_account_invalid');
 if(path==='/internal/product/source-poll'){
  if(!account.imap.folders.some(f=>f.kind==='inbox'&&f.name===body.folder)||!['',...POLL_ERRORS].includes(body.error))throw Error('source_poll_invalid');
  const when=stamp(clock);
  await store.db.prepare('INSERT INTO product_source_polls VALUES(?,?,?,?,?) ON CONFLICT(account,folder) DO UPDATE SET checked_at=excluded.checked_at,last_success=CASE WHEN excluded.error=\'\' THEN excluded.last_success ELSE product_source_polls.last_success END,error=excluded.error').bind(account.id,body.folder,when,body.error?'':when,body.error).run();
  return {ok:true};
 }
 if(path==='/internal/product/source-inventory'){
  if(!['connected','error'].includes(body.state)||!Array.isArray(body.folders)||body.folders.length>1000)throw Error('source_inventory_invalid');
  if(body.folders.some(f=>!f||typeof f.name!=='string'||!f.name||f.name.length>300||/[\r\n\0]/.test(f.name)||!SOURCE_KINDS.includes(f.kind))||new Set(body.folders.map(f=>f.name)).size!==body.folders.length)throw Error('source_inventory_invalid');
  const configured=account.imap.folders;if(body.folders.some(f=>{const c=configured.find(c=>c.name===f.name);return c?c.kind!==f.kind:account.imap.discovery!=='all'||!['archive','junk'].includes(f.kind);}))throw Error('source_inventory_scope_invalid');
  const old=await store.db.prepare('SELECT * FROM product_source_inventory WHERE account=?').bind(account.id).first(),when=stamp(clock);
  // A failed LIST cannot erase the last known scope or masquerade as no folders.
  const folders=body.state==='connected'?body.folders:JSON.parse(old?.folders_json||'[]');
  const update=store.db.prepare('INSERT INTO product_source_inventory VALUES(?,?,?,?,?,?) ON CONFLICT(account) DO UPDATE SET folders_json=excluded.folders_json,state=excluded.state,checked_at=excluded.checked_at,last_success=excluded.last_success,error=excluded.error').bind(account.id,JSON.stringify(folders),body.state,when,body.state==='connected'?when:old?.last_success||'',body.state==='connected'?'':'source_inventory_unavailable');
  if(body.scheduled===true)await update.run();
  else await store.db.batch([update,store.db.prepare('DELETE FROM product_source_polls WHERE account=?').bind(account.id)]);
  return {ok:true};
 }
 if(path==='/internal/product/source-coverage'){
  const folders=await sourceFolders(store.db,account),folder=folders.find(f=>f.name===body.folder);
  if(folder&&['source_folder_unavailable','source_imap_quota'].includes(body.error)){
   const old=await store.db.prepare('SELECT * FROM product_source_audit WHERE account=? AND folder=?').bind(account.id,folder.name).first();
   await store.db.prepare('INSERT INTO product_source_audit VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,folder) DO UPDATE SET checked_at=excluded.checked_at,error=excluded.error').bind(account.id,folder.name,old?.validity||'',old?.remote_count||0,old?.proven_count||0,old?.missing_json||'[]',stamp(clock),body.error).run();return {ok:true};
  }
  if(!folder||!/^\d+$/.test(body.validity)||!Array.isArray(body.uids)||body.uids.length>1000000||body.uids.some(x=>typeof x!=='string'||!/^\d+$/.test(x))||new Set(body.uids).size!==body.uids.length)throw Error('source_coverage_invalid');
  let membership;
  if(body.index_checks!==undefined){
   const checks=body.index_checks;
   if(!Array.isArray(checks)||checks.length>1000||checks.some(x=>!x||typeof x.uid!=='string'||!/^\d+$/.test(x.uid)||typeof x.indexed!=='boolean')||
      new Set(checks.map(x=>x.uid)).size!==checks.length||!Number.isSafeInteger(body.selected_count)||body.selected_count<0)throw Error('source_membership_invalid');
   const live=new Set(body.uids);
   if(live.size===body.selected_count){
    membership={checked_at:clock(),present:checks.filter(x=>live.has(x.uid)).map(x=>x.uid),
                index_only:checks.filter(x=>x.indexed&&!live.has(x.uid)).map(x=>x.uid),
                absent:checks.filter(x=>!x.indexed&&!live.has(x.uid)).map(x=>x.uid)};
   }
  }
  let rows=(await store.db.prepare('SELECT uid FROM product_source_copies WHERE account=? AND folder=? AND validity=?').bind(account.id,folder.name,body.validity).all()).results;
  if(accountSyncEnabled(config,account)&&['sent','drafts'].includes(folder.kind)){
   const table=folder.kind==='sent'?'mail_sent_sources':'mail_draft_sources';rows=[...rows,...(await store.db.prepare('SELECT uid FROM '+table+' WHERE owner=? AND account=? AND folder IN (?,?) AND validity=?').bind(config.owner.id,account.id,folder.name,body.wire_folder||folder.name,body.validity).all()).results];
  }
  const discarded=await discardedSourceUids(store.db,account.id,folder.name,body.validity);
  const retained=body.uids.filter(uid=>!discarded.has(uid));
  const known=new Set(rows.map(r=>String(r.uid))),missing=retained.filter(uid=>!known.has(uid));
  const checkedAt=membership?new Date(membership.checked_at).toISOString():stamp(clock);
  const audit=store.db.prepare('INSERT INTO product_source_audit VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,folder) DO UPDATE SET validity=excluded.validity,remote_count=excluded.remote_count,proven_count=excluded.proven_count,missing_json=excluded.missing_json,checked_at=excluded.checked_at,error=excluded.error').bind(account.id,folder.name,body.validity,retained.length,retained.length-missing.length,JSON.stringify(missing),checkedAt,'');
  if(membership){
   const proof=store.db.prepare('INSERT INTO product_source_membership VALUES(?,?,?,?,?,?) ON CONFLICT(account,folder) DO UPDATE SET validity=excluded.validity,checked_at=excluded.checked_at,index_only_json=excluded.index_only_json,absent_json=excluded.absent_json').bind(account.id,folder.name,body.validity,membership.checked_at,JSON.stringify(membership.index_only),JSON.stringify(membership.absent));
   await store.db.batch([audit,proof]);
  }else await audit.run();
  return {missing,remote_count:retained.length,archived_count:retained.length-missing.length,...(membership?{membership}:{})};
 }
 throw Error('not_found');
}
