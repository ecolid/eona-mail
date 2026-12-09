import copy,datetime,importlib.util,json,pathlib,threading,unittest,tempfile,urllib.error
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('worker',pathlib.Path(__file__).with_name('imap-worker.py'))
worker=importlib.util.module_from_spec(spec);spec.loader.exec_module(worker)

class API:
    def __init__(self):self.states=[];self.receipts=[];self.fail=None
    def call(self,path,body=None):
        if path.endswith('/status'):return {'sources':self.states[-1:]}
        if path.endswith('/source-inventory'):return {'ok':True}
        if path.endswith('/source-coverage'):return {'missing':[uid for uid in body.get('uids',[]) if uid not in getattr(self,'known',[]) and not any(r['source']['uid']==uid and r['source']['folder']==body['folder'] for r in self.receipts)]}
        if path.endswith('/known-copies'):
            return {'uids':getattr(self,'known',[]),'discarded':getattr(self,'discarded',[])}
        if path.endswith('/source-status'):self.states.append(copy.deepcopy(body));return {'ok':True}
        if self.fail==body['source']['uid']:raise ValueError('injected_ingress_failure')
        self.receipts.append(copy.deepcopy(body));return {'id':len(self.receipts)}

class IMAP:
    raw=b'From: sender@example.test\r\n\r\nOriginal body'
    def __init__(self,values=range(1,6)):self.values=list(values);self.validity=b'42';self.bad_select=False;self.fetched=[];self.selected=[];self.sizes={}
    def select(self,name,readonly):
        assert readonly is True;self.selected.append(name)
        return ('NO' if self.bad_select else 'OK'),[str(len(self.values)).encode()]
    def list(self):return 'OK',[b'() "/" INBOX',b'(\\Sent) "/" Sent',b'(\\Drafts) "/" Drafts',b'(\\Trash) "/" Trash']
    def response(self,key):return key,[self.validity]
    def uid(self,command,*args):
        command=command.lower()
        if command=='search' and args[-1]=='ALL':return 'OK',[b' '.join(str(x).encode() for x in self.values)]
        if command=='search':
            start,end=args[-1].split(':');end=max(self.values,default=0) if end=='*' else int(end)
            return 'OK',[b' '.join(str(x).encode() for x in self.values if int(start)<=x<=end)]
        assert command=='fetch'
        uid=int(args[0])
        if args[-1]=='(UID RFC822.SIZE)':
            return 'OK',[f'1 (UID {uid} RFC822.SIZE {self.sizes.get(uid,len(self.raw))})'.encode()]
        assert args[-1]=='(UID FLAGS INTERNALDATE BODY.PEEK[])'
        self.fetched.append(uid);return 'OK',[(f'1 (UID {uid} FLAGS (\\Seen) INTERNALDATE "7-Feb-2014 15:30:56 +0800" BODY[] {{40}}'.encode(),self.raw)]

