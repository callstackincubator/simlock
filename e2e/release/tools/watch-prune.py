"""Seeds old events in a running daemon's history and watches the hourly prune take them:
watch-prune.py <history.db> <url> <events>.

Asks <url> every 200 ms. Prints the slowest answer while nothing was pruned, the slowest while the
old events went, and how many are left. Ends when all are gone, or after 70 minutes.
"""

import sqlite3
import sys
import time
import urllib.error
import urllib.request

path, url, count = sys.argv[1], sys.argv[2], int(sys.argv[3])
DAY = 86_400_000
OLD = int(time.time() * 1000) - 8 * DAY
INSERT = "INSERT INTO events (id, timestamp, seq, size, envelope) VALUES (?, ?, ?, ?, ?)"


def ask():
    begin = time.monotonic()
    try:
        urllib.request.urlopen(url, timeout=30).read()
    except urllib.error.HTTPError:
        pass  # why: a refusal is an answer too
    return time.monotonic() - begin


database = sqlite3.connect(path, timeout=10, isolation_level=None)
envelope = database.execute("SELECT envelope FROM events LIMIT 1").fetchone()[0]
for first in range(0, count, 1000):
    rows = [
        (f"seeded-{n}", OLD + n, n, len(envelope), envelope)
        for n in range(first, min(first + 1000, count))
    ]
    database.execute("BEGIN IMMEDIATE")
    database.executemany(INSERT, rows)
    database.execute("COMMIT")
    time.sleep(0.02)
print(f"seeded {count} events 8 days old", flush=True)

left = count
slowest = {"before": 0.0, "during": 0.0}
failures = 0
started = time.monotonic()
began = None
looked = 0.0
while left > 0 and time.monotonic() - started < 70 * 60:
    try:
        took = ask()
    except OSError as error:
        failures += 1
        took = 0.0
        print(f"no answer: {error}", flush=True)
    now = time.monotonic()
    if now - looked >= 1:
        looked = now
        left = database.execute(
            "SELECT COUNT(*) FROM events WHERE timestamp < ?", (OLD + count,)
        ).fetchone()[0]
        if left < count and began is None:
            began = now
            print(f"prune began {(now - started) / 60:.1f} min after the seed", flush=True)
    phase = "before" if began is None else "during"
    slowest[phase] = max(slowest[phase], took)
    time.sleep(0.2)
print(f"left {left} of {count}; no answer {failures} times")
print(f"slowest answer: {slowest['before'] * 1000:.0f} ms before the prune, {slowest['during'] * 1000:.0f} ms during it")
if began is not None:
    print(f"the prune took {time.monotonic() - began:.0f} s")
sys.exit(0 if left == 0 and failures == 0 else 1)
