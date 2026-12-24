#!/usr/bin/env python3
"""The route of one network world.

It runs beside the network world gateway, in the gateway's network namespace,
as the one process there with CAP_NET_ADMIN and CAP_NET_RAW. The world's
application namespace has its default routes (IPv4 and, where the host allows
it, IPv6) through the gateway, so every packet the application sends to an
address other than the gateway's, or to a gateway port nothing serves, arrives
here:

- DNS (UDP 53) to any resolver address is answered by the world's own DNS,
  which records the name like any other query.
- Every other TCP connection and UDP datagram is taken with its exact
  original destination, recorded as an escape (attributed to its TLS server
  name or HTTP Host when the first bytes carry one) and refused: nothing is
  forwarded anywhere.
- Every ICMP or ICMPv6 request (a ping) is recorded as an escape with its
  type and code and answered "administratively prohibited", never by the
  destination.
- A TCP connection to an address the world cuts (a plain-HTTP `ip:port` given
  as the third argument) is handed to the gateway's listener for that port,
  which routes it by its HTTP Host to the cut's stand-in. Nothing leaves the
  world: the gateway is the only peer. Only the `tproxy` mechanism hands such
  connections over; under `tun` the ready line lists no address routes, so
  those cuts are not installed and a connection to the address is an escape.

Two mechanisms take the packets. `tproxy` diverts TCP and UDP to local
sockets by transparent proxy and everything else to a tun device; `tun`
routes every diverted packet to the tun device, where a small userspace
router reads the IP headers, completes just enough of a TCP handshake to read
the first bytes, records and refuses. The route uses the first mechanism of
its list that the host supports and names it in its ready line; when none
installs, it reports the route unavailable.

Every decision is one JSON line ({"pwnet":1,...}) on stdout, the same log the
gateway writes, so the host turns it into the world receipt.
"""
import fcntl, json, os, random, select, socket, struct, subprocess, sys, threading, time

IP_TRANSPARENT, IP_RECVORIGDSTADDR, IPV6_RECVORIGDSTADDR, IPV6_TRANSPARENT = 19, 20, 74, 75
TCP_PORT, UDP_PORT = 15001, 15002
TPROXY_MARK, TPROXY_TABLE, TUN_MARK, TUN_TABLE = '0x1', '100', '0x2', '101'
GATEWAY6, TUN_NAME = 'fd7f:7077:7077::1', 'pwroute0'
TUNSETIFF, IFF_TUN, IFF_NO_PI = 0x400454ca, 0x0001, 0x1000
PEEK_BYTES, PEEK_SECONDS, LIMIT, CONNECTIONS = 16 * 1024, 2.0, 4096, 256
INSTALL_ERRORS = (OSError, subprocess.SubprocessError)
lock = threading.Lock()
recorded = 0

def record(value):
    global recorded
    with lock:
        if recorded >= LIMIT and value.get('event') == 'escape':
            return
        recorded += 1
        line = {'pwnet': 1, 'at': time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime()) + 'Z'}
        line.update(value)
        sys.stdout.write(json.dumps(line, separators=(',', ':')) + '\n')
        sys.stdout.flush()

def run(*argv):
    subprocess.run(argv, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=15)

class Installation:
    """Commands that change the namespace, each with the command that undoes it."""
    def __init__(self):
        self.undo = []
    def add(self, command, undo):
        run(*command)
        self.undo.append(undo)
    def rule(self, family, *selector):
        self.add(('ip', family, 'rule', 'add', *selector), ('ip', family, 'rule', 'del', *selector))
    def route(self, family, *route):
        self.add(('ip', family, 'route', 'add', *route), ('ip', family, 'route', 'del', *route))
    def append(self, tool, table, *rule):
        self.add((tool, '-t', table, '-A', 'PREROUTING', *rule), (tool, '-t', table, '-D', 'PREROUTING', *rule))
    def local_rule_after(self, family, preference):
        """Move the local table lookup after `preference`, so earlier rules can divert gateway ports."""
        self.add(('ip', family, 'rule', 'add', 'pref', preference, 'lookup', 'local'), ('ip', family, 'rule', 'add', 'pref', '0', 'lookup', 'local'))
        self.add(('ip', family, 'rule', 'del', 'pref', '0', 'lookup', 'local'), ('ip', family, 'rule', 'del', 'pref', preference, 'lookup', 'local'))
    def rollback(self):
        for command in reversed(self.undo):
            try:
                run(*command)
            except INSTALL_ERRORS:
                pass
        self.undo = []

