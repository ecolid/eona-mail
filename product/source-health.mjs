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
const identity=({validity,uid})=>validity+':'+uid;

async function exactReceipts(db,account,folder,candidates){
 if(!candidates.length)return new Map();
 const unique=[...new Map(candidates.map(item=>[identity(item),item])).values()];
 const rows=await db.prepare(`WITH candidates AS (
   SELECT json_extract(value,'$.validity') validity,json_extract(value,'$.uid') uid FROM json_each(?)
 ) SELECT validity,uid,
   EXISTS(SELECT 1 FROM product_source_copies p WHERE p.account=? AND p.folder=? AND p.validity=c.validity AND p.uid=c.uid) archived,
   EXISTS(SELECT 1 FROM product_source_discards d WHERE d.account=? AND d.folder=? AND d.validity=c.validity AND d.uid=c.uid) discarded
 FROM candidates c`).bind(JSON.stringify(unique),account,folder,account,folder).all();
 return new Map(rows.results.map(row=>[identity(row),row]));
}

async function folderCoverage(db,account,folder,{audit,source,proof,poll,now,freshMs}){
 const verifiedAt=proof?.checked_at;
 const current=audit&&!audit.error&&verifiedAt===Date.parse(audit.checked_at)
  &&audit.validity===proof.validity&&(!source?.validity||source.validity===audit.validity)
  &&now-verifiedAt<freshMs;
 const gaps=JSON.parse(source?.gaps_json||'[]');
 const candidates=current?JSON.parse(audit.missing_json).map(uid=>({validity:audit.validity,uid})):[];
 const retry=unresolvedSourceGaps(gaps);
 const receipts=await exactReceipts(db,account,folder.name,[...candidates,...retry]);
 const settled=entry=>{
  const receipt=receipts.get(identity(entry));
  return receipt?.archived||receipt?.discarded;
 };
 const missing=current?candidates.filter(entry=>!settled(entry)):null;
 const currentKeys=new Set(candidates.map(identity));
 const pending=retry.filter(entry=>!currentKeys.has(identity(entry))&&!settled(entry)).length;
 const archived=candidates.filter(entry=>receipts.get(identity(entry))?.archived).length;
 const discarded=candidates.filter(entry=>{
  const receipt=receipts.get(identity(entry));return receipt?.discarded&&!receipt?.archived;
 }).length;
 const error=audit?.error||'';
 const failed=error&&now-Date.parse(audit.checked_at)<freshMs;
 const result={
  name:folder.name,kind:folder.kind,
  state:failed?'error':!current?'stale':missing.length?'incomplete':pending?'pending':'complete',
  remote_count:current?audit.remote_count-discarded:null,
  archived_count:current?audit.proven_count+archived:null,
  missing_count:missing?.length??null,pending_count:pending,
  checked_at:audit?.checked_at||null,verified_at:verifiedAt?new Date(verifiedAt).toISOString():null,error,
 };
 const indexOnly=gaps.filter(entry=>entry.index_only_at&&!currentKeys.has(identity(entry))).length;
 const absent=gaps.filter(entry=>entry.source_absent_at&&!currentKeys.has(identity(entry))).length;
 if(indexOnly)result.index_only_count=indexOnly;
 if(absent)result.source_absent_count=absent;
 if(poll)result.poll={
  state:now-Date.parse(poll.checked_at)>=POLL_FRESH_MS?'stale':poll.error?'error':'ok',
  checked_at:poll.checked_at,last_success:poll.last_success||null,error:poll.error,
 };
 return result;
}

