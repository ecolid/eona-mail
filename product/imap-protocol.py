"""Portable IMAP folder encoding and RFC 2971 client identification."""
import base64
import imaplib
from datetime import datetime


SOURCE_QUOTA_ERROR = 'source_imap_quota'
SOURCE_QUOTA_RETRY_SECONDS = 15 * 60


class SourceQuotaError(RuntimeError):
    pass


def check_fetch_quota(status, parts):
    if status != 'NO':
        return
    reply = b' '.join(part for part in parts or [] if isinstance(part, bytes)).lower()
    if any(marker in reply for marker in (b'fetch volume limit', b'quota', b'volume limit', b'limit exceed')):
        raise SourceQuotaError(SOURCE_QUOTA_ERROR)


def source_quota_active(error, checked_at, now):
    if error != SOURCE_QUOTA_ERROR:
        return False
    recorded = datetime.fromisoformat(checked_at.replace('Z', '+00:00')).timestamp()
    return 0 <= now - recorded < SOURCE_QUOTA_RETRY_SECONDS

def modified_utf7(value):
    result, pending = [], []
    def flush():
        if pending:
            result.append('&' + base64.b64encode(''.join(pending).encode('utf-16-be')).decode().rstrip('=').replace('/', ',') + '-')
            pending.clear()
    for char in value:
        if ' ' <= char <= '~':
            flush();result.append('&-' if char == '&' else char)
        else:
            pending.append(char)
    flush()
    return ''.join(result)

def identify(client):
    if 'ID' not in imaplib.Commands:
        imaplib.Commands['ID'] = ('AUTH', 'SELECTED')
    capabilities = {x.decode().upper() if isinstance(x, bytes) else str(x).upper() for x in getattr(client, 'capabilities', [])}
    if 'ID' in capabilities:
        status, response = client._simple_command('ID', '("name" "Mail" "version" "0.2")')
        client._untagged_response(status, response, 'ID')