class CollectorTests(unittest.TestCase):
    account={'id':'one'}
    folder={'name':'INBOX','kind':'inbox'}

    def test_provider_quota_preserves_cursor_and_suspends_account_until_due(self):
        imap=IMAP([1,2]);imap.login=lambda *_:None;imap.logout=lambda:None
        account={'id':'one','imap':{'host':'imap.example.test','port':993,'user':'one','password_env':'MAIL_PASSWORD','folders':[self.folder]}}
        config={'mode':'personal','accounts':[account]}
        api=API();api.known=['1'];original=imap.uid;call=api.call
        previous={'account':'one','folder':'INBOX','validity':'42','last_uid':1,'backfill_cursor':1,'backfill_until':1}
        def snapshot(path,body=None):
            if path.endswith('/status') and not path.endswith('/source-status'):
                return {'sources':api.states or [previous]}
            return call(path,body)
        api.call=snapshot
        def blocked(command,*args):
            if command.lower()=='fetch':return 'NO',[b'Fetch volume limit exceed']
            return original(command,*args)
        imap.uid=blocked
        connect=lambda *a,**kw:imap
        with patch.object(worker.time,'time',return_value=1000):
            status=worker.run_once(config,{'MAIL_PASSWORD':'value'},api,connect=connect)
        self.assertEqual(status[0]['error'],'source_imap_quota')
        self.assertEqual(api.states[-1]['last_uid'],1)
        api.states[-1]['checked_at']='1970-01-01T00:16:40Z'
        with patch.object(worker.time,'time',return_value=1899):
            status=worker.run_once(config,{},api,connect=lambda *a,**kw:self.fail('quota cooldown opened IMAP'))
        self.assertEqual(status[0]['error'],'source_imap_quota')
        imap.uid=original
        with patch.object(worker.time,'time',return_value=1900):
            status=worker.run_once(config,{'MAIL_PASSWORD':'value'},api,connect=connect)
        self.assertEqual(status[0]['state'],'ok')
        self.assertEqual([r['source']['uid'] for r in api.receipts],['2'])
    def test_new_mail_precedes_bounded_history_and_advances_only_receipted_uids(self):
        api=API();imap=IMAP(range(1,7))
        first=worker.collect_folder(imap,api,self.account,self.folder,limit=2)
        self.assertEqual(first['backfill_cursor'],2);self.assertEqual(first['last_uid'],6)
        self.assertTrue(all(x['source']['historical'] for x in api.receipts))
        self.assertEqual(api.receipts[0]['source']['internal_date'],'2014-02-07T07:30:56+00:00')
        imap.values.append(7);api.receipts=[]
        second=worker.collect_folder(imap,api,self.account,self.folder,first,limit=2)
        self.assertEqual([x['source']['uid'] for x in api.receipts],['7','3','4'])
        self.assertFalse(api.receipts[0]['source']['historical']);self.assertEqual(second['last_uid'],7)
        api.fail='6'
        with self.assertRaises(ValueError):worker.collect_folder(imap,api,self.account,self.folder,second,limit=2)
        self.assertEqual(api.states[-1]['state'],'error');self.assertEqual(api.states[-1]['backfill_cursor'],5)
        api.fail=None;state=worker.collect_folder(imap,api,self.account,self.folder,api.states[-1],limit=2)
        self.assertEqual(state['state'],'ok');self.assertEqual(state['backfill_cursor'],6)
    def test_first_select_failure_is_error_not_empty_success(self):
        api=API();imap=IMAP();imap.bad_select=True
        with self.assertRaises(ValueError):worker.collect_folder(imap,api,self.account,self.folder)
        self.assertEqual(api.states[-1]['state'],'error');self.assertEqual(api.states[-1]['last_uid'],0)
    def test_uidvalidity_reset_preserves_original_keys_and_uses_new_baseline(self):
        api=API();imap=IMAP([1]);old=worker.collect_folder(imap,api,self.account,self.folder)
        imap.validity=b'43';imap.values=[1,2]
        state=worker.collect_folder(imap,api,self.account,self.folder,old)
        self.assertEqual(state['validity'],'43');self.assertEqual(state['last_uid'],2)
        self.assertEqual([x['source']['validity'] for x in api.receipts],['42','43','43'])
    def test_known_exact_proofs_advance_without_redownloading_and_validity_is_scoped(self):
        api=API();api.known=['1','2'];imap=IMAP([1,2,3]);state=worker.collect_folder(imap,api,self.account,self.folder)
        self.assertEqual([r['source']['uid'] for r in api.receipts],['3']);self.assertEqual(state['backfill_cursor'],3);self.assertEqual(imap.fetched,[3])
        api.discarded=['4','5']
        imap.values.extend([4,5,6])
        state['last_uid']=4
        state['gaps']=[{'uid':'4','validity':'42','retry_after':0,'historical':False}]
        latest=worker.collect_folder(imap,api,self.account,self.folder,state)
        self.assertEqual(latest['gaps'],[])
        self.assertEqual(imap.fetched,[3,6])
    def test_workspace_sync_owns_sent_and_draft_collection(self):
        api=API();imap=IMAP([1]);imap.login=lambda *_:None;imap.logout=lambda:None
        c={'mode':'personal','sync':{'enabled':True},'accounts':[{'id':'one','imap':{'host':'imap.example.test','port':993,'user':'one','password_env':'MAIL_PASSWORD','folders':[{'name':'INBOX','kind':'inbox'},{'name':'Sent','kind':'sent'},{'name':'Drafts','kind':'drafts'},{'name':'Trash','kind':'trash'}]}}]}
        worker.run_once(c,{'MAIL_PASSWORD':'value'},api,connect=lambda *a,**kw:imap)
        self.assertEqual(imap.selected,['"INBOX"','"Sent"','"Drafts"','"Trash"']);self.assertEqual(len(api.receipts),2)
    def test_empty_atomic_literal_uses_shared_verified_partial_reader(self):
        api=API();imap=IMAP([1]);original=imap.uid
        def uid(command,*args):
            if command=='fetch' and args[-1]=='(UID FLAGS INTERNALDATE BODY.PEEK[])':return 'OK',[None]
            if command=='fetch' and args[-1]=='(UID FLAGS INTERNALDATE)':return 'OK',[b'1 (UID 1 FLAGS (\\Seen) INTERNALDATE "7-Feb-2014 15:30:56 +0800")']
            return original(command,*args)
        imap.uid=uid
        with tempfile.TemporaryDirectory() as directory:
            path=pathlib.Path(directory)/'raw';path.write_bytes(b'From: original@example.test\r\n\r\nComplete original')
            with patch.object(worker.original_reader,'fetch_raw',return_value=path) as reader:
                state=worker.collect_folder(imap,api,self.account,self.folder)
                self.assertEqual(state['state'],'ok');self.assertEqual(reader.call_count,1)
                self.assertTrue(api.receipts[0]['source']['seen']);self.assertEqual(api.receipts[0]['source']['uid'],'1')
    def test_demo_has_no_source_worker(self):
        with self.assertRaisesRegex(ValueError,'demo_worker_forbidden'):worker.run_once({'mode':'demo'},{},API())
    def test_unavailable_original_is_durable_without_starving_history_or_new_mail(self):
        api=API();imap=IMAP([1,2,3,4]);reader=worker.read_original
        def missing(client,uid):
            if uid==2:raise RuntimeError('source_original_unavailable')
            return reader(client,uid)
        with patch.object(worker,'read_original',side_effect=missing),patch.object(worker.time,'time',return_value=1000):
            first=worker.collect_folder(imap,api,self.account,self.folder)
        self.assertEqual(first['state'],'error');self.assertEqual(first['backfill_cursor'],4)
        self.assertEqual([r['source']['uid'] for r in api.receipts],['1','3','4'])
        self.assertEqual(first['gaps'],[{'uid':'2','validity':'42','historical':True,'retry_after':1300,
                                        'attempts':1,'reason':'original'}])
        persisted=next(s for s in api.states if s['backfill_cursor']==2)
        self.assertEqual(persisted['gaps'][0]['uid'],'2')
        # Recreate the worker from only the API's durable JSON status.
        old=dict(first);old['gaps_json']=__import__('json').dumps(old.pop('gaps'))
        imap.values.append(5);api.receipts=[]
        with patch.object(worker.time,'time',return_value=1400):
            recovered=worker.collect_folder(imap,api,self.account,self.folder,old)
        self.assertEqual([r['source']['uid'] for r in api.receipts],['5','2'])
        self.assertFalse(api.receipts[0]['source']['historical']);self.assertTrue(api.receipts[1]['source']['historical'])
        self.assertEqual(recovered['state'],'ok');self.assertEqual(recovered['gaps'],[])
    def test_unpersisted_gap_stops_scan_and_uidvalidity_change_retains_old_failure(self):
        api=API();imap=IMAP([1,2,3]);reader=worker.read_original;call=api.call
        def refuse(path,body=None):
            if path.endswith('/source-status') and body.get('gaps'):raise ValueError('gap_write_failed')
            return call(path,body)
        api.call=refuse
        def missing(client,uid):
            if uid==2:raise RuntimeError('source_original_unavailable')
            return reader(client,uid)
        with patch.object(worker,'read_original',side_effect=missing):
            with self.assertRaisesRegex(ValueError,'gap_write_failed'):worker.collect_folder(imap,api,self.account,self.folder)
        self.assertEqual([r['source']['uid'] for r in api.receipts],['1'])
        api=API();imap=IMAP([1]);imap.validity=b'43'
        old={'validity':'42','last_uid':3,'backfill_cursor':3,'backfill_until':3,'gaps':[{'uid':'2','validity':'42','historical':True,'retry_after':0}]}
        state=worker.collect_folder(imap,api,self.account,self.folder,old)
        self.assertEqual(state['state'],'error');self.assertEqual(state['gaps'],old['gaps'])
        self.assertEqual([r['source']['validity'] for r in api.receipts],['43'])

