"""Bounded folder discovery and UID coverage; never fetches message bodies."""
import base64,re

def decode_folder(value):
 def decode(match):
  token=match.group(1)
  if not token:return '&'
  raw=token.replace(',','/');return base64.b64decode(raw+'='*((4-len(raw)%4)%4),validate=True).decode('utf-16-be')
 return re.sub(r'&([A-Za-z0-9+,]*)-',decode,value)

def discover(client,settings):
 status,listing=client.list()
 if status!='OK' or listing is None:raise RuntimeError('source_inventory_unavailable')
 configured={f['name']:f for f in settings['folders']};rows=[]
 for row in listing:
  if not isinstance(row,bytes):raise RuntimeError('source_inventory_invalid')
  match=re.fullmatch(rb'\(([^)]*)\)\s+(?:"(?:[^"\\]|\\.)*"|NIL)\s+(.+)',row)
  if not match:raise RuntimeError('source_inventory_invalid')
  flags=match[1].decode('ascii').lower().split();wire=match[2].decode('ascii')
  if wire.startswith('"') and wire.endswith('"'):wire=wire[1:-1].replace('\\"','"').replace('\\\\','\\')
  if '\\noselect' in flags:continue
  name=decode_folder(wire)
  if name in configured:rows.append(dict(configured[name]))
  elif settings.get('discovery')=='all':rows.append({'name':name,'kind':'junk' if '\\junk' in flags or name.lower() in ['junk','spam','垃圾邮件'] else 'archive'})
 if len({f['name'] for f in rows})!=len(rows):raise RuntimeError('source_inventory_ambiguous')
 # Keep configured-but-missing folders visible as failures in collection.
 return rows+[dict(f) for n,f in configured.items() if n not in {x['name'] for x in rows}]

def all_uids(client):
 status,parts=client.uid('SEARCH',None,'ALL')
 if status!='OK' or not parts or not isinstance(parts[0],bytes):raise RuntimeError('source_inventory_unavailable')
 tokens=b' '.join(parts).split()
 if any(not x.isdigit() for x in tokens) or len(set(tokens))!=len(tokens):raise RuntimeError('source_inventory_invalid')
 return sorted(int(x) for x in tokens)


def coverage_inventory(client,counts):
 """Check SEARCH membership against the selected folder without reading originals."""
 if not counts or not isinstance(counts[-1],bytes) or not counts[-1].isdigit():
  raise RuntimeError('source_inventory_unverified')
 selected=counts[-1]
 count=int(selected)
 indexed=all_uids(client)

 def stable():
  latest=getattr(client,'untagged_responses',{}).get('EXISTS') or counts
  return latest[-1]==selected

 if not stable():
  raise RuntimeError('source_inventory_unverified')
 if len(indexed)==count:
  return count,indexed,indexed
 # Some SEARCH indexes retain UIDs after the visible message is gone.
 if not count:
  return count,indexed,[]
 status,parts=client.uid('FETCH','1:*','(UID)')
 actual={}
 for item in parts or []:
  if item is None:
   continue
  row=re.fullmatch(rb'([1-9]\d*) \(UID ([1-9]\d*)\)',item) if isinstance(item,bytes) else None
  if not row or int(row[1]) in actual:
   raise RuntimeError('source_inventory_unverified')
  actual[int(row[1])]=int(row[2])
 if (status!='OK' or not stable() or len(actual)!=count or min(actual)!=1 or max(actual)!=count
     or len(set(actual.values()))!=count):
  raise RuntimeError('source_inventory_unverified')
 return count,indexed,sorted(actual.values())
