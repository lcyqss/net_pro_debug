import socket
import sys

port = int(sys.argv[1])
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("0.0.0.0", port))
sock.settimeout(30)
print(f"listening on {port}", flush=True)
try:
    data, addr = sock.recvfrom(4096)
    print(f"GOT {len(data)} bytes from {addr}: {data.hex()}", flush=True)
except socket.timeout:
    print("TIMEOUT no packet", flush=True)