def served_ports(address):
    """Ports the gateway listens on (TCP) or is bound to (UDP) at its address or every address."""
    wildcard = {'0' * 8, '0' * 32, socket.inet_aton(address)[::-1].hex().upper()}
    served = {'tcp': set(), 'udp': set()}
    for kind, state in (('tcp', '0A'), ('udp', '07')):
        for name in (kind, kind + '6'):
            try:
                lines = open('/proc/net/' + name).read().splitlines()[1:]
            except OSError:
                continue
            for line in lines:
                fields = line.split()
                if len(fields) > 3 and fields[3] == state:
                    local, port = fields[1].rsplit(':', 1)
                    if local in wildcard:
                        served[kind].add(int(port, 16))
    return served

def enable_ipv6(interface):
    try:
        if open('/proc/sys/net/ipv6/conf/%s/disable_ipv6' % interface).read().strip() != '0':
            return None
        run('ip', '-6', 'addr', 'add', GATEWAY6 + '/64', 'dev', interface, 'nodad')
        return GATEWAY6
    except INSTALL_ERRORS:
        return None

def install_tproxy(v4, v6, address, interface, served, ipv6, tun):
    """Transparent proxy for TCP and UDP, the tun device for everything else. Returns whether IPv6 is routed."""
    mark = TPROXY_MARK + '/' + TPROXY_MARK
    v4.rule('-4', 'fwmark', mark, 'lookup', TPROXY_TABLE)
    v4.route('-4', 'local', '0.0.0.0/0', 'dev', 'lo', 'table', TPROXY_TABLE)
    v4.append('iptables', 'nat', '-i', interface, '!', '-d', address, '-p', 'udp', '--dport', '53', '-j', 'REDIRECT', '--to-ports', '53')
    v4.append('iptables', 'mangle', '-i', interface, '!', '-d', address, '-p', 'udp', '--dport', '53', '-j', 'RETURN')
    for kind in ('tcp', 'udp'):
        for port in sorted(served[kind]):
            v4.append('iptables', 'mangle', '-i', interface, '-d', address, '-p', kind, '--dport', str(port), '-j', 'RETURN')
    for kind, port in (('tcp', TCP_PORT), ('udp', UDP_PORT)):
        v4.append('iptables', 'mangle', '-i', interface, '-p', kind, '-j', 'TPROXY', '--on-port', str(port), '--tproxy-mark', mark)
    if tun:
        v4.append('iptables', 'mangle', '-i', interface, '-d', '224.0.0.0/4', '-j', 'RETURN')
        v4.append('iptables', 'mangle', '-i', interface, '!', '-d', address, '-j', 'MARK', '--set-mark', TUN_MARK + '/' + TUN_MARK)
        v4.rule('-4', 'fwmark', TUN_MARK + '/' + TUN_MARK, 'lookup', TUN_TABLE)
        v4.route('-4', 'default', 'dev', TUN_NAME, 'table', TUN_TABLE)
    if not ipv6:
        return False
    try:
        v6.rule('-6', 'fwmark', mark, 'lookup', TPROXY_TABLE)
        v6.route('-6', 'local', '::/0', 'dev', 'lo', 'table', TPROXY_TABLE)
        for kind, port in (('tcp', TCP_PORT), ('udp', UDP_PORT)):
            v6.append('ip6tables', 'mangle', '-i', interface, '-p', kind, '-j', 'TPROXY', '--on-port', str(port), '--tproxy-mark', mark)
        if tun:
            for local in ('fe80::/10', 'ff00::/8', ipv6):
                v6.append('ip6tables', 'mangle', '-i', interface, '-d', local, '-j', 'RETURN')
            v6.append('ip6tables', 'mangle', '-i', interface, '-j', 'MARK', '--set-mark', TUN_MARK + '/' + TUN_MARK)
            v6.rule('-6', 'fwmark', TUN_MARK + '/' + TUN_MARK, 'lookup', TUN_TABLE)
            v6.route('-6', 'default', 'dev', TUN_NAME, 'table', TUN_TABLE)
        return True
    except INSTALL_ERRORS:
        v6.rollback()
        return False

