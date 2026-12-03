import * as nodeCrypto from 'crypto';
import { createHash, createHmac } from 'crypto';
import * as zlib from 'zlib';
import { VendixHttpException } from '../../../common/errors';
import type { CreateInvoiceDto } from '../../store/invoicing/dto/create-invoice.dto';
import { kitConfig } from '../../../testing/api-v1/api-v1-fiscal-kit';
import {
  ApiV1TestModeService,
  TEST_ID_MAX_LENGTH,
  TEST_SEED_MAX_BYTES,
} from './api-v1-test-mode.service';

/**
 * Attack surface of the simulated `test_` ids (P26, review r1 of #1534): an
 * id is only honored when the server signed it, it is never inflated beyond
 * 4 KB nor decoded beyond 2 KB, and a signed seed with wrong types is a 404,
 * never a 500. The forging helpers below re-implement the id format on
 * purpose (independently of the service) to prove that knowing the format
 * is not enough without the server secret.
 */
describe('ApiV1TestModeService · test_ ids', () => {
  const SECRET = 'server-secret-one';
  const ENV = { API_V1_TEST_ID_SECRET: SECRET, JWT_SECRET: 'jwt-one' };
  const store1 = { store_id: 1 };

  const svc = (env: Record<string, string | undefined> = ENV) =>
    new ApiV1TestModeService(kitConfig(env));

  /** Key the server derives: `API_V1_TEST_ID_SECRET`, else `JWT_SECRET`. */
  const keyOf = (env: Record<string, string | undefined>) => {
    const base = env.API_V1_TEST_ID_SECRET
      ? `own:${env.API_V1_TEST_ID_SECRET}`
      : `jwt:${env.JWT_SECRET}`;
    return createHash('sha256').update(`vendix:api-v1-test-id:v1:${base}`).digest();
  };
  const tagOf = (payload: string, key: Buffer) =>
    createHmac('sha256', key)
      .update(`api-v1-test-id:${payload}`)
      .digest()
      .subarray(0, 16)
      .toString('base64url');
  const payloadOf = (json: string | Buffer) =>
    zlib.deflateRawSync(typeof json === 'string' ? Buffer.from(json, 'utf8') : json).toString('base64url');
  /** An id signed with `key` over any JSON (what an attacker WITH the secret could do). */
  const signed = (json: string | Buffer, key = keyOf(ENV)) => {
    const payload = payloadOf(json);
    return `test_${payload}.${tagOf(payload, key)}`;
  };
  /** The seed JSON inside a genuine id. */
  const seedJsonOf = (id: string) =>
    zlib
      .inflateRawSync(Buffer.from(id.slice('test_'.length).split('.')[0], 'base64url'))
      .toString('utf8');

  const invoiceDto = (over: Record<string, unknown> = {}) =>
    ({
      issue_date: '2026-12-03',
      customer_name: 'Cliente Uno',
      customer_tax_id: '900123456',
      customer_email: 'cliente@example.com',
      items: [
        { description: 'Servicio', quantity: 2, unit_price: 1000, taxes: [{ tax_name: 'IVA', tax_rate: 19 }] },
      ],
      ...over,
    }) as unknown as CreateInvoiceDto;
  const issue = (s = svc(), key = 'idem-1', over: Record<string, unknown> = {}) => {
    const dto = invoiceDto(over);
    return s.invoice(store1, key, dto as unknown as Record<string, unknown>, dto);
  };

  /** Runs `fn` and returns the 404 it must throw (same code as a missing id). */
  const notFound = (fn: () => unknown) => {
    let err: unknown;
    try {
      fn();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VendixHttpException);
    const e = err as VendixHttpException;
    expect(e.getStatus()).toBe(404);
    expect((e.getResponse() as { error_code: string }).error_code).toBe('API_V1_DOCUMENT_NOT_FOUND');
  };

  let inflate: jest.SpyInstance;
  beforeEach(() => {
    inflate = jest.spyOn(zlib, 'inflateRawSync');
  });
  afterEach(() => jest.restoreAllMocks());

  it('an issued id is HMAC-SHA256 signed with the server secret and resolves to the same document', () => {
    const s = svc();
    const doc = issue(s);
    const [payload, tag] = doc.id.slice('test_'.length).split('.');
    expect(tag).toBe(tagOf(payload, keyOf(ENV)));
    const { emission: _e, ...stored } = doc;
    expect(s.find(store1, doc.id, ['invoice'])).toEqual(stored);
    // Another process of the same server (same secret) resolves it too.
    expect(svc().find(store1, doc.id, ['invoice'])).toEqual(stored);
  });

  it('an id forged with the old public-salt checksum is 404, without inflating', () => {
    const json = seedJsonOf(issue().id);
    const payload = payloadOf(json);
    const oldSum = createHash('sha256').update(`vdx-api-v1-test:${payload}`).digest('hex').slice(0, 12);
    inflate.mockClear();
    notFound(() => svc().find(store1, `test_${payload}.${oldSum}`, ['invoice']));
    expect(inflate).not.toHaveBeenCalled();
  });

  it('an id signed with another secret (another server, or JWT_SECRET while the own secret is set) is 404', () => {
    const json = seedJsonOf(issue().id);
    const other = { API_V1_TEST_ID_SECRET: 'another-secret', JWT_SECRET: 'jwt-one' };
    inflate.mockClear();
    notFound(() => svc().find(store1, signed(json, keyOf(other)), ['invoice']));
    notFound(() => svc().find(store1, signed(json, keyOf({ JWT_SECRET: 'jwt-one' })), ['invoice']));
    // A genuine id of another server.
    notFound(() => svc().find(store1, issue(svc(other)).id, ['invoice']));
    expect(inflate).not.toHaveBeenCalled();
  });

  it('without API_V1_TEST_ID_SECRET the key is derived from JWT_SECRET with its own label', () => {
    const env = { JWT_SECRET: 'jwt-two' };
    const doc = issue(svc(env));
    const [payload, tag] = doc.id.slice('test_'.length).split('.');
    expect(tag).toBe(tagOf(payload, keyOf(env)));
    // Not the JWT secret itself, nor any public constant.
    expect(tag).not.toBe(
      createHmac('sha256', 'jwt-two').update(`api-v1-test-id:${payload}`).digest().subarray(0, 16).toString('base64url'),
    );
    expect(svc(env).find(store1, doc.id, ['invoice']).number).toBe(doc.number);
    notFound(() => svc({ JWT_SECRET: 'jwt-three' }).find(store1, doc.id, ['invoice']));
  });

  it('without any server secret the key is random per process: nothing resolves elsewhere', () => {
    const a = svc({});
    const doc = issue(a);
    expect(a.find(store1, doc.id, ['invoice']).number).toBe(doc.number);
    notFound(() => svc({}).find(store1, doc.id, ['invoice']));
  });

  it('a genuine id (valid HMAC) of another store is 404', () => {
    const doc = svc().invoice({ store_id: 2 }, 'idem-1', {}, invoiceDto());
    notFound(() => svc().find(store1, doc.id, ['invoice']));
    expect(svc().find({ store_id: 2 }, doc.id, ['invoice']).id).toBe(doc.id);
  });

  it(`an id longer than ${TEST_ID_MAX_LENGTH} characters is 404 without verifying nor inflating it`, () => {
    // A real bomb: 4 MB of zeros, signed with the right secret.
    const bomb = signed(Buffer.alloc(4 * 1024 * 1024));
    expect(bomb.length).toBeGreaterThan(TEST_ID_MAX_LENGTH);
    const hmac = jest.spyOn(nodeCrypto, 'createHmac');
    notFound(() => svc().find(store1, bomb, ['invoice']));
    notFound(() => svc().find(store1, `test_${'A'.repeat(TEST_ID_MAX_LENGTH)}.x`, ['invoice']));
    expect(inflate).not.toHaveBeenCalled();
    expect(hmac).not.toHaveBeenCalled();
  });

  it(`a signed compression bomb under 2 KB stops inflating at ${TEST_SEED_MAX_BYTES} bytes (404)`, () => {
    const bomb = signed(`{"v":1,"s":1,"pad":"${' '.repeat(1_000_000)}"}`);
    expect(bomb.length).toBeLessThanOrEqual(TEST_ID_MAX_LENGTH);
    notFound(() => svc().find(store1, bomb, ['invoice']));
    expect(inflate).toHaveBeenCalledTimes(1);
    expect(inflate.mock.calls[0][1]).toEqual({ maxOutputLength: TEST_SEED_MAX_BYTES });
    expect(inflate.mock.results[0].type).toBe('throw');
  });

  it('a signed seed with any field of the wrong type is 404, never a 500', () => {
    const good = JSON.parse(seedJsonOf(issue().id)) as Record<string, unknown>;
    const bad: Array<Record<string, unknown> | unknown> = [
      { ...good, v: 2 },
      { ...good, s: '1' },
      { ...good, s: 1.5 },
      { ...good, k: 'receipt' },
      { ...good, h: 12345 },
      { ...good, h: 'zz' },
      { ...good, d: 'ayer' },
      { ...good, dd: 20261203 },
      { ...good, c: 7 },
      { ...good, c: 'COPX' },
      { ...good, n: 42 },
      { ...good, n: 'x'.repeat(500) },
      { ...good, n: 'Cliente\u0000Uno' },
      { ...good, t: { $ne: null } },
      { ...good, e: ['a@b.co'] },
      { ...good, st: '2000' },
      { ...good, tx: null },
      { ...good, tt: 1e308 },
      { ...good, cc: 'LARGO' },
      { ...good, i: { ...good } },
      { ...good, k: 'credit_note' },
      null,
      [good],
      'texto',
    ];
    for (const seed of bad) {
      notFound(() => svc().find(store1, signed(JSON.stringify(seed)), ['invoice', 'credit_note']));
    }
    // Not JSON at all.
    notFound(() => svc().find(store1, signed('{"v":1,'), ['invoice']));
  });

  it('every id fits 2 KB even with the longest texts; a note keeps the invoice id and its customer', () => {
    const s = svc();
    const worst = issue(s, 'k'.repeat(80), {
      customer_name: `\u0007\uD800${'€'.repeat(130)}`,
      customer_tax_id: '9'.repeat(200),
      customer_email: `${'ñ'.repeat(200)}@example.com`,
      currency: 'COP',
    });
    expect(worst.id.length).toBeLessThanOrEqual(TEST_ID_MAX_LENGTH);
    expect(worst.customer.name).toHaveLength(119);
    expect(worst.customer.name).not.toMatch(/[\u0000-\u001f\uD800-\uDFFF]/);
    expect(worst.customer.tax_id).toHaveLength(30);
    expect(worst.customer.email).toHaveLength(120);

    const note = s.note('credit_note', store1, 'n'.repeat(80), { x: 1 }, { note_concept_code: '2' }, worst.id);
    expect(note.id.length).toBeLessThanOrEqual(TEST_ID_MAX_LENGTH);
    expect(note.related_invoice_id).toBe(worst.id);
    expect(note.customer).toEqual(worst.customer);
    const { emission: _e, ...stored } = note;
    expect(s.find(store1, note.id, ['credit_note'])).toEqual(stored);
  });

  it('a simulated note carries the totals of its own items (the invoice tax ratio applied); without items, the whole invoice', () => {
    const s = svc();
    const inv = issue(s);
    expect(inv).toMatchObject({ subtotal: 2000, tax_total: 380, total: 2380 });
    const partial = s.note(
      'credit_note',
      store1,
      'nc-1',
      { a: 1 },
      { items: [{ source_invoice_item_id: 1, quantity: 1, unit_price: 500 }] },
      inv.id,
    );
    expect(partial).toMatchObject({ subtotal: 500, tax_total: 95, total: 595 });
    const full = s.note('debit_note', store1, 'nd-1', { a: 2 }, {}, inv.id);
    expect(full).toMatchObject({ subtotal: 2000, tax_total: 380, total: 2380 });
  });

  it('a note on an oversized, forged or foreign related id is 404', () => {
    const s = svc();
    const inv = issue(s);
    const json = seedJsonOf(inv.id);
    for (const related of [
      `test_${'A'.repeat(TEST_ID_MAX_LENGTH)}.x`,
      signed(json, keyOf({ API_V1_TEST_ID_SECRET: 'other' })),
      svc().invoice({ store_id: 2 }, 'idem-1', {}, invoiceDto()).id,
      5,
    ]) {
      notFound(() => s.note('credit_note', store1, 'nc-x', {}, {}, related));
    }
  });
});
