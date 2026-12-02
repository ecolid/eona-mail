import test from 'node:test';
import assert from 'node:assert/strict';
import {SQLiteD1} from '../sv/storage.mjs';
import {initializeSourceHealth} from './source-health.mjs';
import {openTransportProbes} from './transport-probes.mjs';

test('two source addresses sharing one receiver retain independent proof without storing messages',async()=>{
  const db=new SQLiteD1(':memory:');
  try{
    await initializeSourceHealth(db);
    await db.exec("CREATE TABLE mailbox_routes(mailbox,hop,alias,role,eona_reads)");
    const first='first@example.test',second='second@example.test',bridge='hop@example.test';
    const sender='check@example.test',now='2026-12-02T10:00:00.000Z';
    const probes=await openTransportProbes(db,[{imap:{},address:bridge}],()=>Date.parse(now));
    for(const address of [first,second])await db.prepare("INSERT INTO mailbox_routes VALUES(?,?,?,'relay',1)").bind(address,bridge,'relay@example.test').run();
    const register=(id,address)=>db.prepare('INSERT INTO mail_transport_probes(id,run_id,recipient,sender,destinations,created_at,sent_at) VALUES(?,?,?,?,?,?,?)').bind(id,'run',address,sender,JSON.stringify([address,bridge]),now,now).run();
    const idA='a'.repeat(32),idB='b'.repeat(32);
    await register(idA,first);await register(idB,second);
    const proof={account:'bridge',folder:'INBOX',validity:'1',uid:'5'};
    const input={endpoint:bridge,via:'imap',source:proof};
    const email=id=>({from:{address:sender},subject:'[Eona-Link] '+id});
    assert.equal(await probes.consume(email('c'.repeat(32)),input),false);
    assert.equal(await probes.consume({...email(idA),from:{address:'other@example.test'}},input),false);
    assert.equal(await probes.consume(email(idA),{...input,endpoint:'unknown@example.test'}),false);
    assert.equal(await probes.consume(email(idA),input),true);
    assert.equal(await probes.consume(email(idA),input),true);
    const routes=(await probes.status()).routes;
    assert.equal(routes.find(x=>x.mailbox===first).state,'delivered');
    assert.equal(routes.find(x=>x.mailbox===first).receipts.length,1);
    assert.equal(routes.find(x=>x.mailbox===second).state,'pending');
    assert.equal(await probes.consume(email(idB),{...input,source:{...proof,uid:'6'}}),true);
    const actualAlias='provider.forward@example.test';
    assert.equal(await probes.consume(email(idB),{endpoint:actualAlias,via:'cloudflare'}),true);
    assert.equal((await probes.status()).routes.find(x=>x.mailbox===second).receipts[0].endpoint,actualAlias);
    assert.deepEqual((await db.prepare('SELECT uid FROM product_source_discards ORDER BY uid').all()).results.map(row=>row.uid),['5','6']);
    assert.equal((await probes.status()).routes.filter(x=>x.state==='delivered').length,2);
  }finally{db.close()}
});