def install_tun(v4, v6, address, interface, served, ipv6):
    """Policy routing only: unserved gateway ports and every foreign address go to the tun device. Returns whether IPv6 is routed."""
    for kind in ('tcp', 'udp'):
        for port in sorted(served[kind]):
            v4.rule('-4', 'pref', '10', 'iif', interface, 'to', address + '/32', 'ipproto', kind, 'dport', str(port), 'lookup', 'local')
        v4.rule('-4', 'pref', '20', 'iif', interface, 'to', address + '/32', 'ipproto', kind, 'lookup', TUN_TABLE)
    v4.local_rule_after('-4', '32')
    v4.rule('-4', 'pref', '40', 'iif', interface, 'lookup', TUN_TABLE)
    v4.route('-4', 'default', 'dev', TUN_NAME, 'table', TUN_TABLE)
    if not ipv6:
        return False
    try:
        # The gateway serves nothing over IPv6, so every TCP and UDP port of its IPv6 address is unserved.
        for kind in ('tcp', 'udp'):
            v6.rule('-6', 'pref', '20', 'iif', interface, 'to', ipv6 + '/128', 'ipproto', kind, 'lookup', TUN_TABLE)
        v6.local_rule_after('-6', '32')
        v6.rule('-6', 'pref', '40', 'iif', interface, 'lookup', TUN_TABLE)
        v6.route('-6', 'default', 'dev', TUN_NAME, 'table', TUN_TABLE)
        return True
    except INSTALL_ERRORS:
        v6.rollback()
        return False

def server_name(data):
    """SNI of a complete TLS ClientHello record, or None."""
    try:
        if len(data) < 5 or data[0] != 0x16:
            return None
        end = 5 + struct.unpack('!H', data[3:5])[0]
        if len(data) < end or data[5] != 0x01:
            return None
        offset = 5 + 4 + 2 + 32
        offset += 1 + data[offset]
        offset += 2 + struct.unpack('!H', data[offset:offset + 2])[0]
        offset += 1 + data[offset]
        extensions = offset + 2 + struct.unpack('!H', data[offset:offset + 2])[0]
        offset += 2
        while offset + 4 <= extensions:
            kind, length = struct.unpack('!HH', data[offset:offset + 4])
            if kind == 0:
                entry = offset + 6
                if data[entry] == 0:
                    size = struct.unpack('!H', data[entry + 1:entry + 3])[0]
                    return data[entry + 3:entry + 3 + size].decode('ascii').lower()
            offset += 4 + length
    except (IndexError, struct.error, UnicodeDecodeError):
        return None
    return None

def host_header(data):
    head = data.split(b'\r\n\r\n', 1)[0]
    for line in head.split(b'\r\n')[1:]:
        name, _, value = line.partition(b':')
        if name.strip().lower() == b'host':
            try:
                return value.strip().decode('ascii').lower().rsplit(':', 1)[0] if b']' not in value else None
            except UnicodeDecodeError:
                return None
    return None

def complete(data):
    if data[:1] == b'\x16':
        return len(data) >= 5 and len(data) >= 5 + struct.unpack('!H', data[3:5])[0]
    return b'\r\n\r\n' in data

def authority(address, port):
    return ('[%s]:%d' if ':' in address else '%s:%d') % (address, port)

def splice(source, sink):
    try:
        while True:
            chunk = source.recv(65536)
            if not chunk:
                break
            sink.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            sink.shutdown(socket.SHUT_WR)
        except OSError:
            pass