export async function sourceHealth(db,config,{clock=Date.now}={}){
 const inventories=(await db.prepare('SELECT * FROM product_source_inventory').all()).results;
 const audits=(await db.prepare('SELECT * FROM product_source_audit').all()).results;
 const statuses=(await db.prepare('SELECT * FROM product_source_status').all()).results;
 const proofs=(await db.prepare('SELECT account,folder,validity,checked_at FROM product_source_membership').all()).results;
 const polls=(await db.prepare('SELECT * FROM product_source_polls').all()).results;
 const accounts=[],now=clock();
 for(const account of config.accounts.filter(a=>a.imap)){
  const inventory=inventories.find(row=>row.account===account.id),folders=await sourceFolders(db,account);
  const accountPolls=polls.filter(row=>row.account===account.id&&folders.some(f=>f.name===row.folder&&f.kind==='inbox'));
  const scheduled=accountPolls.length>0;
  const fresh=!!inventory&&now-Date.parse(inventory.checked_at)<(scheduled?SCHEDULED_INVENTORY_FRESH_MS:POLL_FRESH_MS);
  const inFolder=(list,folder)=>list.find(row=>row.account===account.id&&row.folder===folder.name);
  const rows=await Promise.all(folders.map(folder=>folderCoverage(db,account.id,folder,{
   audit:inFolder(audits,folder),source:inFolder(statuses,folder),proof:inFolder(proofs,folder),poll:inFolder(accountPolls,folder),
   now,freshMs:scheduled?scheduledCoverageFreshMs(folder.kind):POLL_FRESH_MS,
  })));
  for(const source of statuses.filter(row=>row.account===account.id&&!folders.some(folder=>folder.name===row.folder))){
   const row=await folderCoverage(db,account.id,{name:source.folder,kind:'archive'},{source,now});
   if(row.pending_count)rows.push({...row,state:'pending',checked_at:source.checked_at,error:'source_directory_removed'});
  }
  const coverage=rows.some(row=>row.state==='incomplete')?'incomplete'
   :!fresh?'stale':inventory.state!=='connected'||rows.some(row=>row.state==='error')?'error'
   :rows.some(row=>row.state==='stale')?'stale':rows.some(row=>row.pending_count)?'pending':'complete';
  const primary=rows.find(row=>row.kind==='inbox'&&row.poll)?.poll;
  const connection=primary?(primary.state==='stale'?'stale':primary.error==='source_inbox_unavailable'?'error':'connected'):!fresh?'stale':inventory.state;
  accounts.push({id:account.id,address:account.address,discovery:account.imap.discovery||'configured',connection,
   checked_at:primary?.checked_at||inventory?.checked_at||null,last_success:primary?primary.last_success:inventory?.last_success||null,
   error:primary?.error||inventory?.error||'',coverage,folders:rows});
 }
 const unlocated=config.sync?.enabled?(await db.prepare("SELECT COUNT(*) n FROM product_state_intents i WHERE i.state<>'confirmed' AND NOT EXISTS(SELECT 1 FROM product_source_copies c WHERE c.email_id=i.email_id)").first()).n:null;
 return {checked_at:new Date(now).toISOString(),accounts,unlocated_state_changes:unlocated};
}

async function retainCoverageFailure(db,account,folder,checkedAt,error){
 await db.prepare("INSERT INTO product_source_audit VALUES(?,?,'',0,0,'[]',?,?) ON CONFLICT(account,folder) DO UPDATE SET checked_at=excluded.checked_at,error=excluded.error")
  .bind(account,folder,checkedAt,error).run();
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
   await retainCoverageFailure(store.db,account.id,folder.name,stamp(clock),body.error);
   return {ok:true};
  }
  if(!folder||!/^\d+$/.test(body.validity)||!Array.isArray(body.uids)||body.uids.length>1000000||body.uids.some(x=>typeof x!=='string'||!/^\d+$/.test(x))||new Set(body.uids).size!==body.uids.length)throw Error('source_coverage_invalid');
  let membership;
  if(body.selected_count!==undefined||body.index_checks!==undefined){
   const checks=body.index_checks??[];
   if(!Array.isArray(checks)||checks.length>1000||checks.some(x=>!x||typeof x.uid!=='string'||!/^\d+$/.test(x.uid)||typeof x.indexed!=='boolean')||
      new Set(checks.map(x=>x.uid)).size!==checks.length||!Number.isSafeInteger(body.selected_count)||body.selected_count<0)throw Error('source_membership_invalid');
   const live=new Set(body.uids);
   if(live.size!==body.selected_count){
    await retainCoverageFailure(store.db,account.id,folder.name,stamp(clock),'source_inventory_unverified');
    throw Error('source_inventory_unverified');
   }
   membership={checked_at:clock(),present:checks.filter(x=>live.has(x.uid)).map(x=>x.uid),
               index_only:checks.filter(x=>x.indexed&&!live.has(x.uid)).map(x=>x.uid),
               absent:checks.filter(x=>!x.indexed&&!live.has(x.uid)).map(x=>x.uid)};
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
  }else await retainCoverageFailure(store.db,account.id,folder.name,checkedAt,'source_inventory_unverified');
  return {missing,remote_count:retained.length,archived_count:retained.length-missing.length,...(membership?{membership}:{})};
 }
 throw Error('not_found');
}
