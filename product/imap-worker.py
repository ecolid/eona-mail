#!/usr/bin/env python3
"""Portable read-only IMAP ingestion. All Mail writes go through typed API routes."""
import argparse,base64,imaplib,json,os,pathlib,re,ssl,urllib.request,urllib.parse,importlib.util,tempfile,time,email.utils,datetime
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from itertools import islice
secret_spec=importlib.util.spec_from_file_location('mail_secret_files',pathlib.Path(__file__).with_name('secret-files.py'));secret_files=importlib.util.module_from_spec(secret_spec);secret_spec.loader.exec_module(secret_files)
spec=importlib.util.spec_from_file_location("mail_imap_protocol",pathlib.Path(__file__).with_name("imap-protocol.py"));protocol=importlib.util.module_from_spec(spec);spec.loader.exec_module(protocol)
inventory_spec=importlib.util.spec_from_file_location('mail_source_inventory',pathlib.Path(__file__).with_name('source-inventory.py'));inventory=importlib.util.module_from_spec(inventory_spec);inventory_spec.loader.exec_module(inventory)
gmail_spec=importlib.util.spec_from_file_location('mail_gmail_metadata',pathlib.Path(__file__).with_name('gmail.py'));gmail=importlib.util.module_from_spec(gmail_spec);gmail_spec.loader.exec_module(gmail)

raw_spec=importlib.util.spec_from_file_location('mail_original_reader',pathlib.Path(__file__).parent/'sync/sent.py');original_reader=importlib.util.module_from_spec(raw_spec);raw_spec.loader.exec_module(original_reader)

def secret(values, name):
    value=os.environ.get(name) or values.get(name)
    if not isinstance(value,str) or not value:raise ValueError('source_credential_missing')
    return value

class API:
    def __init__(self, config, credentials):
        self.config=config;self.token=secret(credentials,'MAIL_WORKER_TOKEN')
    def call(self,path,body=None):
        url=(self.config.get('internal_url') or self.config['origin'])+path
        data=None if body is None else json.dumps(body).encode()
        headers={'Authorization':'Bearer '+self.token,'Host':urllib.parse.urlsplit(self.config['origin']).netloc,'Content-Type':'application/json'}
        request=urllib.request.Request(url,data=data,headers=headers)
        # These destinations are administrator configuration; redirects cannot forward credentials.
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self,*args):return None
        with urllib.request.build_opener(NoRedirect).open(request,timeout=90) as response:return json.load(response)

def uids(client,start,end='*'):
    status,values=client.uid('search',None,'UID',f'{start}:{end}')
    if status!='OK':raise ValueError('source_search_failed')
    return sorted({int(x) for x in (values[0] or b'').split() if int(x)>=start and (end=='*' or int(x)<=end)})

def read_original(client,uid,gmail_metadata=False):
    attributes='UID FLAGS INTERNALDATE'+(' X-GM-MSGID X-GM-LABELS' if gmail_metadata else '')
    status,parts=client.uid('fetch',str(uid),'('+attributes+' BODY.PEEK[])')
    protocol.check_fetch_quota(status,parts)
    records=[x for x in parts or [] if isinstance(x,tuple) and len(x)==2]
    if status!='OK':raise ValueError('source_fetch_failed')
    if len(records)==1 and isinstance(records[0][1],bytes) and records[0][1]:
        header,raw=records[0]
    elif not records or (len(records)==1 and records[0][1]==b''):
        try:
            with tempfile.TemporaryDirectory(prefix='mail-source-') as directory:
                path=original_reader.fetch_raw(client,uid,directory);raw=path.read_bytes()
        except RuntimeError as error:
            if str(error) not in ['sent_body_incomplete','sent_literal_incomplete','sent_body_changed','sent_size_missing','sent_original_too_large']:raise
            raise RuntimeError('source_original_unavailable') from error
        flags_status,flags_parts=client.uid('fetch',str(uid),'('+attributes+')')
        header=b' '.join(p for p in flags_parts or [] if isinstance(p,bytes))
        if flags_status!='OK':raise ValueError('source_flags_failed')
    else:raise ValueError('source_fetch_ambiguous')
    if not raw:raise RuntimeError('source_original_unavailable')
    if not re.search(rb'\bUID\s+'+str(uid).encode()+rb'\b',header):raise ValueError('source_uid_mismatch')
    return header,raw

