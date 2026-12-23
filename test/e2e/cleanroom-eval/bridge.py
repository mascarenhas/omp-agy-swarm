# Runs inside the evaluation sandbox, which has no network. Forwards one loopback port to the
# parent's relay socket: python3 bridge.py <relay.sock> <port>
import asyncio
import sys


async def pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except ConnectionError:
        pass
    finally:
        writer.close()


async def handle(reader, writer):
    relay_reader, relay_writer = await asyncio.open_unix_connection(sys.argv[1])
    await asyncio.gather(pipe(reader, relay_writer), pipe(relay_reader, writer))


async def main():
    server = await asyncio.start_server(handle, "127.0.0.1", int(sys.argv[2]))
    await server.serve_forever()


asyncio.run(main())
