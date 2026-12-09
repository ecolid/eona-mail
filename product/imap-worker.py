#!/usr/bin/env python3
"""Portable read-only IMAP ingestion. All Mail writes go through typed API routes."""
import argparse,base64,imaplib,json,os,pathlib,re,ssl,urllib.error,urllib.request,urllib.parse,importlib.util,tempfile,time,email.utils,datetime
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from itertools import islice
secret_spec=importlib.util.spec_from_file_location('mail_secret_files',pathlib.Path(__file__).with_name('secret-files.py'));secret_files=importlib.util.module_from_spec(secret_spec);secret_spec.loader.exec_module(secret_files)
spec=importlib.util.spec_from_file_location("mail_imap_protocol",pathlib.Path(__file__).with_name("imap-protocol.py"));protocol=importlib.util.module_from_spec(spec);spec.loader.exec_module(protocol)
inventory_spec=importlib.util.spec_from_file_location('mail_source_inventory',pathlib.Path(__file__).with_name('source-inventory.py'));inventory=importlib.util.module_from_spec(inventory_spec);inventory_spec.loader.exec_module(inventory)
gmail_spec=importlib.util.spec_from_file_location('mail_gmail_metadata',pathlib.Path(__file__).with_name('gmail.py'));gmail=importlib.util.module_from_spec(gmail_spec);gmail_spec.loader.exec_module(gmail)

raw_spec=importlib.util.spec_from_file_location('mail_original_reader',pathlib.Path(__file__).parent/'sync/sent.py');original_reader=importlib.util.module_from_spec(raw_spec);raw_spec.loader.exec_module(original_reader)

ORIGINAL_LIMIT = 50 * 1024 * 1024  # product/store.mjs accepts at most 50 MiB
TURN_BYTE_BUDGET = 64 * 1024 * 1024
ORIGINAL_RETRY_DELAYS = (5 * 60, 30 * 60, 2 * 60 * 60)
PAUSED_RETRY_AT = 253402300799  # Also holds the UID on rollback to older readers.
ARCHIVE_RETRY_DELAYS = (60, 5 * 60, 15 * 60, 60 * 60)


class OriginalTooLarge(RuntimeError):
    pass


class TurnBudgetUsed(RuntimeError):
    pass


class ArchiveUnavailable(RuntimeError):
    def __init__(self,action,error):
        super().__init__('source_archive_unavailable')
        self.action=action
        self.retired=isinstance(error,urllib.error.HTTPError) and error.code in (401,403,404,410)
        if isinstance(error,urllib.error.HTTPError):
            error.close()


def archive_unavailable(error):
    if isinstance(error,urllib.error.HTTPError):
        return error.code in (401,403,404,408,410,425,429) or error.code>=500
    return isinstance(error,(OSError,urllib.error.URLError))


def rejected_original(error):
    if error.code in (400,413,422):
        return True
    if error.code==409 and error.fp:
        try:
            reason=json.loads(error.read(512)).get('error')
        except (OSError,AttributeError,ValueError):
            return False
        return reason in ('product_raw_size_invalid','product_source_identity_changed',
                          'product_source_uid_invalid','product_source_date_unavailable')
    return False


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
        timeout=90 if path in ('/internal/product/ingest','/internal/product/source-coverage') else 10
        with urllib.request.build_opener(NoRedirect).open(request,timeout=timeout) as response:return json.load(response)

def uids(client,start,end='*'):
    status,values=client.uid('search',None,'UID',f'{start}:{end}')
    if status!='OK':raise ValueError('source_search_failed')
    return sorted({int(x) for x in (values[0] or b'').split() if int(x)>=start and (end=='*' or int(x)<=end)})