def collect_folder(client,api,account,folder,previous=None,limit=100,audit=False,*,phase='all'):
    if phase not in ('all','incoming','history'):
        raise ValueError('source_phase_invalid')
    incoming=phase!='history'
    history=phase!='incoming'
    old=previous or {}
    gaps=json.loads(old.get('gaps_json','[]')) if 'gaps' not in old else [dict(g) for g in old['gaps']]
    state={'account':account['id'],'folder':folder['name'],'validity':old.get('validity',''),'last_uid':old.get('last_uid',0),'backfill_cursor':old.get('backfill_cursor',0),'backfill_until':old.get('backfill_until',0),'state':'error','gaps':gaps}
    def save():
        state['state']='error' if state['gaps'] else 'backfilling' if state['backfill_cursor']<state['backfill_until'] else 'ok'
        api.call('/internal/product/source-status',state)
    try:
        status,_=client.select('"'+protocol.modified_utf7(folder['name']).replace('\\','\\\\').replace('"','\\"')+'"',readonly=True)
        if status!='OK':raise ValueError('source_folder_unavailable')
        _,values=client.response('UIDVALIDITY');validity=(values or [None])[0]
        if not validity or not validity.isdigit():raise ValueError('source_uidvalidity_missing')
        validity=validity.decode()
        if state['validity']!=validity:
            if phase=='history':
                # Only the new-mail pass establishes a new mailbox identity.
                return state
            current=uids(client,1);maximum=max(current,default=0)
            state.update(validity=validity,last_uid=maximum,backfill_cursor=0,backfill_until=maximum)
            save()  # Old-validity gaps remain unresolved, never reused as new UIDs.
        coverage_uids=inventory.all_uids(client) if audit else None
        def coverage():return api.call('/internal/product/source-coverage',{'account':account['id'],'folder':folder['name'],'wire_folder':protocol.modified_utf7(folder['name']),'validity':validity,'uids':[str(uid) for uid in coverage_uids]})
        missing=coverage()['missing'] if audit else []
        attempted=set()
        new_uids=uids(client,state['last_uid']+1) if incoming else []
        groups=[(False,new_uids[:limit])]
        if history and state['backfill_cursor']<state['backfill_until']:
            groups.append((True,uids(client,state['backfill_cursor']+1,state['backfill_until'])[:limit]))
        def handled(items):
            if not items:
                return set()
            result=api.call('/internal/product/known-copies',{'account':account['id'],'folder':folder['name'],'validity':validity,'uids':[str(x) for x in items]})
            return set(result['uids']).union(result.get('discarded',[]))
        def receive(uid,historical):
            attempted.add(uid)
            try:header,raw=read_original(client,uid,True) if account.get('imap',{}).get('provider')=='gmail' else read_original(client,uid)
            except RuntimeError as error:
                if str(error)!='source_original_unavailable':raise
                gap=next((g for g in state['gaps'] if g['uid']==str(uid) and g['validity']==validity),None)
                if gap is None:
                    if len(state['gaps'])>=1000:raise ValueError('source_gap_capacity')
                    gap={'uid':str(uid),'validity':validity,'historical':historical,'retry_after':0};state['gaps'].append(gap)
                gap['retry_after']=int(time.time())+300
                return False
            date=re.search(rb'\bINTERNALDATE\s+"([^"]+)"',header)
            internal_date=email.utils.parsedate_to_datetime(date[1].decode('ascii')).astimezone(datetime.timezone.utc).isoformat() if date else None
            source={'account':account['id'],'folder':folder['name'],'validity':validity,'uid':str(uid),'kind':folder['kind'],'historical':historical,'seen':b'\\Seen' in header,'internal_date':internal_date}
            if account.get('imap',{}).get('provider')=='gmail':source['gmail']=gmail.metadata(header,inventory.decode_folder)
            api.call('/internal/product/ingest',{'raw_base64':base64.b64encode(raw).decode(),'source':source})
            state['gaps']=[g for g in state['gaps'] if not (g['uid']==str(uid) and g['validity']==validity)]
            return True
        for historical,items in groups:
            completed=handled(items)
            for uid in items:
                received=str(uid) in completed or receive(uid,historical)
                state['backfill_cursor' if historical else 'last_uid']=uid
                if not received:save()  # Gap and scan cursor commit atomically before continuing.
        # A full UID set is cheap; only missing originals are fetched. This also
        # finds interior gaps behind a previously completed high-water cursor.
        interior=(int(x) for x in missing if int(x)<=state['last_uid'] and int(x) not in attempted)
        for uid in islice(interior,limit):
            gap=next((g for g in state['gaps'] if g['uid']==str(uid) and g['validity']==validity),None)
            if gap and (gap['retry_after']>time.time() or not gap['historical']):
                continue
            if not receive(uid,True):save()
        # New arrivals and historical progress cannot be starved by a broken old UID.
        retry=sorted((g for g in state['gaps'] if g['validity']==validity
                      and g['retry_after']<=time.time() and (history if g['historical'] else incoming)),
                     key=lambda g:g['retry_after'])[:5]
        completed=handled([int(g['uid']) for g in retry])
        for gap in retry:
            if gap['uid'] in completed:state['gaps']=[g for g in state['gaps'] if g is not gap]
            else:receive(int(gap['uid']),gap['historical'])
        if history and state['backfill_cursor']<state['backfill_until'] and not uids(client,state['backfill_cursor']+1,state['backfill_until']):state['backfill_cursor']=state['backfill_until']
        save()
        if audit:coverage()
        if phase=='incoming':
            pending=len(new_uids)>limit or any(g['validity']==validity and not g['historical'] for g in state['gaps'])
            return {**state,'new_pending':pending}
        return state
    except Exception as error:
        if isinstance(error,protocol.SourceQuotaError):state['error']=protocol.SOURCE_QUOTA_ERROR
        state['state']='error';api.call('/internal/product/source-status',state);raise

