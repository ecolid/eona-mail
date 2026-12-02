const subjectPrefix='[Eona-Link] ';
const idPattern=/^[a-f0-9]{32}$/;
const mailbox=value=>String(value??'').trim().toLowerCase();

export async function openTransportProbes(db, accounts, clock=Date.now){
  await db.exec(`CREATE TABLE IF NOT EXISTS mail_transport_probes(
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, recipient TEXT NOT NULL,
    sender TEXT NOT NULL, destinations TEXT NOT NULL, created_at TEXT NOT NULL,
    sent_at TEXT, send_error TEXT, UNIQUE(run_id,recipient));
    CREATE TABLE IF NOT EXISTS mail_transport_probe_receipts(
      probe_id TEXT NOT NULL, via TEXT NOT NULL, endpoint TEXT NOT NULL, received_at TEXT NOT NULL,
      PRIMARY KEY(probe_id,via,endpoint));`);
  const direct=new Set(accounts.filter(account=>account.imap).map(account=>mailbox(account.address)));
  const now=()=>new Date(clock()).toISOString();
  return {
    async consume(parsed,{endpoint,via,source}){
      const subject=String(parsed.subject??'');
      if(!subject.startsWith(subjectPrefix))return false;
      const id=subject.slice(subjectPrefix.length);
      if(!idPattern.test(id))return false;
      const probe=await db.prepare('SELECT sender,destinations FROM mail_transport_probes WHERE id=?').bind(id).first();
      const actual=mailbox(endpoint);
      if(!probe||mailbox(parsed.from?.address)!==probe.sender||!actual)return false;
      // The Cloudflare handler authenticates its incoming endpoint. Automatic
      // forwarding aliases can differ from the user's logical mailbox route.
      if(via!=='cloudflare'&&!JSON.parse(probe.destinations).includes(actual))return false;
      const statements=[db.prepare('INSERT OR IGNORE INTO mail_transport_probe_receipts VALUES(?,?,?,?)').bind(id,via,actual,now())];
      if(source)statements.push(db.prepare('INSERT OR IGNORE INTO product_source_discards(account,folder,validity,uid,discarded_at) VALUES(?,?,?,?,?)').bind(source.account,source.folder,source.validity,String(source.uid),now()));
      await db.batch(statements);
      return true;
    },
    async status(){
      const routes=(await db.prepare('SELECT mailbox,hop,alias,role,eona_reads FROM mailbox_routes ORDER BY mailbox').all()).results;
      const rows=(await db.prepare(`SELECT p.id,p.recipient,p.created_at,p.sent_at,p.send_error
        FROM mail_transport_probes p WHERE p.rowid=(SELECT max(q.rowid) FROM mail_transport_probes q WHERE q.recipient=p.recipient)`).all()).results;
      const targets=new Map(routes.map(row=>[mailbox(row.mailbox),row]));
      for(const address of direct)if(!targets.has(address))targets.set(address,{mailbox:address,eona_reads:1});
      const latest=new Map(rows.map(row=>[row.recipient,row]));
      const receipts=new Map();
      if(rows.length){
        const records=(await db.prepare('SELECT probe_id,via,endpoint,received_at FROM mail_transport_probe_receipts WHERE probe_id IN ('+rows.map(()=>'?').join(',')+') ORDER BY received_at').bind(...rows.map(row=>row.id)).all()).results;
        for(const row of records){
          if(!receipts.has(row.probe_id))receipts.set(row.probe_id,[]);
          const {probe_id,...value}=row;
          receipts.get(probe_id).push(value);
        }
      }
      return {routes:[...targets.values()].map(route=>{
        const p=latest.get(mailbox(route.mailbox));
        const events=p?receipts.get(p.id)||[]:[];
        const started=p?.sent_at||p?.created_at;
        const state=events.length?'delivered':p?.send_error?'send_error':started?clock()-Date.parse(started)<10*60000?'pending':'unconfirmed':'unknown';
        return {...route,direct:direct.has(mailbox(route.mailbox)),state,tested_at:started||null,receipts:events};
      }),checked_at:now()};
    }
  };
}
