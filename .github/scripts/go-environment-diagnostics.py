#!/usr/bin/env python3
"""Observe pidfd capabilities using only a newly created, isolated child."""
import errno
import json
import os
from pathlib import Path
import signal
import subprocess
import sys


def read(path):
    try:
        return Path(path).read_text().strip()
    except OSError as error:
        return f"unavailable: {error.errno}"


def observe():
    status = read('/proc/self/status')
    result = {
        'kernel': list(os.uname()),
        'pidNamespace': os.readlink('/proc/self/ns/pid'),
        'security': [line for line in status.splitlines()
                     if line.startswith(('Seccomp:', 'Seccomp_filters:', 'NoNewPrivs:'))],
        'compatible': False,
        'probes': [],
    }
    # setsid before exec makes this child its own process-group leader.
    child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'],
                             start_new_session=True)
    fd = None
    try:
        fd = os.pidfd_open(child.pid)
        for flags in (0, 4):
            try:
                signal.pidfd_send_signal(fd, 0, None, flags)
                result['probes'].append({'flags': flags, 'signal': 0, 'return': 0, 'errno': 0})
            except OSError as error:
                result['probes'].append({'flags': flags, 'signal': 0, 'return': -1,
                                         'errno': error.errno, 'name': errno.errorcode.get(error.errno)})
        result['compatible'] = all(probe['return'] == 0 for probe in result['probes'])
    except (OSError, AttributeError) as error:
        result['unavailable'] = str(error)
    finally:
        child.terminate()
        child.wait(timeout=5)
        if fd is not None:
            os.close(fd)
    result['childReaped'] = child.returncode is not None
    return result


if __name__ == '__main__':
    print(json.dumps(observe()))
