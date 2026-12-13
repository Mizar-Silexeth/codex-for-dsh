#!/usr/bin/env python3
"""Minimal HTTP/3 WebTransport echo server used only by the Host acceptance test.

The server prints one JSON object per stdout line:
  {"type":"ready",...}
  {"type":"stats",...}
  {"type":"error",...}

UDP counters are deliberately collected at the socket boundary, before QUIC
decryption.  Long-header packet types and versions are read from the clear
QUIC header; short-header datagrams are counted as application traffic.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import signal
import sys
from collections import Counter
from typing import Any

import aioquic
from aioquic.asyncio import QuicConnectionProtocol, serve
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.h3.events import (
    DatagramReceived,
    HeadersReceived,
    WebTransportStreamDataReceived,
)
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.events import ConnectionTerminated, ProtocolNegotiated, QuicEvent


def emit(record: dict[str, Any]) -> None:
    print(json.dumps(record, separators=(",", ":"), sort_keys=True), flush=True)


def pull_varint(data: bytes, offset: int) -> tuple[int, int]:
    if offset >= len(data):
        raise ValueError("truncated QUIC varint")
    first = data[offset]
    length = 1 << (first >> 6)
    if offset + length > len(data):
        raise ValueError("truncated QUIC varint")
    value = first & 0x3F
    for byte in data[offset + 1:offset + length]:
        value = (value << 8) | byte
    return value, offset + length


def parse_quic_packets(data: bytes, short_dcid_length: int | None) -> tuple[list[tuple[str, int | None]], int | None]:
    """Return (packet_type, version) pairs and the observed short-header DCID length.

    QUIC permits several long-header packets in one UDP datagram.  Parsing only
    the first byte would undercount Handshake when it is coalesced with Initial.
    """
    packets: list[tuple[str, int | None]] = []
    offset = 0
    while offset < len(data):
        first = data[offset]
        if not (first & 0x80):
            packets.append(("application", None))
            break
        if offset + 5 > len(data):
            packets.append(("unknown", None))
            break
        version = int.from_bytes(data[offset + 1:offset + 5], "big")
        if version == 0:
            packets.append(("version_negotiation", version))
            break
        cursor = offset + 5
        if cursor >= len(data):
            packets.append(("unknown", version))
            break
        dcid_length = data[cursor]
        cursor += 1
        if cursor + dcid_length >= len(data):
            packets.append(("unknown", version))
            break
        dcid = data[cursor:cursor + dcid_length]
        cursor += dcid_length
        if cursor >= len(data):
            packets.append(("unknown", version))
            break
        scid_length = data[cursor]
        cursor += 1
        if cursor + scid_length > len(data):
            packets.append(("unknown", version))
            break
        cursor += scid_length

        packet_type = (first >> 4) & 0x03
        type_name = ("initial", "zero_rtt", "handshake", "retry")[packet_type]
        if packet_type == 0:
            try:
                token_length, cursor = pull_varint(data, cursor)
            except ValueError:
                packets.append(("unknown", version))
                break
            cursor += token_length
        if packet_type == 3:
            packets.append((type_name, version))
            break
        try:
            packet_length, cursor = pull_varint(data, cursor)
        except ValueError:
            packets.append(("unknown", version))
            break
        packet_end = cursor + packet_length
        if packet_length < 1 or packet_end > len(data):
            packets.append(("unknown", version))
            break
        packets.append((type_name, version))
        if short_dcid_length is None:
            short_dcid_length = dcid_length
        offset = packet_end
    return packets, short_dcid_length


class UdpStats:
    def __init__(self) -> None:
        self.udp_datagrams = 0
        self.quic_initial = 0
        self.quic_zero_rtt = 0
        self.quic_handshake = 0
        self.quic_retry = 0
        self.quic_application = 0
        self.quic_version_negotiation = 0
        self.quic_unknown = 0
        self.versions: Counter[str] = Counter()
        self.alpn: list[str] = []
        self.short_dcid_length: int | None = None

    def observe(self, data: bytes) -> None:
        self.udp_datagrams += 1
        packets, self.short_dcid_length = parse_quic_packets(data, self.short_dcid_length)
        if not packets:
            self.quic_unknown += 1
            return
        for packet_type, version in packets:
            if version is not None:
                self.versions[f"0x{version:08x}"] += 1
            if packet_type == "initial":
                self.quic_initial += 1
            elif packet_type == "zero_rtt":
                self.quic_zero_rtt += 1
            elif packet_type == "handshake":
                self.quic_handshake += 1
            elif packet_type == "retry":
                self.quic_retry += 1
            elif packet_type == "application":
                self.quic_application += 1
            elif packet_type == "version_negotiation":
                self.quic_version_negotiation += 1
            else:
                self.quic_unknown += 1

    def snapshot(self) -> dict[str, Any]:
        return {
            "udpDatagrams": self.udp_datagrams,
            "quicInitial": self.quic_initial,
            "quicZeroRtt": self.quic_zero_rtt,
            "quicHandshake": self.quic_handshake,
            "quicRetry": self.quic_retry,
            "quicApplication": self.quic_application,
            "quicVersionNegotiation": self.quic_version_negotiation,
            "quicUnknown": self.quic_unknown,
            "versions": dict(sorted(self.versions.items())),
            "alpn": list(self.alpn),
        }


class WebTransportProtocol(QuicConnectionProtocol):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.http: H3Connection | None = None
        self.stats = UdpStats()
        self.webtransport_sessions = 0
        self.webtransport_stream_messages = 0
        self.webtransport_stream_bytes = 0
        self.webtransport_stream_echoes = 0
        self.webtransport_datagrams = 0
        self.webtransport_datagram_bytes = 0
        self.webtransport_datagram_echoes = 0
        self.errors: list[str] = []

    def datagram_received(self, data: bytes, addr: Any) -> None:
        self.stats.observe(data)
        super().datagram_received(data, addr)

    def quic_event_received(self, event: QuicEvent) -> None:
        if isinstance(event, ProtocolNegotiated):
            if event.alpn_protocol in H3_ALPN:
                self.http = H3Connection(self.quic_connection, enable_webtransport=True)
                self.stats.alpn.append(event.alpn_protocol)

        if self.http is not None:
            try:
                for http_event in self.http.handle_event(event):
                    self.http_event_received(http_event)
            except Exception as exc:  # keep the fixture observable instead of dying silently
                self.errors.append(f"{type(exc).__name__}: {exc}")
                self.quic_connection.close(error_code=0x102, reason_phrase=str(exc)[:256])

        if isinstance(event, ConnectionTerminated):
            self.http = None

    def http_event_received(self, event: Any) -> None:
        if isinstance(event, HeadersReceived):
            headers = {key: value for key, value in event.headers}
            if headers.get(b":method") == b"CONNECT" and headers.get(b":protocol") == b"webtransport":
                self.webtransport_sessions += 1
                assert self.http is not None
                self.http.send_headers(
                    stream_id=event.stream_id,
                    headers=[(b":status", b"200")],
                )
                self.transmit()
            return

        if isinstance(event, WebTransportStreamDataReceived):
            self.webtransport_stream_messages += 1
            self.webtransport_stream_bytes += len(event.data)
            # Client-initiated bidirectional streams are 0 mod 4.  Server-initiated
            # bidirectional streams are 1 mod 4; unidirectional streams cannot echo.
            if event.stream_id % 4 in (0, 1):
                self.quic_connection.send_stream_data(
                    event.stream_id,
                    event.data,
                    end_stream=event.stream_ended,
                )
                self.webtransport_stream_echoes += 1
                self.transmit()
            return

        if isinstance(event, DatagramReceived):
            self.webtransport_datagrams += 1
            self.webtransport_datagram_bytes += len(event.data)
            assert self.http is not None
            self.http.send_datagram(stream_id=event.stream_id, data=event.data)
            self.webtransport_datagram_echoes += 1
            self.transmit()

    def snapshot(self) -> dict[str, Any]:
        return {
            **self.stats.snapshot(),
            "webtransportSessions": self.webtransport_sessions,
            "webtransportStreamMessages": self.webtransport_stream_messages,
            "webtransportStreamBytes": self.webtransport_stream_bytes,
            "webtransportStreamEchoes": self.webtransport_stream_echoes,
            "webtransportDatagrams": self.webtransport_datagrams,
            "webtransportDatagramBytes": self.webtransport_datagram_bytes,
            "webtransportDatagramEchoes": self.webtransport_datagram_echoes,
            "errors": list(self.errors),
        }


async def run(args: argparse.Namespace) -> None:
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    protocols: list[WebTransportProtocol] = []

    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)

    configuration = QuicConfiguration(
        alpn_protocols=H3_ALPN,
        is_client=False,
        max_datagram_frame_size=65536,
    )
    configuration.load_cert_chain(args.certificate, args.private_key)

    server = None
    def protocol_factory(*args: Any, **kwargs: Any) -> WebTransportProtocol:
        protocol = WebTransportProtocol(*args, **kwargs)
        protocols.append(protocol)
        return protocol

    try:
        server = await serve(
            args.host,
            args.port,
            configuration=configuration,
            create_protocol=protocol_factory,
        )
        sockname = server._transport.get_extra_info("sockname")
        port = int(sockname[1])
        emit({
            "type": "ready",
            "pid": __import__("os").getpid(),
            "host": args.host,
            "port": port,
            "url": f"https://{args.host}:{port}/",
            "aioquic": aioquic.__version__,
        })
        await stop.wait()
    finally:
        if server is not None:
            server.close()
        # Give connection callbacks one loop turn to release sockets before exit.
        await asyncio.sleep(0)
        stats = {
            "udpDatagrams": 0,
            "quicInitial": 0,
            "quicZeroRtt": 0,
            "quicHandshake": 0,
            "quicRetry": 0,
            "quicApplication": 0,
            "quicVersionNegotiation": 0,
            "quicUnknown": 0,
            "versions": {},
            "alpn": [],
            "webtransportSessions": 0,
            "webtransportStreamMessages": 0,
            "webtransportStreamBytes": 0,
            "webtransportStreamEchoes": 0,
            "webtransportDatagrams": 0,
            "webtransportDatagramBytes": 0,
            "webtransportDatagramEchoes": 0,
            "errors": [],
            "connections": 0,
        }
        versions: Counter[str] = Counter()
        for protocol in protocols:
            snapshot = protocol.snapshot()
            stats["connections"] += 1
            for key in (
                "udpDatagrams", "quicInitial", "quicZeroRtt", "quicHandshake",
                "quicRetry", "quicApplication", "quicVersionNegotiation", "quicUnknown", "webtransportSessions",
                "webtransportStreamMessages", "webtransportStreamBytes",
                "webtransportStreamEchoes", "webtransportDatagrams",
                "webtransportDatagramBytes", "webtransportDatagramEchoes",
            ):
                stats[key] += snapshot[key]
            versions.update(snapshot["versions"])
            stats["alpn"].extend(snapshot["alpn"])
            stats["errors"].extend(snapshot["errors"])
        stats["versions"] = dict(sorted(versions.items()))
        stats["alpn"] = sorted(set(stats["alpn"]))
        emit({"type": "stats", "pid": __import__("os").getpid(), **stats})


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--certificate", required=True)
    parser.add_argument("--private-key", required=True)
    return parser.parse_args()


if __name__ == "__main__":
    if os.environ.get("DSH_QUIC_DEBUG") == "1":
        logging.basicConfig(level=logging.DEBUG, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    args = parse_args()
    try:
        asyncio.run(run(args))
    except Exception as exc:
        emit({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
        sys.exit(1)