def workspace_owned_folder(config,account,folder):
    return (config.get('sync',{}).get('enabled')
            and account.get('sync',{}).get('enabled',True)
            and account['imap'].get('provider')!='gmail'
            and folder['kind'] in ('sent','drafts'))


def audit_workspace_folder(client,api,account,folder):
    wire=protocol.modified_utf7(folder['name'])
    status,_=client.select('"'+wire.replace('\\','\\\\').replace('"','\\"')+'"',readonly=True)
    if status!='OK':
        raise ValueError('source_folder_unavailable')
    validity=client.response('UIDVALIDITY')[1][0].decode()
    api.call('/internal/product/source-coverage',{'account':account['id'],'folder':folder['name'],
              'wire_folder':wire,'validity':validity,'uids':[str(uid) for uid in inventory.all_uids(client)]})


def run_once(config,credentials,api,connect=imaplib.IMAP4_SSL):
    if config.get('mode')!='personal':raise ValueError('demo_worker_forbidden')
    snapshot=api.call('/internal/product/status');previous={(x['account'],x['folder']):x for x in snapshot['sources']};audits={(x['account'],x['folder']):x for x in snapshot.get('audits',[])};results=[]
    cooling_accounts={row['account'] for row in previous.values() if protocol.source_quota_active(row.get('error'),row.get('checked_at'),time.time())}
    for account in config.get('accounts',[]):
        settings=account.get('imap')
        if not settings:continue
        if account['id'] in cooling_accounts:
            results.append({'account':account['id'],'state':'error','error':protocol.SOURCE_QUOTA_ERROR})
            continue
        client=None
        try:
            client=connect(settings['host'],settings['port'],ssl_context=ssl.create_default_context(),timeout=30)
            client.login(settings['user'],secret(credentials,settings['password_env']));protocol.identify(client)
            folders=inventory.discover(client,settings)
            api.call('/internal/product/source-inventory',{'account':account['id'],'state':'connected','folders':folders})
            for folder in folders:
                old_audit=audits.get((account['id'],folder['name']))
                try:last_audit=datetime.datetime.fromisoformat(old_audit['checked_at'].replace('Z','+00:00')).timestamp() if old_audit else 0
                except (ValueError,KeyError):last_audit=0
                audit=time.time()-last_audit>=240
                try:
                    if workspace_owned_folder(config,account,folder):
                        if audit:
                            audit_workspace_folder(client,api,account,folder)
                        continue
                    state=collect_folder(client,api,account,folder,previous.get((account['id'],folder['name'])),audit=audit);results.append({'account':account['id'],'folder':folder['name'],'state':state['state']})
                except protocol.SourceQuotaError:
                    api.call('/internal/product/source-coverage',{'account':account['id'],'folder':folder['name'],'error':protocol.SOURCE_QUOTA_ERROR})
                    results.append({'account':account['id'],'folder':folder['name'],'state':'error','error':protocol.SOURCE_QUOTA_ERROR})
                    break
                except Exception:
                    api.call('/internal/product/source-coverage',{'account':account['id'],'folder':folder['name'],'error':'source_folder_unavailable'})
                    results.append({'account':account['id'],'folder':folder['name'],'state':'error'})
        except Exception:
            api.call('/internal/product/source-inventory',{'account':account['id'],'state':'error','folders':[]})
            for folder in settings['folders']:
                if workspace_owned_folder(config,account,folder):continue
                old=previous.get((account['id'],folder['name']),{})
                state={'account':account['id'],'folder':folder['name'],'validity':old.get('validity',''),'last_uid':old.get('last_uid',0),'backfill_cursor':old.get('backfill_cursor',0),'backfill_until':old.get('backfill_until',0),'state':'error','gaps':old.get('gaps',json.loads(old.get('gaps_json','[]')))}
                api.call('/internal/product/source-status',state)
            results.append({'account':account['id'],'state':'error'})
        finally:
            if client:
                try:client.logout()
                except Exception:pass
    return results