def read_original(client,uid,gmail_metadata=False,*,remaining_bytes=None):
    if remaining_bytes is not None:
        if remaining_bytes<=0:
            raise TurnBudgetUsed()
        status,parts=client.uid('fetch',str(uid),'(UID RFC822.SIZE)')
        protocol.check_fetch_quota(status,parts)
        metadata=b' '.join(p for p in parts or [] if isinstance(p,bytes))
        size=re.search(rb'\bRFC822\.SIZE\s+(\d+)',metadata)
        identity=re.search(rb'\bUID\s+(\d+)',metadata)
        if status!='OK' or not size or not identity or int(identity[1])!=uid:
            raise RuntimeError('source_original_unavailable')
        declared=int(size[1])
        if declared>ORIGINAL_LIMIT:
            raise OriginalTooLarge()
        if declared>remaining_bytes:
            raise TurnBudgetUsed()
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
                path=original_reader.fetch_raw(client,uid,directory,limit=ORIGINAL_LIMIT,
                                               check_fetch=protocol.check_fetch_quota);raw=path.read_bytes()
        except RuntimeError as error:
            if str(error)=='sent_original_too_large':raise OriginalTooLarge() from error
            if str(error) not in ['sent_body_incomplete','sent_literal_incomplete','sent_body_changed','sent_size_missing']:raise
            raise RuntimeError('source_original_unavailable') from error
        flags_status,flags_parts=client.uid('fetch',str(uid),'('+attributes+')')
        header=b' '.join(p for p in flags_parts or [] if isinstance(p,bytes))
        if flags_status!='OK':raise ValueError('source_flags_failed')
    else:raise ValueError('source_fetch_ambiguous')
    if not raw:raise RuntimeError('source_original_unavailable')
    if len(raw)>ORIGINAL_LIMIT:raise OriginalTooLarge()
    if not re.search(rb'\bUID\s+'+str(uid).encode()+rb'\b',header):raise ValueError('source_uid_mismatch')
    return header,raw


def reconcile_gap_membership(gaps,membership):
    """Keep membership evidence and reopen a retired UID if it becomes live."""
    if not membership:
        # A successful inventory without a complete membership proof leaves
        # the gap intact. Let the next ordinary audit retry the metadata.
        checked_at=int(time.time()*1000)
        for gap in gaps:
            if gap['retry_after']==PAUSED_RETRY_AT:
                gap['membership_checked_at']=checked_at
        return
    present=set(membership['present'])
    index_only=set(membership['index_only'])
    absent=set(membership['absent'])
    checked_at=membership['checked_at']
    for gap in gaps:
        gap['membership_checked_at']=checked_at
        if gap['uid'] in index_only:
            gap.pop('source_absent_at',None)
            gap.setdefault('index_only_at',checked_at)
            gap['retry_after']=PAUSED_RETRY_AT
        elif gap['uid'] in present:
            index_proof=gap.pop('index_only_at',None)
            absence_proof=gap.pop('source_absent_at',None)
            if index_proof or absence_proof:
                gap['retry_after']=0
                gap.pop('attempts',None)
                gap.pop('reason',None)
        elif gap['historical'] and gap['retry_after']==PAUSED_RETRY_AT and gap['uid'] in absent and not gap.get('index_only_at'):
            gap.setdefault('source_absent_at',checked_at)


def gap_needs_original(gap):
    return not (gap.get('index_only_at') or gap.get('source_absent_at'))