def hand_over(connection, source, gateway, port, authority):
    """Hands one connection to an address the world cuts to the gateway's listener for its port."""
    try:
        upstream = socket.create_connection((gateway, port), timeout=10)
        upstream.settimeout(None)
    except OSError:
        record({'event': 'escape', 'protocol': 'tcp', 'authority': authority, 'port': port, 'source': source, 'reason': 'address-route-unavailable'})
        connection.close()
        return
    record({'event': 'address-route', 'authority': authority, 'source': source})
    back = threading.Thread(target=splice, args=(upstream, connection), daemon=True)
    back.start()
    splice(connection, upstream)
    back.join(timeout=300)
    for end in (connection, upstream):
        try:
            end.close()
        except OSError:
            pass

class Route:
    """What the world records of a crossing, whichever mechanism took it."""
    def __init__(self, address):
        self.address, self.gateway, self.routes = address, {address}, {}

    def reason(self, destination):
        return 'gateway-port-unserved' if destination in self.gateway else 'address-literal'

    def tcp_escape(self, data, destination, port, source):
        if data[:1] == b'\x16':
            protocol, name = 'tls', server_name(data)
        elif data and b'\r\n' in data and data.split(b' ', 1)[0].isalpha():
            protocol, name = 'http', host_header(data)
        else:
            protocol, name = 'tcp', None
        record({'event': 'escape', 'protocol': protocol, 'authority': authority(destination, port), 'port': port, 'serverName': name, 'source': source, 'reason': self.reason(destination)})

    def udp_escape(self, size, destination, port, source):
        record({'event': 'escape', 'protocol': 'udp', 'authority': authority(destination, port), 'port': port, 'bytes': size, 'source': source, 'reason': self.reason(destination)})

    def resolve(self, query):
        """Ask the world's DNS, which records the name; None when it does not answer."""
        resolver = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            resolver.settimeout(2.0)
            resolver.sendto(query, (self.address, 53))
            return resolver.recv(65535)
        except OSError:
            return None
        finally:
            resolver.close()

    # The transparent proxy's sockets.

    def observe(self, connection, source):
        try:
            destination, port = connection.getsockname()[:2]
            data, deadline = b'', time.monotonic() + PEEK_SECONDS
            connection.setblocking(False)
            while len(data) < PEEK_BYTES and not (data and complete(data)):
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([connection], [], [], remaining)[0]:
                    break
                chunk = connection.recv(PEEK_BYTES - len(data))
                if not chunk:
                    break
                data += chunk
            self.tcp_escape(data, destination, port, source)
        except OSError:
            pass
        finally:
            try:
                connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
            except OSError:
                pass
            connection.close()

    def accept(self, listener):
        while True:
            connection, source = listener.accept()
            try:
                destination = '%s:%d' % connection.getsockname()[:2]
            except OSError:
                connection.close()
                continue
            if destination in self.routes:
                threading.Thread(target=hand_over, args=(connection, source[0], self.address, self.routes[destination], destination), daemon=True).start()
            else:
                threading.Thread(target=self.observe, args=(connection, source[0]), daemon=True).start()

    def receive(self, receiver, family):
        level, kind = (socket.SOL_IP, IP_RECVORIGDSTADDR) if family == socket.AF_INET else (socket.IPPROTO_IPV6, IPV6_RECVORIGDSTADDR)
        while True:
            data, ancillary, _flags, source = receiver.recvmsg(65535, 256)
            for got_level, got_kind, value in ancillary:
                if got_level != level or got_kind != kind:
                    continue
                if family == socket.AF_INET:
                    port, raw = struct.unpack('!2xH4s8x', value[:16])
                else:
                    port, raw = struct.unpack('!2xH4x16s4x', value[:28])
                destination = socket.inet_ntop(family, raw)
                if port == 53 and destination not in self.gateway:
                    threading.Thread(target=self.answer_transparently, args=(data, family, destination, source[:2]), daemon=True).start()
                else:
                    self.udp_escape(len(data), destination, port, source[0])

    def answer_transparently(self, query, family, resolver, client):
        """Answer a query sent to a resolver of the program's choosing, from that resolver's address."""
        answer = self.resolve(query)
        if answer is None:
            return
        reply = socket.socket(family, socket.SOCK_DGRAM)
        try:
            reply.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            reply.setsockopt(socket.SOL_IP, IP_TRANSPARENT, 1) if family == socket.AF_INET else reply.setsockopt(socket.IPPROTO_IPV6, IPV6_TRANSPARENT, 1)
            reply.bind((resolver, 53))
            reply.sendto(answer, client)
        except OSError:
            pass
        finally:
            reply.close()

