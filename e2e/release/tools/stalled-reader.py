"""Opens a daemon's event stream, reads nothing for 75 s while events are made, then reads to the end:
stalled-reader.py <port> <token>.

Each refused lease request makes events. The token is an operator's. Exits 0 when the daemon had cut
the stream off, 1 when it was still open or no events could be made.
"""

import http.client
import json
import socket
import sys
import time

port, token = int(sys.argv[1]), sys.argv[2]
# why: the daemon cuts a stream off after 60 s with nothing sent.
STALL = 75

stream = socket.socket()
# why: a small buffer here fills at once, so the unread events wait in the daemon.
stream.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
stream.connect(("127.0.0.1", port))
stream.sendall(
    f"GET /v1/events/stream HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n".encode()
)
first = stream.recv(64).decode(errors="replace").split("\r\n")[0]
print(f"stream: {first}", flush=True)
if " 200 " not in first:
    sys.exit(2)

requests = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
body = json.dumps({"platform": "ios", "noWait": True, "label": "stalled-reader"})
made = 0
slowest = 0.0
started = time.monotonic()
while time.monotonic() - started < STALL:
    asked = time.monotonic()
    requests.request("POST", "/v1/lease-requests", body, headers)
    reply = requests.getresponse()
    text = reply.read().decode(errors="replace")
    if reply.status in (400, 401, 403):
        sys.exit(f"a request that makes no events: {reply.status} {text[:300]}")
    slowest = max(slowest, time.monotonic() - asked)
    made += 1
    # why: about 80 a second fill every socket buffer in time and do not rotate the daemon's log away.
    time.sleep(0.01)
print(f"{made} refused requests, slowest answer {slowest * 1000:.0f} ms", flush=True)

# why: a socket closed with bytes unread shows nothing until they are read. An open stream answers with a keepalive every 15 s.
stream.settimeout(20)
taken = 0
ended = "still open"
until = time.monotonic() + 30
try:
    while time.monotonic() < until:
        part = stream.recv(1 << 20)
        if not part:
            ended = "cut off"
            break
        taken += len(part)
except ConnectionResetError:
    ended = "cut off"
except TimeoutError:
    pass
print(f"{ended}, {taken} bytes were left to read")
sys.exit(0 if ended == "cut off" else 1)