def collect_folder(client,api,account,folder,previous=None,limit=100,audit=False,*,phase='all',byte_budget=None):
    if phase not in ('all','incoming','history'):
        raise ValueError('source_phase_invalid')
    incoming=phase!='history'
    history=phase!='incoming'
    old=previous or {}
    gaps=json.loads(old.get('gaps_json','[]')) if 'gaps' not in old else [dict(g) for g in old['gaps']]
    state={'account':account['id'],'folder':folder['name'],'validity':old.get('validity',''),'last_uid':old.get('last_uid',0),'backfill_cursor':old.get('backfill_cursor',0),'backfill_until':old.get('backfill_until',0),'state':'error','gaps':gaps}
    new_uids=[]
    def save():
        unresolved=any(map(gap_needs_original,state['gaps']))
        state['state']='error' if unresolved else 'backfilling' if state['backfill_cursor']<state['backfill_until'] else 'ok'
        api.call('/internal/product/source-status',state)
    def incoming_result():
        pending=any(uid>state['last_uid'] for uid in new_uids) or any(
            gap['validity']==state['validity'] and not gap['historical'] and gap_needs_original(gap)
            for gap in state['gaps'])
        return {**state,'new_pending':pending}
    try:
        status,counts=client.select('"'+protocol.modified_utf7(folder['name']).replace('\\','\\\\').replace('"','\\"')+'"',readonly=True)
        if status!='OK':raise ValueError('source_folder_unavailable')
        exists=counts[0] if counts and isinstance(counts[0],bytes) and counts[0].isdigit() else None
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
        active_gaps={int(gap['uid']):gap for gap in state['gaps'] if gap['validity']==validity}
        coverage_uids=inventory.all_uids(client) if audit else None
        def coverage(check_membership=False):
            body={'account':account['id'],'folder':folder['name'],'wire_folder':protocol.modified_utf7(folder['name']),
                  'validity':validity,'uids':[str(uid) for uid in coverage_uids]}
            if check_membership and active_gaps and exists is not None:
                indexed=set(coverage_uids)
                body['index_checks']=[{'uid':str(uid),'indexed':uid in indexed} for uid in active_gaps]
                body['selected_count']=int(exists)
            return api.call('/internal/product/source-coverage',body)
        observed=coverage(check_membership=True) if audit else {'missing':[]}
        if audit:
            reconcile_gap_membership(active_gaps.values(),observed.get('membership'))
        missing=observed['missing']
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
        def settled(uid):
            gap=active_gaps.pop(uid,None)
            if gap is not None:
                state['gaps'].remove(gap)
        def defer(uid,historical,reason,permanent=False):
            gap=active_gaps.get(uid)
            if gap is None:
                if len(state['gaps'])>=1000:raise ValueError('source_gap_capacity')
                gap={'uid':str(uid),'validity':validity,'historical':historical}
                state['gaps'].append(gap)
                active_gaps[uid]=gap
            attempts=gap.get('attempts',0)+1
            paused=permanent or attempts>len(ORIGINAL_RETRY_DELAYS)
            if paused and gap.get('retry_after')!=PAUSED_RETRY_AT:
                gap.pop('membership_checked_at',None)
            gap.update(attempts=attempts,reason=reason,retry_after=PAUSED_RETRY_AT if paused
                       else int(time.time())+ORIGINAL_RETRY_DELAYS[attempts-1])

        def receive(uid,historical):
            nonlocal byte_budget
            attempted.add(uid)
            gmail_args=(True,) if account.get('imap',{}).get('provider')=='gmail' else ()
            budget={} if byte_budget is None else {'remaining_bytes':byte_budget}
            try:header,raw=read_original(client,uid,*gmail_args,**budget)
            except OriginalTooLarge:
                defer(uid,historical,'size',permanent=True)
                return False
            except (OSError,imaplib.IMAP4.abort):
                defer(uid,historical,'original')
                save()
                raise
            except RuntimeError as error:
                if str(error)!='source_original_unavailable':raise
                defer(uid,historical,'original')
                return False
            except ValueError as error:
                if str(error) not in ('source_fetch_failed','source_fetch_ambiguous','source_uid_mismatch','source_flags_failed'):
                    raise
                defer(uid,historical,'original')
                return False
            if byte_budget is not None:
                byte_budget-=len(raw)
            date=re.search(rb'\bINTERNALDATE\s+"([^"]+)"',header)
            try:
                internal_date=email.utils.parsedate_to_datetime(date[1].decode('ascii')).astimezone(datetime.timezone.utc).isoformat() if date else None
            except (ValueError,OverflowError):
                defer(uid,historical,'original')
                return False
            source={'account':account['id'],'folder':folder['name'],'validity':validity,'uid':str(uid),'kind':folder['kind'],'historical':historical,'seen':b'\\Seen' in header,'internal_date':internal_date}
            if account.get('imap',{}).get('provider')=='gmail':source['gmail']=gmail.metadata(header,inventory.decode_folder)
            if len(raw)<20:
                defer(uid,historical,'size',permanent=True)
                return False
            try:
                api.call('/internal/product/ingest',{'raw_base64':base64.b64encode(raw).decode(),'source':source})
            except ArchiveUnavailable:
                defer(uid,historical,'archive')
                save()  # Hold the exact UID before aborting the rest of a failed batch.
                raise
            except urllib.error.HTTPError as error:
                if rejected_original(error):
                    error.close()
                    defer(uid,historical,'archive',permanent=True)
                    return False
                # The API uses 409 for unresolved ingest failures, including
                # storage and receipt errors. Stop this turn after one write.
                if archive_unavailable(error) or error.code==409:
                    defer(uid,historical,'archive')
                    save()
                    raise ArchiveUnavailable('ingest',error) from error
                raise
            settled(uid)
            return True
        for historical,items in groups:
            completed=handled(items)
            for uid in items:
                if str(uid) in completed:
                    settled(uid)
                    received=True
                elif uid in active_gaps and active_gaps[uid]['retry_after']>time.time():
                    received=False  # A previous archive failure may precede this cursor.
                else:
                    received=receive(uid,historical)
                state['backfill_cursor' if historical else 'last_uid']=uid
                if not received:save()  # Gap and scan cursor commit atomically before continuing.
        # A full UID set is cheap; only missing originals are fetched. This also
        # finds interior gaps behind a previously completed high-water cursor.
        interior=(int(x) for x in missing if int(x)<=state['last_uid']
                  and int(x) not in attempted and int(x) not in active_gaps)
        for uid in islice(interior,limit):
            if not receive(uid,True):save()
        # New arrivals and historical progress cannot be starved by a broken old UID.
        retry=sorted((g for g in state['gaps'] if g['validity']==validity
                      and g['retry_after']<=time.time() and int(g['uid']) not in attempted
                      and (history if g['historical'] else incoming)),
                     key=lambda g:g['retry_after'])[:5]
        completed=handled([int(g['uid']) for g in retry])
        for gap in retry:
            if gap['uid'] in completed:settled(int(gap['uid']))
            elif not receive(int(gap['uid']),gap['historical']):save()
        if audit:
            held=[uid for uid,gap in active_gaps.items() if gap['retry_after']>time.time()]
            for start in range(0,len(held),100):
                for uid in handled(held[start:start+100]):
                    settled(int(uid))
        if history and state['backfill_cursor']<state['backfill_until'] and not uids(client,state['backfill_cursor']+1,state['backfill_until']):state['backfill_cursor']=state['backfill_until']
        save()
        if audit:coverage()
        if phase=='incoming':
            return incoming_result()
        return state
    except TurnBudgetUsed:
        save()
        return incoming_result() if phase=='incoming' else state
    except ArchiveUnavailable:
        raise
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
                except ArchiveUnavailable:
                    raise
                except protocol.SourceQuotaError:
                    api.call('/internal/product/source-coverage',{'account':account['id'],'folder':folder['name'],'error':protocol.SOURCE_QUOTA_ERROR})
                    results.append({'account':account['id'],'folder':folder['name'],'state':'error','error':protocol.SOURCE_QUOTA_ERROR})
                    break
                except Exception:
                    api.call('/internal/product/source-coverage',{'account':account['id'],'folder':folder['name'],'error':'source_folder_unavailable'})
                    results.append({'account':account['id'],'folder':folder['name'],'state':'error'})
        except ArchiveUnavailable:
            raise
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
AUDIT_RETRY_INTERVAL = 15 * 60
BACKGROUND_INTERVAL = 60
BACKGROUND_LIMIT = 10
INCOMING_LIMIT = 20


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
        unavailable=bool(audit.get('error'))
        gaps=[gap for gap in json.loads(state.get('gaps_json','[]')) if gap['validity']==state.get('validity')]
        unavailable_uids={g['uid'] for g in gaps if g['retry_after']>now or (inbox and not g['historical'])}
        if unavailable or any(uid not in unavailable_uids for uid in json.loads(audit.get('missing_json','[]'))):
            interval=AUDIT_RETRY_INTERVAL
        audit_due=source_timestamp(audit)+interval
        if not unavailable and any(g['retry_after']==PAUSED_RETRY_AT and not g.get('membership_checked_at') for g in gaps):
            # Once at the retry ceiling, check UID membership using coverage
            # soon. The result costs no additional original download.
            audit_due=min(audit_due,source_timestamp(audit)+BACKGROUND_INTERVAL)
        if mirrored or unavailable:
            work_due=audit_due
        elif not inbox:
            work_due=min(audit_due,source_timestamp(state)+OTHER_FOLDER_INTERVAL)
        else:
            backfill=state.get('backfill_cursor',0)<state.get('backfill_until',0)
            historical_gap=any(g['historical'] and g['retry_after']<=now for g in gaps)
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
            try:
                return self.api.call(path,body)
            except (OSError,urllib.error.URLError) as error:
                if not archive_unavailable(error):
                    raise
                raise ArchiveUnavailable(action,error) from error