# Work is admitted by account. Each account has one cursor writer, while an
# idle account does not wait for the slowest mailbox in the previous batch.
SOURCE_WORKERS = 4
SOURCE_HOST_WORKERS = 2
INVENTORY_INTERVAL = 10 * 60
OTHER_FOLDER_INTERVAL = 3 * 60
INBOX_AUDIT_INTERVAL = 30 * 60
OTHER_AUDIT_INTERVAL = 60 * 60
HISTORY_INTERVAL = 15 * 60
AUDIT_RETRY_INTERVAL = 5 * 60
BACKGROUND_INTERVAL = 60
BACKGROUND_LIMIT = 10


def source_timestamp(row):
    try:
        return datetime.datetime.fromisoformat(row['checked_at'].replace('Z','+00:00')).timestamp()
    except (KeyError, TypeError, ValueError):
        return 0


def source_folders(account,snapshot):
    authorities={f['name']:f for f in account['imap']['folders']}
    if account['imap'].get('discovery')=='all' and snapshot.get('inventories'):
        saved=json.loads(snapshot['inventories'][0]['folders_json'])
        for folder in saved:
            authorities.setdefault(folder['name'],folder)
    return list(authorities.values())


def background_work(config,account,snapshot,last_history,now):
    inventory_row=next(iter(snapshot['inventories']),{})
    discovery=source_timestamp(inventory_row)+INVENTORY_INTERVAL
    if discovery<=now:
        return ('inventory',None,False)
    choices=[]
    statuses={row['folder']:row for row in snapshot['sources']}
    audits={row['folder']:row for row in snapshot['audits']}
    for folder in source_folders(account,snapshot):
        name=folder['name']
        state=statuses.get(name,{})
        audit=audits.get(name,{})
        inbox=folder['kind']=='inbox'
        mirrored=workspace_owned_folder(config,account,folder)
        interval=INBOX_AUDIT_INTERVAL if inbox else OTHER_AUDIT_INTERVAL
        if audit.get('error') or json.loads(audit.get('missing_json','[]')):
            interval=AUDIT_RETRY_INTERVAL
        audit_due=source_timestamp(audit)+interval
        if mirrored:
            work_due=audit_due
        elif not inbox:
            work_due=min(audit_due,source_timestamp(state)+OTHER_FOLDER_INTERVAL)
        else:
            backfill=state.get('backfill_cursor',0)<state.get('backfill_until',0)
            historical_gap=any(g['historical'] and g['validity']==state.get('validity')
                               and g['retry_after']<=now for g in json.loads(state.get('gaps_json','[]')))
            history_interval=BACKGROUND_INTERVAL if backfill else HISTORY_INTERVAL
            work_due=min(audit_due,last_history+history_interval) if backfill or historical_gap else audit_due
        if work_due<=now:
            choices.append((work_due,name,folder,audit_due<=now))
    if not choices:
        return None
    _,_,folder,audit=min(choices,key=lambda choice:(choice[0],choice[1]))
    return ('folder',folder,audit)


