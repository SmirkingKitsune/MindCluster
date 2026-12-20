"""Pass peer TLS traffic through two fixed ports on the first QA host."""

import argparse
import asyncio
import os
from ipaddress import IPv4Address
from pathlib import Path


async def serve(local, remote, peer_port, relay_port, marker):
    allowed = {local, remote}

    async def forward(reader, writer):
        upstream = None
        try:
            if marker.exists() or writer.get_extra_info("peername")[0] not in allowed:
                return
            destination = (
                local if writer.get_extra_info("sockname")[1] == relay_port else remote
            )
            source, upstream = await asyncio.open_connection(
                destination, peer_port, local_addr=(local, 0)
            )

            async def copy(src, dst):
                try:
                    while data := await src.read(65536):
                        if marker.exists():
                            break
                        dst.write(data)
                        await dst.drain()
                finally:
                    dst.close()

            await asyncio.gather(copy(reader, upstream), copy(source, writer))
        except OSError:
            pass
        finally:
            if upstream:
                upstream.close()
            writer.close()

    first = await asyncio.start_server(forward, local, relay_port)
    second = await asyncio.start_server(forward, local, relay_port + 1)
    async with first, second:
        await asyncio.gather(first.serve_forever(), second.serve_forever())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first", type=IPv4Address)
    parser.add_argument("second", type=IPv4Address)
    parser.add_argument("--peer-port", type=int, default=19392)
    parser.add_argument("--relay-port", type=int, default=19393)
    args = parser.parse_args()
    marker = Path(os.environ["MC_TEST_PARTITION_MARKER"])
    if args.first == args.second or marker.exists():
        parser.error("Use distinct QA hosts and an unused split marker")
    try:
        asyncio.run(
            serve(
                str(args.first),
                str(args.second),
                args.peer_port,
                args.relay_port,
                marker,
            )
        )
    except KeyboardInterrupt:
        pass