def archive_result(error):
    return {'state':'archive_unavailable','action':error.action,'retired':error.retired}


def probe_ingest(api):
    # The existing authenticated endpoint rejects missing bodies before parsing
    # or archiving anything. This is only used while recovering from an error.
    try:
        api.call('/internal/product/ingest',{})
    except urllib.error.HTTPError as error:
        if error.code==413:
            error.close()
            return
        raise ArchiveUnavailable('ingest',error) from error
    except OSError as error:
        raise ArchiveUnavailable('ingest',error) from error
    raise ArchiveUnavailable('ingest',None)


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
    try:
        snapshot=api.call('/internal/product/status?'+urllib.parse.urlencode({'account':key}))
    except ArchiveUnavailable as error:
        return archive_result(error)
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
                result=collect_folder(client,api,account,folder,old,limit=INCOMING_LIMIT,
                                      phase='incoming',byte_budget=TURN_BYTE_BUDGET)
                error='source_new_pending' if result['new_pending'] else ''
                api.call('/internal/product/source-poll',{'account':key,'folder':folder['name'],'error':error})
                return {'state':'pending' if error else 'ok'}
        elif workspace_owned_folder(config,account,folder):
            with source_phase(report,key,'coverage',folder):
                audit_workspace_folder(client,api,account,folder)
        else:
            with source_phase(report,key,'coverage' if audit else 'folder',folder):
                phase='history' if folder['kind']=='inbox' else 'all'
                collect_folder(client,api,account,folder,old,limit=BACKGROUND_LIMIT,audit=audit,
                               phase=phase,byte_budget=TURN_BYTE_BUDGET)
        return {'state':'ok','history':bool(folder and folder['kind']=='inbox')}
    except ArchiveUnavailable as error:
        return archive_result(error)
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
    archive_failed=0
    archive_retry_at=0
    archive_blocked_at=0
    archive_action=''

    def run(context,account,kind,last_history,probe):
        if probe=='ingest':
            try:
                probe_ingest(context[2])
            except ArchiveUnavailable as error:
                return archive_result(error)
        return run_pass(context,account,kind,last_history,report)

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
                except ArchiveUnavailable as error:
                    result=archive_result(error)
                except Exception as error:
                    result={'state':'error'}
                    report({'event':'mail_source_phase','account':key,'phase':kind,'outcome':type(error).__name__})
                if result.get('history'):
                    last_history[key]=time.time()
                state=result['state']
                if state!='idle':
                    report({'event':'mail_source_pass','account':key,'kind':kind,'state':state,
                            'seconds':round(now-started,3)})
                if state=='archive_unavailable':
                    if started>=archive_blocked_at:
                        archive_failed+=1
                        archive_action=result['action']
                        archive_blocked_at=now
                        delay=ARCHIVE_RETRY_DELAYS[min(archive_failed,len(ARCHIVE_RETRY_DELAYS))-1]
                        if result['retired']:
                            delay=max(delay,15*60)
                        archive_retry_at=now+delay
                        report({'event':'mail_source_archive_retry','action':archive_action,'retry_seconds':delay})
                elif archive_failed and started>=archive_retry_at:
                    archive_failed=0
                    archive_action=''
                if state=='cooldown':
                    due=now+max(1,result['retry'])
                    inbox_due[key]=background_due[key]=due
                elif kind=='incoming':
                    failed[key]=failed[key]+1 if state=='error' else 0
                    retry=min(interval*2**min(failed[key],5),900) if failed[key] else interval
                    inbox_due[key]=max(now+1,started+retry)
                    if failed[key]:
                        background_due[key]=max(background_due.get(key,0),inbox_due[key])
                else:
                    background_due[key]=now+BACKGROUND_INTERVAL
            probe=archive_action if archive_failed else ''
            if context and len(in_flight)<workers and (not probe or (now>=archive_retry_at and not in_flight)):
                accounts=[a for a in context[0]['accounts'] if a.get('imap')]
                hosts=Counter(value[3] for value in in_flight.values())
                background_busy=any(value[1]=='background' for value in in_flight.values())
                for kind,dues in [('incoming',inbox_due),('background',background_due)]:
                    if kind=='background' and background_busy:
                        break
                    for account in sorted(accounts,key=lambda a:dues.get(a['id'],0)):
                        key=account['id']
                        host=account['imap']['host'].lower()
                        if key in in_flight or dues.get(key,0)>now or hosts[host]>=SOURCE_HOST_WORKERS or (kind=='background' and failed[key]):
                            continue
                        if len(in_flight)>=(1 if probe else workers):
                            break
                        future=pool.submit(run,context,account,kind,last_history.get(key,0),probe)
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
