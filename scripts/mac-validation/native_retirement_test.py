"""Real Linux fd locks/fork/wait/publication; Darwin and permissions are mocks."""
import fcntl
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import native_failure_test as fixture

h = fixture.h


class RetirementPublication(unittest.TestCase):
    def case(self, directory):
        f = fixture.IndependentRecovery()
        parent = Path(directory)
        root, kernel, request = f.case(parent)
        return f, parent, root, kernel, request

    def crash_at(self, root, request, phase):
        original = h.publish
        def publish(*args, **kwargs):
            original(*args, **kwargs)
            if args[1] == 'retiring.json' and args[2]['phase'] == phase:
                os._exit(31)
        pid = os.fork()
        if pid == 0:
            with patch.object(h, 'publish', publish):
                h.takeover(request)
            os._exit(32)
        waited, status = os.waitpid(pid, 0)
        self.assertEqual(waited, pid)
        self.assertEqual(os.waitstatus_to_exitcode(status), 31)
        self.assertEqual(h.n.read_json(root/'retiring.json')['phase'], phase)

    def test_reserved_owner_exit_can_recover_before_original_deadline(self):
        with tempfile.TemporaryDirectory() as directory:
            f, parent, root, kernel, request = self.case(directory)
            with f.context(parent, kernel):
                self.crash_at(root, request, 'reserved')
                stop = h.n.read_json(root/'stop.json')
                value = h.takeover(request)
                self.assertTrue(value['processes']['processes_clear'])
                self.assertEqual(h.n.read_json(root/'stop.json'), stop)
                self.assertEqual(h.n.read_json(root/'retiring.json')['phase'], 'complete')
                self.assertEqual(len(kernel.sent), 5)  # Four controls plus owned task.

    def test_running_or_unknown_claim_is_never_repeated(self):
        for phase in ['running', 'legacy', 'wrong-stop']:
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as directory:
                f, parent, root, kernel, request = self.case(directory)
                with f.context(parent, kernel):
                    self.crash_at(root, request, 'running')
                    if phase != 'running':
                        claim = h.n.read_json(root/'retiring.json')
                        if phase == 'legacy':
                            claim = {'binding': claim['binding']}
                        else:
                            claim['stop']['at'] -= 1
                        (root/'retiring.json').write_text(json.dumps(claim))
                    with self.assertRaises((RuntimeError, KeyError)):
                        h.takeover(request)
                    self.assertFalse((root/'retirement.json').exists())
                    self.assertEqual(kernel.sent, [])

    def test_active_actor_lock_blocks_duplicate_actor_and_readers(self):
        with tempfile.TemporaryDirectory() as directory:
            f, parent, root, kernel, request = self.case(directory)
            with f.context(parent, kernel):
                helper = h.Helper(root)
                helper.stop(request['stop'])
                ready, announce = os.pipe()
                release, resume = os.pipe()
                pid = os.fork()
                if pid == 0:
                    os.close(ready); os.close(resume)
                    fd = os.open(root/'retirement.lock', os.O_CREAT | os.O_RDWR, 0o600)
                    fcntl.flock(fd, fcntl.LOCK_EX)
                    os.write(announce, b'1'); os.read(release, 1)
                    os.close(fd); os._exit(0)
                os.close(announce); os.close(release)
                try:
                    self.assertEqual(os.read(ready, 1), b'1')
                    self.assertFalse(h.claim_retirement(helper, True))
                    with self.assertRaises(BlockingIOError):
                        with h.client.retirement_record(root, helper.binding):
                            self.fail('reader passed an active actor')
                    self.assertEqual(kernel.sent, [])
                finally:
                    os.write(resume, b'1'); os.close(resume); os.close(ready)
                    self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), 0)

    def test_publication_permissions_write_or_rename_failure_never_exposes_success(self):
        for fault in ['chmod', 'write', 'rename']:
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as directory:
                f, parent, root, kernel, request = self.case(directory)
                with f.context(parent, kernel):
                    target, name = (h.os, 'chmod') if fault == 'chmod' else (h.n, 'create_record') if fault == 'write' else (h.os, 'replace')
                    original = getattr(target, name)
                    def fail(*args, **kwargs):
                        path = args[1] if fault == 'rename' else args[0]
                        if Path(path).name.startswith('retirement.json'):
                            self.assertFalse((root/'retirement.json').exists())
                            raise OSError('controlled publication failure')
                        return original(*args, **kwargs)
                    with patch.object(target, name, fail):
                        with self.assertRaises(OSError):
                            h.takeover(request)
                    self.assertFalse((root/'retirement.json').exists())
                    self.assertTrue((root/'recovery-failed.json').exists())
                    sent = len(kernel.sent)
                    with self.assertRaisesRegex(RuntimeError, 'RECOVERY_FROZEN'):
                        h.takeover(request)
                    self.assertEqual(len(kernel.sent), sent)

    def test_publication_stays_locked_until_final_permissions_and_all_readbacks_reject_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            f, parent, root, kernel, request = self.case(directory)
            with f.context(parent, kernel):
                original = h.publish
                reads = []
                def publish(*args, **kwargs):
                    original(*args, **kwargs)
                    if args[1] in ['retiring.json', 'retirement.json']:
                        with self.assertRaises(BlockingIOError):
                            with h.client.retirement_record(root, request['stop']['binding']):
                                self.fail('partial publication visible')
                        reads.append(args[1])
                with patch.object(h, 'publish', publish):
                    h.takeover(request)
                self.assertEqual(reads, ['retiring.json']*3+['retirement.json'])
                config = {'retirement': str(root/'retirement.json'), 'binding': request['stop']['binding']}
                self.assertEqual(h.client.retired(config, {'operation': 'inventory'}), [])
                h.n.create_record(root/'recovery-failed.json', {'binding': config['binding']})
                for operation in ['inventory', 'retirement', 'revoke', 'destroy', 'observer', 'snapshot', 'retire', 'poll', 'read', 'fault']:
                    with self.subTest(operation=operation), self.assertRaisesRegex(RuntimeError, 'RECOVERY_FROZEN'):
                        h.client.retired(config, {'operation': operation})

    def test_incomplete_or_changed_completion_is_rejected(self):
        for fault in ['phase', 'digest', 'mode', 'worker']:
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as directory:
                f, parent, root, kernel, request = self.case(directory)
                with f.context(parent, kernel):
                    h.takeover(request)
                    claim = h.n.read_json(root/'retiring.json')
                    if fault == 'phase': claim['phase'] = 'running'
                    if fault == 'digest': claim['record_digest'] = 'f'*64
                    if fault == 'worker': claim['worker']['token'][7] += 1
                    if fault == 'mode': os.chmod(root/'retirement.json', 0o600)
                    (root/'retiring.json').write_text(json.dumps(claim))
                    with self.assertRaisesRegex(RuntimeError, 'RETIREMENT_INCOMPLETE'):
                        h.client.retired({'retirement':str(root/'retirement.json'),'binding':request['stop']['binding']}, {'operation':'inventory'})

    def test_failure_inserted_during_read_is_rejected_on_final_check(self):
        with tempfile.TemporaryDirectory() as directory:
            f, parent, root, kernel, request = self.case(directory)
            with f.context(parent, kernel):
                h.takeover(request)
                with self.assertRaisesRegex(RuntimeError, 'RECOVERY_FROZEN'):
                    with h.client.retirement_record(root, request['stop']['binding']):
                        h.n.create_record(root/'recovery-failed.json', {'binding':request['stop']['binding']})


if __name__ == '__main__':
    unittest.main()