class ScheduledCollectorTests(unittest.TestCase):
    inbox={'name':'INBOX','kind':'inbox'}
    archive={'name':'Archive','kind':'archive'}

    def setUp(self):
        self.account={'id':'one','imap':{'host':'imap.example.test','port':993,
                      'user':'fixture','password_env':'MAIL_PASSWORD','folders':[self.inbox,self.archive]}}
        self.config={'mode':'personal','accounts':[self.account]}
        self.state={'account':'one','folder':'INBOX','validity':'42',
                    'last_uid':2,'backfill_cursor':0,'backfill_until':2}
        self.now=10_000

    def stamp(self,offset=0):
        return datetime.datetime.fromtimestamp(self.now+offset,datetime.timezone.utc).isoformat()

    def test_inbox_reads_new_only_then_background_keeps_unseen_new_uids_for_foreground(self):
        imap=IMAP([1,2,3])
        api=API()
        fast=worker.collect_folder(imap,api,self.account,self.inbox,self.state,phase='incoming')
        self.assertEqual([x['source']['uid'] for x in api.receipts],['3'])
        self.assertFalse(fast['new_pending'])
        self.assertEqual(fast['backfill_cursor'],0)
        imap.values.append(4)
        slow=worker.collect_folder(imap,api,self.account,self.inbox,fast,audit=True,phase='history')
        self.assertEqual([x['source']['uid'] for x in api.receipts],['3','1','2'])
        self.assertEqual(slow['last_uid'],3)
        worker.collect_folder(imap,api,self.account,self.inbox,slow,phase='incoming')
        self.assertFalse(api.receipts[-1]['source']['historical'])
        self.assertEqual(api.receipts[-1]['source']['uid'],'4')

    def test_failed_new_original_stays_a_live_gap_when_history_audits_it(self):
        imap=IMAP([3])
        api=API()
        with patch.object(worker,'read_original',side_effect=RuntimeError('source_original_unavailable')):
            fast=worker.collect_folder(imap,api,self.account,self.inbox,{**self.state,'backfill_cursor':2},phase='incoming')
        self.assertTrue(fast['new_pending'])
        self.assertFalse(fast['gaps'][0]['historical'])
        fast['gaps'][0]['retry_after']=0
        slow=worker.collect_folder(imap,api,self.account,self.inbox,fast,audit=True,phase='history')
        self.assertEqual(api.receipts,[])
        self.assertEqual(slow['gaps'],fast['gaps'])
        worker.collect_folder(imap,api,self.account,self.inbox,slow,phase='incoming')
        self.assertFalse(api.receipts[-1]['source']['historical'])

    def test_inventory_and_coverage_have_their_own_cadence(self):
        snapshot={'inventories':[{'checked_at':self.stamp(),'folders_json':'[]'}],
                  'sources':[{**self.state,'backfill_cursor':2,'checked_at':self.stamp()},
                             {'folder':'Archive','checked_at':self.stamp()}],
                  'audits':[{'folder':'INBOX','checked_at':self.stamp(-1000),'missing_json':'[]'},
                            {'folder':'Archive','checked_at':self.stamp(),'missing_json':'[]'}]}
        self.assertIsNone(worker.background_work(self.config,self.account,snapshot,0,self.now))
        snapshot['sources'][1]['checked_at']=self.stamp(-181)
        self.assertEqual(worker.background_work(self.config,self.account,snapshot,0,self.now),
                         ('folder',self.archive,False))
        snapshot['audits'][0]['checked_at']=self.stamp(-1805)
        self.assertEqual(worker.background_work(self.config,self.account,snapshot,0,self.now),
                         ('folder',self.inbox,True))
        snapshot['inventories'][0]['checked_at']=self.stamp(-601)
        self.assertEqual(worker.background_work(self.config,self.account,snapshot,0,self.now),
                         ('inventory',None,False))

    def test_restart_preserves_provider_cooldown_for_both_lanes(self):
        outer=self
        class Snapshot:
            def call(self,path,body=None):
                outer.assertEqual(path,'/internal/product/status?account=one')
                return {'sources':[], 'polls':[{'checked_at':outer.stamp(-60),'error':'source_imap_quota'}]}
        def connect(*args,**kwargs):
            self.fail('cooldown opened a connection')
        context=(self.config,{},Snapshot(),connect)
        with patch.object(worker.time,'time',return_value=self.now):
            for kind in ('incoming','background'):
                result=worker.scheduled_source_pass(context,self.account,kind,0,lambda event:None)
                self.assertEqual(result,{'state':'cooldown','retry':840})

    def test_original_failure_stops_after_four_attempts_and_accepts_exact_proof(self):
        api=API()
        imap=IMAP([3,4])
        state={**self.state,'backfill_cursor':2}
        read=worker.read_original
        attempts=[]
        def unavailable(client,uid,**kwargs):
            if uid==3:
                attempts.append(uid)
                raise RuntimeError('source_original_unavailable')
            return read(client,uid,**kwargs)
        def scan(now,phase='incoming',audit=False):
            saved={**state,'gaps_json':json.dumps(state.get('gaps',[]))}
            saved.pop('gaps',None)
            with patch.object(worker.time,'time',return_value=now):
                return worker.collect_folder(imap,api,self.account,self.inbox,saved,phase=phase,audit=audit)
        with patch.object(worker,'read_original',side_effect=unavailable):
            state=scan(self.now)
            self.assertEqual([4],imap.fetched)
            for attempt,delay in enumerate(worker.ORIGINAL_RETRY_DELAYS,1):
                due=state['gaps'][0]['retry_after']
                state=scan(due-1)
                self.assertEqual(attempt,len(attempts))
                self.assertEqual(delay,due-(self.now+sum(worker.ORIGINAL_RETRY_DELAYS[:attempt-1])))
                state=scan(due)
            state=scan(self.now+86400,phase='history',audit=True)
            self.assertEqual([3]*4,attempts)
            self.assertEqual(worker.PAUSED_RETRY_AT,state['gaps'][0]['retry_after'])
            api.known=['3','4']
            state=scan(self.now+86400,phase='history',audit=True)
        self.assertEqual([],state['gaps'])
        self.assertEqual([4],imap.fetched)

    def test_oversized_original_skips_body_and_byte_budget_leaves_next_uid_unread(self):
        api=API()
        imap=IMAP([3,4,5])
        imap.sizes[3]=worker.ORIGINAL_LIMIT+1
        first=worker.collect_folder(imap,api,self.account,self.inbox,self.state,phase='incoming',
                                    byte_budget=len(imap.raw))
        self.assertEqual([4],imap.fetched)
        self.assertEqual(4,first['last_uid'])
        self.assertTrue(first['new_pending'])
        self.assertEqual('size',first['gaps'][0]['reason'])
        self.assertEqual(worker.PAUSED_RETRY_AT,first['gaps'][0]['retry_after'])
        latest=worker.collect_folder(imap,api,self.account,self.inbox,first,phase='incoming',
                                     byte_budget=len(imap.raw))
        self.assertEqual([4,5],imap.fetched)
        self.assertEqual(5,latest['last_uid'])

    def test_retired_ingest_stops_batch_and_resumes_from_exact_receipt(self):
        api=API()
        imap=IMAP([3,4])
        invoke=api.call
        def retired(path,body=None):
            if path.endswith('/ingest'):
                raise urllib.error.HTTPError('http://archive.test/internal/product/ingest',410,'gone',{},None)
            return invoke(path,body)
        api.call=retired
        with self.assertRaises(worker.ArchiveUnavailable):
            worker.collect_folder(imap,api,self.account,self.inbox,self.state,phase='incoming')
        self.assertEqual([3],imap.fetched)
        state=api.states[-1]
        self.assertEqual(2,state['last_uid'])
        self.assertEqual('archive',state['gaps'][0]['reason'])
        api.call=invoke
        api.known=['3']
        state=worker.collect_folder(imap,api,self.account,self.inbox,state,phase='incoming')
        self.assertEqual([3,4],imap.fetched)
        self.assertEqual(4,state['last_uid'])
        self.assertEqual([],state['gaps'])

    def test_directory_failure_and_held_coverage_do_not_run_on_short_intervals(self):
        snapshot={
            'inventories':[{'checked_at':self.stamp(),'folders_json':'[]'}],
            'sources':[{**self.state,'backfill_cursor':2,'checked_at':self.stamp(),
                         'gaps_json':json.dumps([{'uid':'1','validity':'42','historical':True,
                                                  'retry_after':worker.PAUSED_RETRY_AT,'membership_checked_at':1000}])},
                        {'folder':'Archive','checked_at':self.stamp(-600)}],
            'audits':[{'folder':'INBOX','checked_at':self.stamp(-950),'missing_json':'["1"]'},
                       {'folder':'Archive','checked_at':self.stamp(-600),'error':'source_folder_unavailable'}],
        }
        self.assertIsNone(worker.background_work(self.config,self.account,snapshot,0,self.now))
        snapshot['audits'][1]['checked_at']=self.stamp(-901)
        self.assertEqual(('folder',self.archive,True),worker.background_work(self.config,self.account,snapshot,0,self.now))

    def test_paused_original_gets_a_single_early_membership_check(self):
        gap={'uid':'2','validity':'42','historical':True,'retry_after':worker.PAUSED_RETRY_AT}
        status={**self.state,'backfill_cursor':2,'gaps_json':json.dumps([gap]),'checked_at':self.stamp()}
        snapshot={'inventories':[{'checked_at':self.stamp(),'folders_json':'[]'}],
                  'sources':[status,{'folder':'Archive','checked_at':self.stamp()}],
                  'audits':[{'folder':'INBOX','checked_at':self.stamp(-61),'missing_json':'[]'},
                            {'folder':'Archive','checked_at':self.stamp(),'missing_json':'[]'}]}
        self.assertEqual(('folder',self.inbox,True),worker.background_work(self.config,self.account,snapshot,0,self.now))
        status['gaps_json']=json.dumps([{**gap,'membership_checked_at':self.now*1000}])
        self.assertIsNone(worker.background_work(self.config,self.account,snapshot,0,self.now))

    def test_search_only_uid_keeps_its_record_and_reopens_when_present(self):
        api=API()
        imap=IMAP([1,2])
        held={'validity':'42','historical':True,'retry_after':worker.PAUSED_RETRY_AT,
              'attempts':4,'reason':'original'}
        previous={**self.state,'backfill_cursor':2,'gaps':[{**held,'uid':'2'},{**held,'uid':'3'}]}
        self.assertEqual(imap.values,[1,2])  # SEARCH returns the stale UID.
        call=api.call
        live={'1'}
        def verified(path,body=None):
            if path.endswith('/source-coverage'):
                checks=body.get('index_checks',[])
                return {'missing':list((live-{'1'})-{r['source']['uid'] for r in api.receipts}),
                        'membership':{'checked_at':self.now*1000,
                                      'present':[x['uid'] for x in checks if x['uid'] in live],
                                      'index_only':[x['uid'] for x in checks if x['indexed'] and x['uid'] not in live],
                                      'absent':[x['uid'] for x in checks if not x['indexed'] and x['uid'] not in live]}}
            return call(path,body)
        api.call=verified
        first=worker.collect_folder(imap,api,self.account,self.inbox,previous,audit=True,phase='history')
        self.assertEqual([],imap.fetched)
        self.assertEqual('ok',first['state'])
        self.assertEqual(4,first['gaps'][0]['attempts'])
        self.assertEqual(self.now*1000,first['gaps'][0]['index_only_at'])
        self.assertEqual(self.now*1000,first['gaps'][1]['source_absent_at'])
        live.update(('2','3'))
        imap.values.append(3)
        recovered=worker.collect_folder(imap,api,self.account,self.inbox,first,audit=True,phase='history')
        self.assertEqual([2,3],imap.fetched)
        self.assertEqual([],recovered['gaps'])
        self.assertTrue(api.receipts[0]['source']['historical'])

    def test_shared_archive_cooldown_uses_one_bodyless_probe_before_new_work(self):
        class Clock:
            now=1
            done=False
            def is_set(self):
                return self.done or self.now>950
            def wait(self,_):
                self.now+=1
                threading.Event().wait(.001)
        clock=Clock()
        events=[]
        class Ingest:
            def call(self,path,body=None):
                self_call=(path,body)
                events.append(('probe',clock.now,self_call))
                raise urllib.error.HTTPError('http://archive.test/internal/product/ingest',413,'fixture',{},None)
        def run_pass(context,account,kind,last_history,report):
            events.append(('work',clock.now,account['id']))
            if len(events)==1:
                return {'state':'archive_unavailable','action':'ingest','retired':True}
            clock.done=True
            return {'state':'ok'}
        other={'id':'two','imap':{'host':'another.test'}}
        context=({**self.config,'accounts':[self.account,other]}, {}, Ingest(),None)
        with patch.object(worker.time,'monotonic',side_effect=lambda:clock.now):
            worker.run_scheduled(lambda:context,clock,workers=1,report=lambda event:None,run_pass=run_pass)
        self.assertEqual(['work','probe','work'],[event[0] for event in events])
        self.assertGreaterEqual(events[1][1]-events[0][1],900)
        self.assertEqual(('/internal/product/ingest',{}),events[1][2])

    def test_slow_account_cannot_stop_others_or_overlap_its_own_pass(self):
        stop=threading.Event()
        started=threading.Event()
        release=threading.Event()
        peers=threading.Event()
        seen=[]
        def run_pass(context,account,kind,last_history,report):
            seen.append((account['id'],kind))
            if account['id']=='one':
                started.set()
                release.wait(5)
            elif kind=='incoming':
                peers.set()
            return {'state':'ok'}
        accounts=[self.account,{'id':'two','imap':{'host':'imap.example.test'}}]
        context=({**self.config,'accounts':accounts},{},None,None)
        daemon=threading.Thread(target=worker.run_scheduled,
              args=(lambda:context,stop),kwargs={'interval':30,'report':lambda event:None,'run_pass':run_pass})
        daemon.start()
        try:
            self.assertTrue(started.wait(3))
            self.assertTrue(peers.wait(3))
            self.assertEqual([kind for account,kind in seen if account=='one'],['incoming'])
        finally:
            stop.set()
            release.set()
            daemon.join(5)
        self.assertFalse(daemon.is_alive())


if __name__=='__main__':unittest.main()
