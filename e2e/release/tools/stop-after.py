"""Runs a command, signals it once, and says how it ended: stop-after.py <INT|TERM|HUP> <seconds> <command...>.

A shell's `&` starts a command with SIGINT ignored, so a test of Ctrl-C needs its own parent.
"""

import signal
import subprocess
import sys
import time

name, delay, command = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
child = subprocess.Popen(command)
try:
    code = child.wait(delay)
    print(f"ended before the signal: exit {code}")
    sys.exit(3)
except subprocess.TimeoutExpired:
    pass
sent = time.monotonic()
child.send_signal(signal.Signals[f"SIG{name}"])
try:
    code = child.wait(90)
except subprocess.TimeoutExpired:
    child.kill()
    print("still running 90 s after the signal: killed")
    sys.exit(1)
print(f"exit {code}, {time.monotonic() - sent:.1f} s after SIG{name}")