@contextmanager
def source_phase(report,account,phase,folder=None):
    start=time.monotonic()
    outcome='ok'
    try:
        yield
    except Exception as error:
        outcome=protocol.SOURCE_QUOTA_ERROR if isinstance(error,protocol.SourceQuotaError) else type(error).__name__
        raise
    finally:
        duration=round(time.monotonic()-start,3)
        if outcome!='ok' or duration>=5:
            event={'event':'mail_source_phase','account':account,'phase':phase,
                   'seconds':duration,'outcome':outcome}
            if folder:
                event['kind']=folder['kind']
            report(event)


class ScheduledAPI:
    def __init__(self,api,account,report):
        self.api=api
        self.account=account
        self.report=report

    def call(self,path,body=None):
        action=path.split('?',1)[0].rsplit('/',1)[-1]
        with source_phase(self.report,self.account,'archive_'+action):
            return self.api.call(path,body)


def scheduled_source_pass(context,account,kind,last_history,report):
    config,credentials,api,connect=context
    key=account['id']
    settings=account['imap']
    api=ScheduledAPI(api,key,report)
    inboxes=[folder for folder in settings['folders'] if folder['kind']=='inbox']
    if len(inboxes)!=1:
        if kind=='background':
            return {'state':'idle'}
        result=run_once({**config,'accounts':[account]},credentials,api,connect=connect)
        return {'state':'error' if any(row['state']=='error' for row in result) else 'ok'}
    snapshot=api.call('/internal/product/status?'+urllib.parse.urlencode({'account':key}))
    now=time.time()
    cooling=[source_timestamp(row)+protocol.SOURCE_QUOTA_RETRY_SECONDS
             for row in snapshot['sources']+snapshot['polls']
             if protocol.source_quota_active(row.get('error'),row.get('checked_at'),now)]
    if cooling:
        return {'state':'cooldown','retry':max(cooling)-now}
    inbox=inboxes[0]
    work=background_work(config,account,snapshot,last_history,now) if kind=='background' else None
    if kind=='background' and work is None:
        return {'state':'idle'}
    task,folder,audit=work if work else ('incoming',inbox,False)
    old=next((row for row in snapshot['sources'] if folder and row['folder']==folder['name']),None)
    client=None
    try:
        with source_phase(report,key,'connect'):
            client=connect(settings['host'],settings['port'],ssl_context=ssl.create_default_context(),timeout=30)
            client.login(settings['user'],secret(credentials,settings['password_env']))
            protocol.identify(client)
        if task=='inventory':
            with source_phase(report,key,task):
                found=inventory.discover(client,settings)
                api.call('/internal/product/source-inventory',{'account':key,'state':'connected','folders':found,'scheduled':True})
        elif task=='incoming':
            with source_phase(report,key,task,folder):
                result=collect_folder(client,api,account,folder,old,phase='incoming')
                error='source_new_pending' if result['new_pending'] else ''
                api.call('/internal/product/source-poll',{'account':key,'folder':folder['name'],'error':error})
                return {'state':'pending' if error else 'ok'}
        elif workspace_owned_folder(config,account,folder):
            with source_phase(report,key,'coverage',folder):
                audit_workspace_folder(client,api,account,folder)
        else:
            with source_phase(report,key,'coverage' if audit else 'folder',folder):
                phase='history' if folder['kind']=='inbox' else 'all'
                collect_folder(client,api,account,folder,old,limit=BACKGROUND_LIMIT,audit=audit,phase=phase)
        return {'state':'ok','history':bool(folder and folder['kind']=='inbox')}
    except protocol.SourceQuotaError:
        api.call('/internal/product/source-poll',{'account':key,'folder':inbox['name'],'error':protocol.SOURCE_QUOTA_ERROR})
        return {'state':'cooldown','retry':protocol.SOURCE_QUOTA_RETRY_SECONDS}
    except Exception:
        if task=='incoming':
            api.call('/internal/product/source-poll',{'account':key,'folder':inbox['name'],'error':'source_inbox_unavailable'})
        elif task=='inventory':
            api.call('/internal/product/source-inventory',{'account':key,'state':'error','folders':[],'scheduled':True})
        else:
            api.call('/internal/product/source-coverage',{'account':key,'folder':folder['name'],'error':'source_folder_unavailable'})
        return {'state':'error','history':bool(folder and folder['kind']=='inbox' and kind=='background')}
    finally:
        if client:
            try:
                with source_phase(report,key,'logout'):
                    client.logout()
            except Exception:
                pass


