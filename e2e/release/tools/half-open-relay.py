"""TCP relay that can leave a link half open: half-open-relay.py <listen port> <host> <port>.

SIGUSR1 closes the far side of every link it has and keeps the near side open and silent, as a
network that drops packets does. A link made after that works again. SIGTERM ends the relay.
"""

import signal
import socket
import sys
import threading

listen_port, host, port = int(sys.argv[1]), sys.argv[2], int(sys.argv[3])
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
server = socket.create_server(("127.0.0.1", listen_port))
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
