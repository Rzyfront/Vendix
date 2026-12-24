import * as net from 'net';
import { OutboundTimeoutError, outboundHttpTransport, requestNeverSent } from './webhook-transport';

// Only the address policy is replaced: the servers of this spec are local.
jest.mock('./webhook-url-policy', () => ({
  ...jest.requireActual('./webhook-url-policy'),
  assertWebhookUrl: (url: string) => new URL(url),
  createVettedLookup: () => undefined,
}));

describe('outboundHttpTransport · was the request sent? (release review P1-3)', () => {
  const servers: net.Server[] = [];
  const sockets: net.Socket[] = [];

  const listen = async (onData: (socket: net.Socket) => void) => {
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      socket.on('data', () => onData(socket));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as net.AddressInfo).port;
  };
  const post = (url: string) =>
    outboundHttpTransport({
      method: 'POST',
      url,
      headers: {},
      body: '{}',
      timeoutMs: 300,
      maxResponseBytes: 100,
    }).catch((e) => e);

  afterEach(async () => {
    sockets.splice(0).forEach((socket) => socket.destroy());
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  it('a service that got it and never answers: sent', async () => {
    const received = jest.fn();
    const port = await listen(received);
    const error = await post(`http://127.0.0.1:${port}/`);
    expect(error).toBeInstanceOf(OutboundTimeoutError);
    expect(received).toHaveBeenCalled();
    expect(requestNeverSent(error)).toBe(false);
  });

  it('a connection cut after receiving it: sent', async () => {
    const port = await listen((socket) => socket.destroy());
    const error = await post(`http://127.0.0.1:${port}/`);
    expect(error).toMatchObject({ code: 'ECONNRESET' });
    expect(requestNeverSent(error)).toBe(false);
  });

  it('a refused connection: never sent', async () => {
    const port = await listen(() => undefined);
    await new Promise((resolve) => servers.pop()!.close(resolve));
    const error = await post(`http://127.0.0.1:${port}/`);
    expect(error).toMatchObject({ code: 'ECONNREFUSED' });
    expect(requestNeverSent(error)).toBe(true);
  });

  it('a TLS handshake that never ends: never sent', async () => {
    const port = await listen(() => undefined);
    const error = await post(`https://localhost:${port}/`);
    expect(error).toBeInstanceOf(OutboundTimeoutError);
    expect(requestNeverSent(error)).toBe(true);
  });
});