def run_scheduled(load_context,stop,interval=30,workers=SOURCE_WORKERS,report=print,run_pass=scheduled_source_pass):
    """Run scheduled source work without an all-account completion barrier."""
    if workers<1:
        raise ValueError('source_workers_invalid')
    in_flight={}
    inbox_due={}
    background_due={}
    last_history={}
    failed=Counter()
    context=None
    reload_at=0
    with ThreadPoolExecutor(max_workers=workers,thread_name_prefix='mail-source') as pool:
        while not stop.is_set():
            now=time.monotonic()
            if now>=reload_at:
                try:
                    context=load_context()
                    if context[0].get('mode')!='personal':
                        raise ValueError('demo_worker_forbidden')
                except Exception as error:
                    context=None
                    report({'event':'mail_source_scheduler','outcome':type(error).__name__})
                reload_at=now+interval
            for key,(future,kind,started,host) in list(in_flight.items()):
                if not future.done():
                    continue
                del in_flight[key]
                try:
                    result=future.result()
                except Exception as error:
                    result={'state':'error'}
                    report({'event':'mail_source_phase','account':key,'phase':kind,'outcome':type(error).__name__})
                if result.get('history'):
                    last_history[key]=time.time()
                state=result['state']
                if state!='idle':
                    report({'event':'mail_source_pass','account':key,'kind':kind,'state':state,
                            'seconds':round(now-started,3)})
                if state=='cooldown':
                    due=now+max(1,result['retry'])
                    inbox_due[key]=background_due[key]=due
                elif kind=='incoming':
                    failed[key]=failed[key]+1 if state=='error' else 0
                    retry=min(interval*2**min(failed[key],3),240) if failed[key] else interval
                    inbox_due[key]=max(now+1,started+retry)
                else:
                    background_due[key]=now+BACKGROUND_INTERVAL
            if context and len(in_flight)<workers:
                accounts=[a for a in context[0]['accounts'] if a.get('imap')]
                hosts=Counter(value[3] for value in in_flight.values())
                background_busy=any(value[1]=='background' for value in in_flight.values())
                for kind,dues in [('incoming',inbox_due),('background',background_due)]:
                    if kind=='background' and background_busy:
                        break
                    for account in sorted(accounts,key=lambda a:dues.get(a['id'],0)):
                        key=account['id']
                        host=account['imap']['host'].lower()
                        if key in in_flight or dues.get(key,0)>now or hosts[host]>=SOURCE_HOST_WORKERS:
                            continue
                        if len(in_flight)>=workers:
                            break
                        future=pool.submit(run_pass,context,account,kind,last_history.get(key,0),report)
                        in_flight[key]=(future,kind,now,host)
                        hosts[host]+=1
                        if kind=='background':
                            break
            stop.wait(1)


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--config',required=True);args=parser.parse_args()
    file=pathlib.Path(args.config).resolve();config=json.loads(file.read_text())
    credentials=secret_files.load(config,file.parent)
    results=run_once(config,credentials,API(config,credentials))
    print(json.dumps({'sources':results}));return int(any(x['state']=='error' for x in results))
if __name__=='__main__':
    try:raise SystemExit(main())
    except Exception:print(json.dumps({'error':'source_worker_failed'}));raise SystemExit(1)
