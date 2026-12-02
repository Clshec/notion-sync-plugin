import hashlib
import hmac
import json
import tempfile
import threading
import unittest
from pathlib import Path
from uuid import uuid4
from relay.server import Inbox, Relay, signed

class RelayTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = str(Path(self.tmp.name)/"events.sqlite")
        self.scope = [str(uuid4()) for _ in range(3)]
        self.secret = "test-webhook-secret"
        self.inbox = Inbox(self.path)
        self.relay = Relay(self.inbox,self.secret,"x"*32,*self.scope)
        self.event = dict(zip(("workspace_id","integration_id","subscription_id"),self.scope))
        self.event.update(id=str(uuid4()),entity={"id":str(uuid4())},type="page.properties_updated")
    def send(self, event=None):
        raw=json.dumps(self.event if event is None else event).encode()
        sig="sha256="+hmac.new(self.secret.encode(),raw,hashlib.sha256).hexdigest()
        return self.relay.accept(raw,sig)
    def test_signature(self):
        self.assertEqual(401,self.relay.accept(json.dumps(self.event).encode(),"sha256=wrong"))
        self.assertEqual([],self.inbox.after(0))
    def test_scope(self):
        self.assertEqual(403,self.send({**self.event,"workspace_id":str(uuid4())}))
    def test_retry_deduplication_and_persistence(self):
        self.assertEqual(204,self.send())
        self.assertEqual(204,self.send())
        rows=Inbox(self.path).after(0)
        self.assertEqual(1,len(rows))
        self.assertEqual(self.event["entity"]["id"],rows[0]["entity_id"])
        self.assertEqual([],self.inbox.after(rows[0]["seq"]))
    def test_two_clients_replay_independently(self):
        self.send()
        self.send({**self.event,"id":str(uuid4())})
        rows=self.inbox.after(0)
        self.assertEqual(2,len(rows))
        self.assertEqual(rows[1:],self.inbox.after(rows[0]["seq"]))
        self.assertEqual(rows,self.inbox.after(0))
    def test_ignored_event(self):
        self.assertEqual(204,self.send({**self.event,"type":"comment.created"}))
        self.assertEqual([],self.inbox.after(0))
    def test_wait_and_wake(self):
        result=[]
        t=threading.Thread(target=lambda: result.extend(self.inbox.wait(0,2)))
        t.start()
        self.send()
        t.join(3)
        self.assertEqual(1,len(result))
    def test_idle(self):
        self.assertEqual([],self.inbox.wait(0,0.01))
    def test_bad_payload(self):
        self.assertEqual(400,self.send({**self.event,"entity":{}}))
if __name__=="__main__":
    unittest.main()
