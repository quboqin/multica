"""Failure convergence; synthetic kernel facts, never Darwin/site evidence."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('h', Path(__file__).with_name('native-helper.py'))
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)

class FailureConvergence(unittest.TestCase):
    def test_worker_failure_is_preserved_without_crashing_service(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('executed.json', 'stop.json'):
                (root/name).write_text('{}')
            subject = h.Helper.__new__(h.Helper)
            subject.root, subject.readonly, subject.worker = root, False, 123
            subject.binding, subject.plan, subject.clock = 'a'*64, {}, Mock()
            subject.fault = lambda: {'binding':'a'*64,'cause':'CANCELLED','at':100}
            subject.dispatch = Mock()
            with patch.object(h.n,'lease_stop'), patch.object(h.n,'fence'), patch.object(h.os,'waitpid',return_value=(123,256)):
                subject.sweep()
            self.assertIsNone(subject.worker)
            failure = json.loads((root/'worker-failure.json').read_text())
            self.assertEqual(failure['exit_code'],1)
            self.assertTrue(failure['reaped'])
            self.assertEqual(subject.fault()['at'],100)
            subject.dispatch.assert_called_once_with('retire',{})


class Kernel:
    def __init__(self):
        self.controls = {}
        self.tasks = []
        self.sent = []
    def read(self, pid):
        if pid in self.controls:
            return self.controls[pid]
        if pid == h.os.getpid():
            return process(pid,0,pid)
        return None
    def send(self, instance, sig):
        self.sent.append((instance['pid'],sig))
        self.controls.pop(instance['pid'],None)
        self.tasks = [row for row in self.tasks if row['token'] != instance['token']]
    def scan(self, _uid):
        return self.tasks[:]

def process(pid, uid, sid):
    return dict(pid=pid,uid=uid,ruid=uid,svuid=uid,gid=uid,sid=sid,pgid=pid,start=[1,0],status=2,
                token=[0,uid,0,uid,0,pid,0,1],path='/usr/bin/python3')

class IndependentRecovery(unittest.TestCase):
    def case(self, parent, age=2000):
        import hashlib,time
        now=int(time.time()*1000);issued=now-age
        token={k:'a'*64 for k in ['task_id','candidate_key','image_digest','input_digest','lease_digest']}
        token.update(generation=1,tested_sha='b'*40,tree='c'*40,command_id='install-v1',issued_at=h.n.utc(issued),expires_at=h.n.utc(issued+21600000))
        binding=hashlib.sha256(json.dumps(token,separators=(',',':')).encode()).hexdigest()
        root=parent/binding;root.mkdir()
        programs={}
        for name in ['native-helper.py','native-supervisor.py','native-client.py']:
            data=Path(h.__file__).with_name(name).read_bytes();(root/name).write_bytes(data);programs[name]=hashlib.sha256(data).hexdigest()
        plan=dict(schema=1,binding=binding,token=token,base_sha='d'*40,policy_digest='e'*64,identity_digest='f'*64,uid=61298,gid=61298,
                  baseline=[],site_digest='a'*64,source_tree=token['tree'],source_digest=token['input_digest'],go_archive_digest=h.n.GO_ARCHIVE,program_digest=programs['native-supervisor.py'])
        candidate={k:token[k] for k in ['tested_sha','tree','command_id','input_digest']};candidate.update(base_sha=plan['base_sha'],policy_digest=plan['policy_digest'])
        kernel=Kernel();kernel.controls={pid:process(pid,0,pid) for pid in [10001,10002,10003,10004]}
        records={'plan.json':plan,'runtime.json':{'isolation':{'supervisor':'a'*64,'observer':'b'*64}},
                 'access.json':{'manager':{'gid':61298}},'approval.json':{'plan_digest':h.n.digest(plan),'candidate':candidate},
                 'control.json':{'binding':binding,'heartbeat':issued,'stop':None},
                 'control-processes.json':{'processes':[kernel.controls[10001],kernel.controls[10002]]},
                 'worker-instance.json':{'binding':binding,'instance':kernel.controls[10003]},
                 'observer-instance.json':{'binding':binding,'instance':kernel.controls[10004]},
                 'session.json':{'binding':binding,'sid':77,'instance':process(77,61298,77)},
                 'executed.json':{'binding':binding},'execution-phase.json':{'binding':binding,'observer_may_exist':True}}
        for name,row in records.items(): (root/name).write_text(json.dumps(row))
        kernel.tasks=[process(77,61298,77)]
        (root/'permit').write_text('{}');(root/'writable').mkdir();(root/'writable'/'sentinel').write_text('task')
        return root,kernel,dict(token=token,stop={'binding':binding,'cause':'CANCELLED','at':now-500},programs=programs)
    def context(self, parent, kernel):
        from contextlib import ExitStack
        stack=ExitStack()
        for target,name,value in [(h.n,'PREFIX',parent),(h.n,'protected',lambda p,*a:Path(p)),(h.n,'Darwin',lambda:kernel),
                                  (h.os,'geteuid',lambda:0),(h.sys,'platform','darwin'),(h.os,'chown',lambda *a:None),
                                  (h.os,'fchown',lambda *a:None),(h.client,'protected',lambda p,*a:Path(p)),
                                  (h.subprocess,'run',Mock(return_value=Mock(returncode=0)))]:
            stack.enter_context(patch.object(target,name,value))
        return stack
    def test_missing_process_record_recovers_once_with_real_independent_child_wait(self):
        with tempfile.TemporaryDirectory() as directory:
            parent=Path(directory);root,kernel,request=self.case(parent)
            with self.context(parent,kernel):
                result=h.takeover(request)
                self.assertTrue(result['processes']['processes_clear'])
                self.assertFalse((root/'permit').exists());self.assertFalse((root/'writable').exists())
                self.assertFalse((root/'execution.json').exists()) # No invented exec/wait success.
                self.assertTrue((root/'retirement.json').exists())
                stop=h.n.read_json(root/'stop.json');sent=len(kernel.sent)
                result2=h.takeover({**request,'stop':{**request['stop'],'at':request['stop']['at']+10}})
                self.assertEqual(h.n.read_json(root/'stop.json')['at'],stop['at'])
                self.assertEqual(len(kernel.sent),sent);self.assertEqual(result2['binding'],result['binding'])
    def test_missing_instance_wrong_bytes_and_expiry_never_signal(self):
        for kind in ['control','worker','observer','bytes','expired','wrong-binding']:
            with self.subTest(kind=kind),tempfile.TemporaryDirectory() as directory:
                parent=Path(directory);root,kernel,request=self.case(parent,300000 if kind=='expired' else 2000)
                if kind in ['control','worker','observer']:
                    (root/({'control':'control-processes.json','worker':'worker-instance.json','observer':'observer-instance.json'}[kind])).unlink()
                if kind=='bytes':request['programs']['native-helper.py']='f'*64
                if kind=='wrong-binding':request['stop']['binding']='f'*64
                with self.context(parent,kernel):
                    with self.assertRaises((RuntimeError,FileNotFoundError)):
                        h.takeover(request)
                self.assertEqual(kernel.sent,[]);self.assertFalse((root/'retirement.json').exists())
    def test_unknown_task_and_retry_remain_frozen_without_extending_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            parent=Path(directory);root,kernel,request=self.case(parent)
            with self.context(parent,kernel),patch.object(h.n.Reaper,'finish',side_effect=RuntimeError('UNATTRIBUTED')):
                with self.assertRaisesRegex(RuntimeError,'UNATTRIBUTED'):h.takeover(request)
                stop=h.n.read_json(root/'stop.json')
                with self.assertRaisesRegex(RuntimeError,'RECOVERY_FROZEN'):
                    h.takeover({**request,'stop':{**request['stop'],'at':request['stop']['at']+10}})
                self.assertEqual(h.n.read_json(root/'stop.json')['at'],stop['at'])
                self.assertFalse((root/'retirement.json').exists())

if __name__ == '__main__':
    unittest.main()
