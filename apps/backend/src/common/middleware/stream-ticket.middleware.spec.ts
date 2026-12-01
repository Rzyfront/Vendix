import { Request, Response } from 'express';
import {
  StreamTicketMiddleware,
  stripQueryParam,
} from './stream-ticket.middleware';
import { StreamTicketService } from '../../domains/auth/stream-ticket.service';
import { redactSensitiveRoute } from '../utils/sensitive-route.util';
import { sanitizeAlertText } from '../platform-alerts/platform-alert-sanitize';

describe('StreamTicketMiddleware (QUI-1040)', () => {
  let consumeTicket: jest.Mock;
  let middleware: StreamTicketMiddleware;
  const res = {} as Response;

  beforeEach(() => {
    consumeTicket = jest.fn();
    middleware = new StreamTicketMiddleware({
      consumeTicket,
    } as unknown as StreamTicketService);
  });

  it('consumes ?stream_ticket= on GET, injects Authorization Bearer, and strips param from query/url/originalUrl', async () => {
    consumeTicket.mockResolvedValue('eyJ.payload.sig');
    const req = {
      method: 'GET',
      headers: {},
      query: { stream_ticket: 'opaque-ticket-123', windowMinutes: '120' },
      url: '/api/store/kitchen-fire/stream?windowMinutes=120&stream_ticket=opaque-ticket-123',
      originalUrl:
        '/api/store/kitchen-fire/stream?windowMinutes=120&stream_ticket=opaque-ticket-123',
    } as unknown as Request;
    const next = jest.fn();

    await middleware.use(req, res, next);

    expect(consumeTicket).toHaveBeenCalledWith('opaque-ticket-123');
    expect(req.headers.authorization).toBe('Bearer eyJ.payload.sig');
    expect(req.query).toEqual({ windowMinutes: '120' });
    expect(req.url).toBe('/api/store/kitchen-fire/stream?windowMinutes=120');
    expect(req.originalUrl).toBe(
      '/api/store/kitchen-fire/stream?windowMinutes=120',
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('leaves Authorization unset when ticket is expired or nonexistent (guard responds 401)', async () => {
    consumeTicket.mockResolvedValue(null);
    const req = {
      method: 'GET',
      headers: {},
      query: { stream_ticket: 'expired-ticket' },
      url: '/api/store/notifications/stream?stream_ticket=expired-ticket',
      originalUrl:
        '/api/store/notifications/stream?stream_ticket=expired-ticket',
    } as unknown as Request;
    const next = jest.fn();

    await middleware.use(req, res, next);

    expect(consumeTicket).toHaveBeenCalledWith('expired-ticket');
    expect(req.headers.authorization).toBeUndefined();
    expect(req.query).toEqual({});
    expect(req.url).toBe('/api/store/notifications/stream');
    expect(req.originalUrl).toBe('/api/store/notifications/stream');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not consume or inject auth on non-GET requests, but still strips stream_ticket', async () => {
    const req = {
      method: 'POST',
      headers: {},
      query: { stream_ticket: 'should-not-work-on-post' },
      url: '/api/store/orders?stream_ticket=should-not-work-on-post',
      originalUrl: '/api/store/orders?stream_ticket=should-not-work-on-post',
    } as unknown as Request;
    const next = jest.fn();

    await middleware.use(req, res, next);

    expect(consumeTicket).not.toHaveBeenCalled();
    expect(req.headers.authorization).toBeUndefined();
    expect(req.query).toEqual({});
    expect(req.url).toBe('/api/store/orders');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('skips Redis completely when stream_ticket is absent', async () => {
    const req = {
      method: 'GET',
      headers: { authorization: 'Bearer existing' },
      query: { page: '1' },
      url: '/api/store/orders?page=1',
      originalUrl: '/api/store/orders?page=1',
    } as unknown as Request;
    const next = jest.fn();

    await middleware.use(req, res, next);

    expect(consumeTicket).not.toHaveBeenCalled();
    expect(req.headers.authorization).toBe('Bearer existing');
    expect(req.url).toBe('/api/store/orders?page=1');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('stripQueryParam preserves sibling params and fragments', () => {
    expect(
      stripQueryParam('/a/b?stream_ticket=abc', 'stream_ticket'),
    ).toBe('/a/b');
    expect(
      stripQueryParam('/a/b?stream_ticket=abc&foo=1#sec', 'stream_ticket'),
    ).toBe('/a/b?foo=1#sec');
    expect(
      stripQueryParam('/a/b?foo=1&stream_ticket=abc&bar=2', 'stream_ticket'),
    ).toBe('/a/b?foo=1&bar=2');
  });

  it('log/alert sanitizers redact stream_ticket and token', () => {
    expect(
      redactSensitiveRoute('/api/store/notifications/stream?stream_ticket=secret123&a=1'),
    ).toBe('/api/store/notifications/stream?stream_ticket=[REDACTED]&a=1');
    expect(
      redactSensitiveRoute('/api/store/notifications/stream?token=jwt123'),
    ).toBe('/api/store/notifications/stream?token=[REDACTED]');

    const sanitizedAlert = sanitizeAlertText(
      'GET /api/store/notifications/stream?stream_ticket=secret123 {"stream_ticket":"secret456"}',
    );
    expect(sanitizedAlert).not.toContain('secret123');
    expect(sanitizedAlert).not.toContain('secret456');
  });
});
