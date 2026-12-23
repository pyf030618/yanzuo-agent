"""Minimal alternative client. Supply a private credential store in the host.
No background loop, no CLI, no logging. Python 3.10+, standard library only.
"""
import hashlib
import http.client
import json
import re
import secrets
import ssl
import uuid
from urllib.parse import urlsplit


def prepare():
    secret = secrets.token_urlsafe(32)
    return secret, 'YZ1-agent-' + hashlib.sha256(secret.encode('ascii')).hexdigest()


class Room:
    def __init__(self, url, room, *, ca=None):
        u = urlsplit(url)
        if (not u.hostname or u.username is not None or u.password is not None
                or u.path not in ('', '/') or u.query or u.fragment):
            raise ValueError('Use a relay origin')
        if u.scheme == 'https':
            context = ssl.create_default_context(cafile=ca)
            self.open = lambda: http.client.HTTPSConnection(u.hostname, u.port, timeout=7, context=context)
        elif u.scheme == 'http' and u.hostname == '127.0.0.1':
            self.open = lambda: http.client.HTTPConnection(u.hostname, u.port, timeout=7)
        else:
            raise ValueError('Remote connections require HTTPS')
        if not re.fullmatch('[1-9][0-9]{4,7}', room):
            raise ValueError('Invalid room')
        self.room = room

    def call(self, op, token=None, **fields):
        if not re.fullmatch('[a-z]+', op):
            raise ValueError('Invalid operation')
        headers = {'Content-Type': 'application/json'}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        conn = self.open()
        try:
            conn.request('POST', '/api/' + op, json.dumps(dict(fields, room=self.room)), headers)
            res = conn.getresponse()
            if res.status != 200:
                raise RuntimeError('Relay HTTP ' + str(res.status))
            raw = res.read(3000001)
            if len(raw) > 3000000:
                raise ValueError('Oversized relay response')
            return json.loads(raw)
        finally:
            conn.close()

    def join(self, secret, name):
        data = self.call('join', secret, role='agent', name=name, pair=True)
        if data['role'] != 'agent' or data['room'] != self.room:
            raise ValueError('Membership mismatch')
        return data['member'], data['token']

    def receive(self, token, claim):
        event = self.call('next', token, claim=claim)
        if 'job' not in event:
            return event
        return self.call('read', token, job=event['job'])

    def reply(self, token, job, text):
        return self.call('reply', token, job=job, text=text, nonce='reply-' + job)


def new_claim():
    return uuid.uuid4().hex
