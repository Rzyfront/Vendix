jest.mock('./auth.service', () => ({
  AuthService: class AuthService {},
}));
jest.mock('./environment-switch.service', () => ({
  EnvironmentSwitchService: class EnvironmentSwitchService {},
}));

import { Test, TestingModule } from '@nestjs/testing';
import * as crypto from 'crypto';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResponseService } from '@common/responses/response.service';
import {
  STREAM_TICKET_KEY_PREFIX,
  STREAM_TICKET_TTL_SECONDS,
  StreamTicketService,
} from './stream-ticket.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EnvironmentSwitchService } from './environment-switch.service';

describe('StreamTicketService & AuthController.issueStreamTicket (QUI-1040)', () => {
  let service: StreamTicketService;
  let controller: AuthController;
  let store: Map<string, { value: string; ttl: number }>;
  let redisMock: { set: jest.Mock; getdel: jest.Mock };

  beforeEach(async () => {
    store = new Map();
    redisMock = {
      set: jest.fn(async (key: string, value: string, mode: string, ttl: number) => {
        if (mode !== 'EX') throw new Error(`Unexpected mode: ${mode}`);
        store.set(key, { value, ttl });
        return 'OK';
      }),
      getdel: jest.fn(async (key: string) => {
        const entry = store.get(key);
        if (!entry) return null;
        store.delete(key);
        return entry.value;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        StreamTicketService,
        ResponseService,
        { provide: REDIS_CLIENT, useValue: redisMock },
        { provide: AuthService, useValue: {} },
        { provide: EnvironmentSwitchService, useValue: {} },
      ],
    }).compile();

    service = module.get(StreamTicketService);
    controller = module.get(AuthController);
  });

  it('issues an opaque base64url ticket and stores its sha256 hash in Redis with 60s TTL', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjF9.sig';

    const result = await service.issueTicket(jwt);

    expect(result.expires_in).toBe(STREAM_TICKET_TTL_SECONDS);
    expect(result.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.ticket).not.toContain(jwt);

    const expectedHash = crypto
      .createHash('sha256')
      .update(result.ticket)
      .digest('hex');
    const expectedKey = `${STREAM_TICKET_KEY_PREFIX}${expectedHash}`;

    expect(redisMock.set).toHaveBeenCalledWith(
      expectedKey,
      jwt,
      'EX',
      STREAM_TICKET_TTL_SECONDS,
    );
    expect(store.get(expectedKey)).toEqual({ value: jwt, ttl: 60 });
  });

  it('consumes a ticket atomically with GETDEL (single-use)', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjJ9.sig';
    const { ticket } = await service.issueTicket(jwt);

    const first = await service.consumeTicket(ticket);
    const second = await service.consumeTicket(ticket);

    expect(first).toBe(jwt);
    expect(second).toBeNull();
    expect(redisMock.getdel).toHaveBeenCalledTimes(2);
  });

  it('returns null for nonexistent, expired, or empty tickets', async () => {
    expect(await service.consumeTicket('nonexistent-ticket')).toBeNull();
    expect(await service.consumeTicket('')).toBeNull();
    expect(await service.consumeTicket('   ')).toBeNull();
  });

  it('throws 503 AUTH_STREAM_TICKET_UNAVAILABLE when Redis fails on issue', async () => {
    redisMock.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    let caught: unknown;
    try {
      await service.issueTicket('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjN9.sig');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(VendixHttpException);
    const httpErr = caught as VendixHttpException;
    expect(httpErr.getStatus()).toBe(503);
    expect(httpErr.errorCode).toBe(ErrorCodes.AUTH_STREAM_TICKET_UNAVAILABLE.code);
  });

  it('fails closed (returns null) when Redis fails on consume', async () => {
    redisMock.getdel.mockRejectedValueOnce(new Error('Redis down'));

    const jwt = await service.consumeTicket('any-ticket');

    expect(jwt).toBeNull();
  });

  it('controller returns standard ResponseService envelope with { ticket, expires_in: 60 }', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjQyfQ.sig';
    const req = {
      headers: { authorization: `Bearer ${jwt}` },
      user: { id: 42 },
    } as any;

    const response = await controller.issueStreamTicket(req);

    expect(response.success).toBe(true);
    expect(response.data).toEqual({
      ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expires_in: 60,
    });
    expect(await service.consumeTicket(response.data.ticket)).toBe(jwt);
  });

  it('controller rejects requests without a Bearer Authorization header', async () => {
    const req = { headers: {}, user: { id: 42 } } as any;

    await expect(controller.issueStreamTicket(req)).rejects.toThrow(
      VendixHttpException,
    );
  });
});
