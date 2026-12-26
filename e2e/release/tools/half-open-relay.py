"""TCP relay that can leave a link half open: half-open-relay.py <listen port> <host> <port> [<listen host>].

The listen host is 127.0.0.1 unless given; ::1 lets the relay hold the gateway's own port number
beside a gateway on 127.0.0.1, which `ws://localhost:<port>` then reaches first.

SIGUSR1 closes the far side of every link it has and keeps the near side open and silent, as a
network that drops packets does. A link made after that works again. SIGTERM ends the relay.
"""

import signal
import socket
import sys
import threading

listen_port, host, port = int(sys.argv[1]), sys.argv[2], int(sys.argv[3])
listen_host = sys.argv[4] if len(sys.argv) > 4 else "127.0.0.1"
links = []


def pump(source, target, link):
    try:
        while data := source.recv(65536):
            if not link["silent"]:
                target.sendall(data)
    except OSError:
        pass
    # why: a silent link keeps its near side open, so the client sees no close
    if not link["silent"]:
        for end in (source, target):
            try:
                end.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def silence(*_):
    for link in links:
        if not link["silent"]:
            link["silent"] = True
            try:
                link["far"].shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
    print(f"silenced {len(links)} links", flush=True)


signal.signal(signal.SIGUSR1, silence)
family = socket.AF_INET6 if ":" in listen_host else socket.AF_INET
server = socket.create_server((listen_host, listen_port), family=family)
print("ready", flush=True)
while True:
    near, _ = server.accept()
    try:
        far = socket.create_connection((host, port))
    except OSError:
        near.close()
        continue
    link = {"near": near, "far": far, "silent": False}
    links.append(link)
    threading.Thread(target=pump, args=(near, far, link), daemon=True).start()
    threading.Thread(target=pump, args=(far, near, link), daemon=True).start()
