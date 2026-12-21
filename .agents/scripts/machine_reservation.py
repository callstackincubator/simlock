"""One device reservation across worktrees. slow-e2e.sh owns the CLI.

Serialize transitions and cleanup on a stable sibling file. A runner holds
the directory, never the transition lock, while it runs. The pid file also
keeps checkouts with the original slow-lane script out of an active run.
"""

import contextlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time

LEASE_SECONDS = 2 * 60 * 60


def refused(message):
    print(message, file=sys.stderr)
    sys.exit(75)


def alive(pid):
    try:
        if int(pid) <= 1:
            return False
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        return True
    except (OSError, ValueError, OverflowError):
        return False


def read(path, default=""):
    try:
        return Path(path).read_text(encoding="utf-8", errors="replace").strip()
    except FileNotFoundError:
        return default


class Reservation:
    def __init__(self, path):
        self.path = Path(path)
        self.beat = self.path / "heartbeat"

    @contextlib.contextmanager
    def transition(self):
        # why: deleting the mutex on unlock would allow two callers to lock different inodes.
        with open(str(self.path) + ".guard", "a+b") as guard:
            if os.name == "nt":
                import msvcrt
                guard.seek(0)
                msvcrt.locking(guard.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl
                fcntl.flock(guard, fcntl.LOCK_EX)
            yield

    def current(self):
        if not self.path.exists():
            return None
        pid = read(self.path / "pid")
        info = json.loads(read(self.path / "owner.json", "{}"))
        if info.get("purpose") in ("release", "debug"):
            # why: a multi-call session has no stable shell pid. Only the owner renews it.
            if time.time() - self.beat.stat().st_mtime >= LEASE_SECONDS:
                return None
        elif not pid:
            if time.time() - self.path.stat().st_mtime >= 60:
                return None
            pid = "starting"
        elif not alive(pid):
            return None
        return dict(info, pid=pid, log=read(self.path / "log"), root=read(self.path / "root"))

    def describe(self, info):
        if not info.get("purpose"):
            return "legacy slow lane"
        return (f"{info['purpose']} owner {info['owner']}, started {info['started']}, "
                f"heartbeat {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(self.beat.stat().st_mtime))}")

    def acquire(self, purpose, owner, root, pid=None, log=""):
        with self.transition():
            current = self.current()
            if current:
                refused(f"busy: slow lane running as pid {current['pid']} from {current['root']}, "
                        f"log {current['log']} ({self.describe(current)})")
            if self.path.exists():
                shutil.rmtree(self.path)
            self.path.mkdir(mode=0o700)
            try:
                token = secrets.token_hex(16)
                info = dict(token=token, purpose=purpose, owner=owner,
                            started=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
                (self.path / "root").write_text(root)
                (self.path / "log").write_text(log)
                self.beat.touch()
                (self.path / "owner.json").write_text(json.dumps(info))
                if not pid:
                    # why: older worktrees only recognize a live PID. This sentinel never renews a lease.
                    pid = subprocess.Popen(
                        [sys.executable, "-B", __file__, str(self.path)],
                        start_new_session=True, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    ).pid
                self.set_pid(pid)
                return token
            except BaseException:
                shutil.rmtree(self.path, ignore_errors=True)
                raise

    def set_pid(self, pid):
        tmp = self.path / "pid.new"
        tmp.write_text(str(pid))
        tmp.replace(self.path / "pid")

    def require(self, token, force=False):
        info = self.current()
        if not info or not (token and (info.get("token") == token or (force and token == "--force"))):
            refused("busy: no matching live reservation, check status")
        return info

    def renew(self, token):
        with self.transition():
            self.require(token)
            self.beat.touch()

    def release(self, token, starter_pid=None):
        with self.transition():
            info = self.require(token, force=starter_pid is None)
            if (info.get("purpose", "lane") == "lane") != (starter_pid is not None):
                refused("busy: use stop for a lane and release for a manual reservation")
            # why: the shell's exit trap may run after the detached runner has taken over.
            if starter_pid and info["pid"] != starter_pid:
                return
            shutil.rmtree(self.path)

    def watch(self):
        while True:
            with self.transition():
                if read(self.path / "pid") != str(os.getpid()):
                    return
                if not self.current():
                    shutil.rmtree(self.path)
                    return
            time.sleep(10)


if __name__ == "__main__":
    Reservation(sys.argv[1]).watch()