def transparent_sockets(ipv6):
    made = []
    for family, level, option, received, address in [(socket.AF_INET, socket.SOL_IP, IP_TRANSPARENT, IP_RECVORIGDSTADDR, '0.0.0.0')] + ([(socket.AF_INET6, socket.IPPROTO_IPV6, IPV6_TRANSPARENT, IPV6_RECVORIGDSTADDR, '::')] if ipv6 else []):
        listener, receiver = socket.socket(family, socket.SOCK_STREAM), socket.socket(family, socket.SOCK_DGRAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        for item in (listener, receiver):
            if family == socket.AF_INET6:
                item.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            item.setsockopt(level, option, 1)
        receiver.setsockopt(level, received, 1)
        listener.bind((address, TCP_PORT))
        listener.listen(128)
        receiver.bind((address, UDP_PORT))
        made.append((family, listener, receiver))
    return made

# The userspace router behind the tun device.

def checksum(data):
    if len(data) % 2:
        data += b'\0'
    total = sum(struct.unpack('!%dH' % (len(data) // 2), data))
    while total >> 16:
        total = (total & 0xffff) + (total >> 16)
    return (~total) & 0xffff

class Packet:
    def __init__(self, raw):
        self.version, self.raw = raw[0] >> 4, raw
        if self.version == 4:
            length = (raw[0] & 0x0f) * 4
            self.family, self.protocol, self.source, self.destination = socket.AF_INET, raw[9], raw[12:16], raw[16:20]
            self.header, self.payload = raw[:length], raw[length:struct.unpack('!H', raw[2:4])[0]]
        elif self.version == 6:
            self.family, self.protocol, self.source, self.destination = socket.AF_INET6, raw[6], raw[8:24], raw[24:40]
            self.header, self.payload = raw[:40], raw[40:40 + struct.unpack('!H', raw[4:6])[0]]
        else:
            raise ValueError('not an IP packet')

    def text(self, address):
        return socket.inet_ntop(self.family, address)

    def reply(self, protocol, body):
        """An IP packet from this packet's destination back to its source."""
        if self.version == 4:
            header = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(body), 0, 0x4000, 64, protocol, 0, self.destination, self.source)
            return header[:10] + struct.pack('!H', checksum(header)) + header[12:] + body
        return struct.pack('!IHBB16s16s', 0x60000000, len(body), protocol, 64, self.destination, self.source) + body

    def pseudo(self, protocol, length):
        """The checksum pseudo-header of a reply to this packet."""
        if self.version == 4:
            return struct.pack('!4s4sBBH', self.destination, self.source, 0, protocol, length)
        return struct.pack('!16s16sIxxxB', self.destination, self.source, length, protocol)

class TunRouter:
    def __init__(self, route):
        self.route, self.connections, self.guard = route, {}, threading.Lock()
        self.descriptor = os.open('/dev/net/tun', os.O_RDWR)
        fcntl.ioctl(self.descriptor, TUNSETIFF, struct.pack('16sH22x', TUN_NAME.encode(), IFF_TUN | IFF_NO_PI))
        run('ip', 'link', 'set', 'dev', TUN_NAME, 'up')

    def send(self, packet):
        try:
            os.write(self.descriptor, packet)
        except OSError:
            pass

    def serve(self):
        threading.Thread(target=self.expire, daemon=True).start()
        while True:
            raw = os.read(self.descriptor, 65535)
            try:
                packet = Packet(raw)
                if packet.protocol == 6:
                    self.tcp(packet)
                elif packet.protocol == 17:
                    self.udp(packet)
                elif packet.protocol in (1, 58):
                    self.icmp(packet)
            except (ValueError, IndexError, struct.error):
                continue

    # TCP: answer the handshake, read the first bytes, record, reset.

    def segment(self, packet, source_port, destination_port, sequence, acknowledgement, flags, options=b''):
        body = struct.pack('!HHIIBBHHH', source_port, destination_port, sequence & 0xffffffff, acknowledgement & 0xffffffff, ((20 + len(options)) // 4) << 4, flags, 65535, 0, 0) + options
        self.send(packet.reply(6, body[:16] + struct.pack('!H', checksum(packet.pseudo(6, len(body)) + body)) + body[18:]))

    def tcp(self, packet):
        source_port, destination_port, sequence, acknowledgement, offset, flags = struct.unpack('!HHIIBB', packet.payload[:14])
        data = packet.payload[(offset >> 4) * 4:]
        key = (packet.source, source_port, packet.destination, destination_port)
        with self.guard:
            connection = self.connections.get(key)
            if flags & 0x04:
                self.connections.pop(key, None)
            elif flags & 0x02 and not flags & 0x10:
                if connection is None and len(self.connections) >= CONNECTIONS:
                    self.finish(packet, key, {'isn': random.getrandbits(32), 'next': sequence + 1, 'data': b''})
                    return
                if connection is None:
                    connection = self.connections[key] = {'isn': random.getrandbits(32), 'next': sequence + 1, 'data': b'', 'started': time.monotonic(), 'packet': packet}
                self.segment(packet, destination_port, source_port, connection['isn'], connection['next'], 0x12, struct.pack('!BBH', 2, 4, 1460 if packet.version == 4 else 1440))
            elif connection is None:
                self.segment(packet, destination_port, source_port, acknowledgement if flags & 0x10 else 0, sequence + len(data) + (flags & 0x01), 0x14)
            else:
                if data and sequence == connection['next']:
                    connection['data'] = (connection['data'] + data)[:PEEK_BYTES]
                    connection['next'] += len(data)
                connection['next'] += flags & 0x01
                if flags & 0x01 or len(connection['data']) >= PEEK_BYTES or (connection['data'] and complete(connection['data'])):
                    self.finish(packet, key, self.connections.pop(key))
                elif data:
                    self.segment(packet, destination_port, source_port, connection['isn'] + 1, connection['next'], 0x10)

    def finish(self, packet, key, connection):
        source, source_port, destination, destination_port = key
        self.route.tcp_escape(connection['data'], packet.text(destination), destination_port, packet.text(source))
        self.segment(packet, destination_port, source_port, connection['isn'] + 1, connection['next'], 0x14)

    def expire(self):
        while True:
            time.sleep(0.25)
            with self.guard:
                for key in [key for key, item in self.connections.items() if time.monotonic() - item['started'] > PEEK_SECONDS]:
                    connection = self.connections.pop(key)
                    self.finish(connection['packet'], key, connection)

    # UDP: DNS is answered by the world's DNS; anything else is recorded and refused.

    def udp(self, packet):
        source_port, destination_port = struct.unpack('!HH', packet.payload[:4])
        data, destination = packet.payload[8:], packet.text(packet.destination)
        if destination_port == 53 and destination not in self.route.gateway:
            threading.Thread(target=self.answer, args=(packet, source_port, data), daemon=True).start()
            return
        self.route.udp_escape(len(data), destination, destination_port, packet.text(packet.source))
        self.prohibit(packet)

    def answer(self, packet, client_port, query):
        answer = self.route.resolve(query)
        if answer is None:
            return
        body = struct.pack('!HHHH', 53, client_port, 8 + len(answer), 0) + answer
        self.send(packet.reply(17, body[:6] + struct.pack('!H', checksum(packet.pseudo(17, len(body)) + body) or 0xffff) + body[8:]))

    # ICMP: requests are recorded and refused. Error messages and echo
    # replies are only ever the kernel's answers to packets of the world, so
    # they cross nothing and are dropped.

    def icmp(self, packet):
        kind, code = packet.payload[0], packet.payload[1]
        if kind in ((0, 3, 4, 5, 11, 12) if packet.version == 4 else (1, 2, 3, 4, 129)):
            return
        destination = packet.text(packet.destination)
        record({'event': 'escape', 'protocol': 'icmp', 'authority': authority(destination, kind), 'port': kind, 'type': kind, 'code': code, 'source': packet.text(packet.source), 'reason': self.route.reason(destination)})
        self.prohibit(packet)

    def prohibit(self, packet):
        """Destination unreachable, administratively prohibited, quoting the refused packet."""
        if packet.version == 4:
            body = struct.pack('!BBHI', 3, 13, 0, 0) + packet.raw[:len(packet.header) + 8]
            self.send(packet.reply(1, body[:2] + struct.pack('!H', checksum(body)) + body[4:]))
        else:
            body = struct.pack('!BBHI', 1, 1, 0, 0) + packet.raw[:1232]
            self.send(packet.reply(58, body[:2] + struct.pack('!H', checksum(packet.pseudo(58, len(body)) + body)) + body[4:]))

def failure(error):
    detail = getattr(error, 'stderr', None) or str(error)
    return (detail.decode('utf-8', 'replace') if isinstance(detail, bytes) else str(detail)).strip()[:200]

def main():
    if len(sys.argv) not in (2, 3, 4):
        sys.exit('usage: network-world-route.py GATEWAY_ADDRESS [MECHANISMS] [IP:PORT,...]')
    address = sys.argv[1]
    socket.inet_aton(address)
    mechanisms = [item for item in (sys.argv[2] if len(sys.argv) >= 3 else 'tproxy,tun').split(',') if item in ('tproxy', 'tun')]
    routes = {}
    for entry in (sys.argv[3].split(',') if len(sys.argv) == 4 and sys.argv[3] else []):
        host, _, port = entry.rpartition(':')
        socket.inet_aton(host)
        if not port.isdigit() or not 0 < int(port) < 65536:
            sys.exit('address routes are IP:PORT')
        routes['%s:%d' % (host, int(port))] = int(port)
    interface = None
    for line in subprocess.run(['ip', '-o', '-4', 'addr', 'show'], check=True, capture_output=True, text=True, timeout=15).stdout.splitlines():
        fields = line.split()
        if len(fields) > 3 and fields[3].split('/')[0] == address:
            interface = fields[1]
    if interface is None:
        record({'event': 'route-unavailable', 'reason': 'gateway-address-not-local'})
        sys.exit(70)
    served, ipv6 = served_ports(address), enable_ipv6(interface)
    route, tun, failures, mechanism, made = Route(address), None, {}, None, []
    if 'tun' in mechanisms:
        try:
            tun = TunRouter(route)
        except INSTALL_ERRORS as error:
            failures['tun'] = failure(error)
    for candidate in mechanisms:
        if candidate == 'tun' and not tun:
            continue
        v4, v6 = Installation(), Installation()
        try:
            routed6 = install_tproxy(v4, v6, address, interface, served, ipv6, tun) if candidate == 'tproxy' else install_tun(v4, v6, address, interface, served, ipv6)
            made = transparent_sockets(ipv6 if routed6 else None) if candidate == 'tproxy' else []
            mechanism = candidate
            break
        except INSTALL_ERRORS as error:
            failures[candidate] = failure(error)
            v6.rollback()
            v4.rollback()
    if mechanism is None:
        record({'event': 'route-unavailable', 'reason': 'no-route-mechanism', 'mechanisms': mechanisms, 'failures': failures})
        sys.exit(70)
    if ipv6 and not routed6:
        try:
            run('ip', '-6', 'addr', 'del', ipv6 + '/64', 'dev', interface)
        except INSTALL_ERRORS:
            pass
        ipv6 = None
    route.gateway = {address} | ({ipv6} if ipv6 else set())
    # Only the transparent proxy keeps a connection's original destination for a socket to hand over.
    route.routes = routes if mechanism == 'tproxy' else {}
    for family, listener, receiver in made:
        threading.Thread(target=route.accept, args=(listener,), daemon=True).start()
        threading.Thread(target=route.receive, args=(receiver, family), daemon=True).start()
    if tun:
        threading.Thread(target=tun.serve, daemon=True).start()
    record({'event': 'route-ready', 'address': address, 'interface': interface, 'mechanism': mechanism, 'ipv6': ipv6, 'icmp': tun is not None, 'servedPorts': {kind: sorted(ports) for kind, ports in served.items()}, 'failures': failures, 'addressRoutes': sorted(route.routes)})
    while True:
        time.sleep(3600)

if __name__ == '__main__':
    main()
