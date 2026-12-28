import { Readable } from 'node:stream';
import { normalizeForwarder } from './email-headers.util';
import { NOTICE_RAW_MAX_BYTES, PaymentNoticeReceiverService } from './payment-notice-receiver.service';
import type { PaymentNoticeDelivery } from './payment-notice.types';
import { EmailSignatureVerifierService } from './email-signature-verifier.service';
import { readFixture } from './__tests__/fixtures';

const LOCAL = 'pagos-00112233445566778899aabbccddeeff';
const DOMAIN = 'recepcion.vendix.online';
const BANK_FROM = 'Alertas y Notificaciones <alertasynotificaciones@notificacionesbancolombia.com>';
const RECEIVED = new Date('2026-12-08T19:33:00.000Z');

interface Opts {
  source?: Record<string, unknown>;
  others?: any[];
  twins?: any[];
  /** Tiendas con el asistente encendido. */
  on?: number[];
  settings?: any | null;
  bankAccounts?: any[];
  seenSes?: boolean;
  seenHash?: boolean;
  createError?: unknown;
  verify?: any;
}

function build(opts: Opts = {}) {
  const settings =
    opts.settings === undefined
      ? { id: 5, store_id: 3, enabled: true, notices_email_enabled: true, authorized_forwarder_email: 'owner@gmail.com' }
      : opts.settings;
  const created: any[] = [];
  const source = settings && {
    id: 11, organization_id: 2, scope: 'store', store_id: 3, name: 'Correo principal', status: 'active', is_primary: true,
    email: settings.authorized_forwarder_email, mailbox_local_part: LOCAL, mailbox_domain: DOMAIN,
    stores: [{ store_id: 3 }], accounts: [{ bank_account_id: 7 }], ...opts.source,
  };
  const unscoped: any = {
    payment_notice_sources: {
      findFirst: jest.fn(async () => source),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => [source, ...(opts.others ?? [])]),
    },
    payment_notice_holds: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    payment_assistant_settings: {
      findFirst: jest.fn(async () => (settings?.enabled && settings.notices_email_enabled ? { store_id: 3 } : null)),
      findMany: jest.fn(async () => (opts.on ?? [3, 4]).map((store_id) => ({ store_id }))),
    },
    stores: { findFirst: jest.fn(async () => ({ organization_id: 2 })), findMany: jest.fn(async () => [{ id: 3 }, { id: 4 }]) },
  };
  const scoped: any = {
    withoutScope: () => unscoped,
    bank_payment_notices: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.ses_message_id) return opts.seenSes ? { id: 1 } : null;
        return opts.seenHash ? { id: 2 } : null;
      }),
      create: jest.fn(async ({ data }: any) => {
        if (opts.createError) throw opts.createError;
        created.push(data);
        return { id: 50 };
      }),
      findMany: jest.fn(async () => opts.twins ?? []),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    payment_notice_source_stores: {
      findMany: jest.fn(async () => [source, ...(opts.others ?? [])].map((each) => ({ source: each }))),
    },
    payment_assistant_settings: { updateMany: jest.fn(async () => ({ count: 1 })) },
    bank_accounts: { findMany: jest.fn(async () => opts.bankAccounts ?? []) },
  };
  // The notice is saved without the store scope: the copy may be in another store.
  Object.assign(unscoped, {
    bank_payment_notices: scoped.bank_payment_notices,
    bank_accounts: scoped.bank_accounts,
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async (fn: any) => fn(unscoped)),
  });
  const encryption: any = { encrypt: jest.fn(() => 'cipher-only') };
  const verifier: any = {
    verify:
      opts.verify ??
      jest.fn(async () => ({ method: 'dkim', verified: true, signing_domain: 'notificacionesbancolombia.com', reason: 'ok' })),
  };
  const holds: any = {
    alreadySeen: jest.fn(async () => false),
    deliver: jest.fn(async () => ({ status: 'accepted', notice_id: null, kind: 'notice' })),
    settled: jest.fn(async (saved: any) => (saved.hold_id == null ? saved.id : null)),
  };
  const service = new PaymentNoticeReceiverService(scoped, encryption, verifier, holds);
  return { service, scoped, unscoped, created, encryption, verifier, holds };
}

function delivery(raw: Buffer | (() => Promise<Readable>), over: Partial<PaymentNoticeDelivery> = {}): PaymentNoticeDelivery {
  return {
    recipient: `${LOCAL}@${DOMAIN}`,
    ses_message_id: 'ses-1',
    from_header: BANK_FROM,
    envelope_sender: 'owner+caf_=target@gmail.com',
    spf_status: 'PASS',
    received_at: RECEIVED,
    raw_bucket: 'bucket',
    raw_key: 'raw/ses-1',
    facts: { virus_status: 'PASS', spam_status: 'PASS', gmail_authenticated: false },
    openRaw: typeof raw === 'function' ? raw : jest.fn(async () => Readable.from([raw])),
    ...over,
  };
}

const bankMail = () => readFixture('bancolombia-a-text.eml');

describe('normalizeForwarder', () => {
  it('lowercases and drops the +tag', () => {
    expect(normalizeForwarder('Owner+caf_=target@Gmail.com')).toBe('owner@gmail.com');
    expect(normalizeForwarder('Owner <OWNER@gmail.com>')).toBe('owner@gmail.com');
    expect(normalizeForwarder(null)).toBeNull();
    expect(normalizeForwarder('not an address')).toBeNull();
  });
});

describe('PaymentNoticeReceiverService', () => {
  it('ignores an address that is not a pagos- alias or whose mailbox is unknown', async () => {
    const h = build({ settings: null });
    expect(await h.service.receive(delivery(bankMail()))).toEqual({ status: 'ignored' });
    expect(await h.service.receive(delivery(bankMail(), { recipient: `flujos-00112233445566778899aabbccddeeff@${DOMAIN}` }))).toEqual({ status: 'ignored' });
    expect(h.created).toHaveLength(0);
    expect(h.scoped.bank_payment_notices.create).not.toHaveBeenCalled();
  });

  it.each([
    ['assistant off', { enabled: false, notices_email_enabled: true }],
    ['notices email off', { enabled: true, notices_email_enabled: false }],
  ])('ignores and stores nothing when %s', async (_n, flags) => {
    const h = build({ settings: { id: 5, store_id: 3, authorized_forwarder_email: null, ...flags } });
    const d = delivery(bankMail());
    expect(await h.service.receive(d)).toEqual({ status: 'ignored' });
    expect(d.openRaw).not.toHaveBeenCalled();
    expect(h.scoped.bank_payment_notices.create).not.toHaveBeenCalled();
    expect(h.scoped.payment_assistant_settings.updateMany).not.toHaveBeenCalled();
  });

  it('looks the mailbox up by local part and domain', async () => {
    const h = build();
    await h.service.receive(delivery(bankMail()));
    expect(h.unscoped.payment_notice_sources.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { mailbox_local_part: LOCAL, mailbox_domain: DOMAIN } }),
    );
  });

  it('discards a mail that is not from a supported bank without reading or keeping its content', async () => {
    const h = build();
    const d = delivery(readFixture('not-a-bank.eml'), { from_header: 'Tienda <ventas@tienda-ejemplo.co>' });
    expect(await h.service.receive(d)).toEqual({ status: 'discarded' });
    expect(d.openRaw).not.toHaveBeenCalled();
    expect(h.verifier.verify).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(1);
    expect(h.created[0]).toMatchObject({
      store_id: 3, status: 'discarded', status_reason: 'not_bank_sender', parse_status: 'none',
      bank: null, amount: null, occurred_at: null, destination_account_last4: null, payer_name: null,
      reference: null, raw_bucket: null, raw_key: null, raw_expires_at: null, signature_verified: false,
      ses_message_id: 'ses-1', received_at: RECEIVED,
    });
    expect(JSON.stringify(h.created[0])).not.toMatch(/tienda-ejemplo|Oferta|transferencia|JUAN/i);
  });

  it.each([
    ['forwarded by hand by the authorized person', 'Dueña <Owner@gmail.com>', 'manual_forward'],
    ['sent by a bank that is not supported yet', 'Avisos <avisos@davivienda.example>', 'bank_not_supported'],
  ])('explains the refusal of a mail %s, without reading it', async (_n, from_header, reason) => {
    const h = build();
    const d = delivery(bankMail(), { from_header });
    expect(await h.service.receive(d)).toEqual({ status: 'discarded' });
    expect(d.openRaw).not.toHaveBeenCalled();
    expect(h.created[0]).toMatchObject({ status: 'discarded', status_reason: reason, bank: null, raw_key: null });
  });

  it('does not treat a lookalike domain as a bank', async () => {
    const h = build();
    const d = delivery(bankMail(), { from_header: 'X <a@notificacionesbancolombia.com.evil.example>' });
    expect(await h.service.receive(d)).toEqual({ status: 'discarded' });
    expect(h.created[0].status_reason).toBe('not_bank_sender');
  });

  it('discards virus and spam verdicts with no content', async () => {
    const virus = build();
    await virus.service.receive(delivery(bankMail(), { facts: { virus_status: 'FAIL', spam_status: 'PASS', gmail_authenticated: false } }));
    expect(virus.created[0]).toMatchObject({ status: 'discarded', status_reason: 'virus', raw_key: null, amount: null });
    const unknown = build();
    await unknown.service.receive(delivery(bankMail(), { facts: { virus_status: 'UNKNOWN', spam_status: 'PASS', gmail_authenticated: false } }));
    expect(unknown.created[0].status_reason).toBe('virus');
    const spam = build();
    const d = delivery(bankMail(), { facts: { virus_status: 'PASS', spam_status: 'FAIL', gmail_authenticated: false } });
    await spam.service.receive(d);
    expect(spam.created[0]).toMatchObject({ status: 'discarded', status_reason: 'spam', raw_key: null });
    expect(d.openRaw).not.toHaveBeenCalled();
  });

  it('discards a raw mail over the hard cap without keeping content', async () => {
    const h = build();
    const big = Buffer.concat([bankMail(), Buffer.alloc(NOTICE_RAW_MAX_BYTES, 65)]);
    expect(await h.service.receive(delivery(big))).toEqual({ status: 'discarded' });
    expect(h.created[0]).toMatchObject({ status: 'discarded', status_reason: 'too_large', raw_key: null, amount: null });
    expect(h.verifier.verify).not.toHaveBeenCalled();
  });

  it('stores a trusted parsed notice as unassigned with amount, last4 and payer', async () => {
    const h = build();
    expect(await h.service.receive(delivery(bankMail()))).toEqual({ status: 'accepted', notice_id: 50, kind: 'notice' });
    expect(h.verifier.verify).toHaveBeenCalledWith(expect.any(Buffer), {
      allowed_domains: ['notificacionesbancolombia.com', 'an.notificacionesbancolombia.com'],
    });
    expect(h.created[0]).toMatchObject({
      store_id: 3, status: 'unassigned', bank: 'bancolombia', amount: 150000, currency: 'COP',
      occurred_at: new Date('2026-12-08T19:32:00.000Z'), destination_account_last4: '1234', payer_name: 'JUAN PEREZ GOMEZ',
      parse_status: 'template', signature_method: 'dkim', signature_verified: true,
      signing_domain: 'notificacionesbancolombia.com', forwarder_authorized: true, status_reason: null,
      ses_message_id: 'ses-1', raw_bucket: 'bucket', raw_key: 'raw/ses-1', received_at: RECEIVED,
      raw_expires_at: new Date(RECEIVED.getTime() + 30 * 86_400_000),
    });
    expect(h.created[0].content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.scoped.payment_assistant_settings.updateMany).toHaveBeenCalledWith({
      where: { store_id: 3 }, data: { last_notice_at: expect.any(Date) },
    });
  });

  it('reads the HTML-only variant', async () => {
    const h = build();
    await h.service.receive(delivery(readFixture('bancolombia-b-html-only.eml')));
    expect(h.created[0]).toMatchObject({ status: 'unassigned', amount: 150000, parse_status: 'template', payer_name: 'JUAN PEREZ' });
  });

  it('D18: reads the HTML part when the text part is a stub (multipart, quoted-printable, table layout)', async () => {
    const h = build();
    await h.service.receive(delivery(readFixture('bancolombia-d-multipart-stub.eml')));
    expect(h.created[0]).toMatchObject({
      status: 'unassigned', parse_status: 'template', amount: 1234567.89,
      occurred_at: new Date('2026-12-08T19:32:00.000Z'), destination_account_last4: '1234', payer_name: 'ANA RUIZ',
    });
  });

  it('D18: a notice without a readable destination account is kept as partial for manual review, with its original', async () => {
    const h = build();
    expect(await h.service.receive(delivery(readFixture('bancolombia-e-no-account.eml')))).toMatchObject({ status: 'accepted' });
    expect(h.created[0]).toMatchObject({
      status: 'unassigned', parse_status: 'partial', amount: 150000, destination_account_last4: null,
      raw_bucket: 'bucket', raw_key: 'raw/ses-1', raw_expires_at: new Date(RECEIVED.getTime() + 30 * 86_400_000),
    });
  });

  it('marks an unsigned notice as untrusted with reason unsigned', async () => {
    const verify = jest.fn(async () => ({ method: 'none', verified: false, signing_domain: null, reason: 'no_signature' }));
    const h = build({ verify });
    expect(await h.service.receive(delivery(bankMail()))).toMatchObject({ status: 'accepted', kind: 'notice' });
    expect(h.created[0]).toMatchObject({
      status: 'untrusted', status_reason: 'unsigned', signature_verified: false, signature_method: 'none',
      amount: 150000, forwarder_authorized: true,
    });
  });

  it('marks a signed notice from an unauthorized forwarder as untrusted', async () => {
    const h = build();
    await h.service.receive(delivery(bankMail(), { envelope_sender: 'stranger@gmail.com' }));
    expect(h.created[0]).toMatchObject({ status: 'untrusted', status_reason: 'forwarder_not_authorized', signature_verified: true, forwarder_authorized: false });
  });

  it('is untrusted when no authorized forwarder is configured', async () => {
    const h = build({ settings: { id: 5, store_id: 3, enabled: true, notices_email_enabled: true, authorized_forwarder_email: null } });
    await h.service.receive(delivery(bankMail()));
    expect(h.created[0]).toMatchObject({ status: 'untrusted', status_reason: 'forwarder_not_authorized', forwarder_authorized: false });
  });

  it('never trusts the unsigned X-Forwarded-For header to authorize the forwarder', async () => {
    const h = build();
    const raw = Buffer.concat([Buffer.from('X-Forwarded-For: owner@gmail.com target@recepcion.vendix.online\r\n'), bankMail()]);
    await h.service.receive(delivery(raw, { envelope_sender: 'bounce@other.example' }));
    expect(h.created[0]).toMatchObject({ status: 'untrusted', status_reason: 'forwarder_not_authorized', forwarder_authorized: false });
  });

  it('marks the notice untrusted when SES did not pass SPF for the forwarder', async () => {
    const h = build();
    await h.service.receive(delivery(bankMail(), { spf_status: 'FAIL' }));
    expect(h.created[0]).toMatchObject({ status: 'untrusted', status_reason: 'forwarder_not_authorized', forwarder_authorized: false });
  });

  describe('Nequi (QUI-1450)', () => {
    const nequiMail = () => readFixture('nequi-a-breb.eml');
    const from = { from_header: 'notificaciones@nequi.com.co' };
    const nequi = { id: 7, account_number: '3001234567', bank_name: 'Nequi' };
    const signed = (signed_recipient: string | null) =>
      jest.fn(async () => ({ method: 'dkim', verified: true, signing_domain: 'firma.example', reason: 'ok', signed_recipient }));

    it('today, with no confirmed signing domain, the real verifier leaves it untrusted and without account', async () => {
      const real = new EmailSignatureVerifierService(async () => { throw new Error('no DNS'); });
      const h = build({ bankAccounts: [nequi], verify: jest.fn((raw: Buffer, o: any) => real.verify(raw, o)) });
      expect(await h.service.receive(delivery(nequiMail(), from))).toMatchObject({ status: 'accepted' });
      expect(h.created[0]).toMatchObject({
        status: 'untrusted', status_reason: 'unsigned', bank: 'nequi', parse_status: 'template', amount: 40000,
        occurred_at: new Date('2026-12-09T01:56:00.000Z'), payer_name: 'ANA RUIZ', payer_bank: 'Daviplata',
        reference: null, destination_account_last4: null,
      });
    });

    it('signed and addressed to the owner, with a single Nequi account: the account is proven', async () => {
      const h = build({ bankAccounts: [nequi, { id: 8, account_number: '99-1234', bank_name: 'Bancolombia' }], verify: signed('owner@gmail.com') });
      await h.service.receive(delivery(nequiMail(), from));
      expect(h.created[0]).toMatchObject({ status: 'unassigned', destination_account_last4: '4567' });
    });

    it.each([
      ['two Nequi accounts', [nequi, { id: 8, account_number: '3007654321', bank_name: 'NEQUI' }], 'owner@gmail.com'],
      ['another account that may be Nequi', [nequi, { id: 8, account_number: '3007654321', bank_name: 'Ana Ruiz' }], 'owner@gmail.com'],
      ['the only one is not a destination account', [{ ...nequi, id: 9 }], 'owner@gmail.com'],
      ['another recipient', [nequi], 'otra@gmail.com'],
      ['a recipient the signature does not cover', [nequi], null],
    ])('%s: the account stays unproven', async (_name, bankAccounts, recipient) => {
      const h = build({ bankAccounts, verify: signed(recipient) });
      await h.service.receive(delivery(nequiMail(), from));
      expect(h.created[0]).toMatchObject({ status: 'unassigned', parse_status: 'template', destination_account_last4: null });
    });

    it('sent money, withdrawals, codes and marketing are discarded; other Nequi senders are not a bank', async () => {
      for (const body of [
        'Enviaste 40.000 a ANA RUIZ el 8 de diciembre de 2026 a las 8:56 p.m.',
        'Sacaste 40.000 en un cajero.',
        'Tu codigo es 123456. No lo compartas.',
        'Invita a tus amigos y recibe $10.000 de regalo.',
      ]) {
        const h = build();
        const raw = Buffer.from(`From: <notificaciones@nequi.com.co>\r\nSubject: Nequi\r\nMessage-ID: <n@x>\r\n\r\n${body}\r\n`);
        expect(await h.service.receive(delivery(raw, from))).toEqual({ status: 'discarded' });
        expect(h.created[0]).toMatchObject({ status_reason: 'not_payment_notice', raw_key: null });
      }
      const h = build();
      await h.service.receive(delivery(nequiMail(), { from_header: 'notificaciones@nequi.com.co.evil.example' }));
      expect(h.created[0].status_reason).toBe('not_bank_sender');
    });

    it('money received in a format not seen yet (Nequi to Nequi) is kept for review', async () => {
      const h = build();
      const raw = Buffer.from('From: <notificaciones@nequi.com.co>\r\nSubject: Nequi\r\nMessage-ID: <n2@x>\r\n\r\nTe enviaron 40.000 desde otro Nequi.\r\n');
      await h.service.receive(delivery(raw, from));
      expect(h.created[0]).toMatchObject({ bank: 'nequi', parse_status: 'unrecognized', amount: null });
    });
  });

  it('stores an unrecognized format as a hint without amount', async () => {
    const h = build();
    await h.service.receive(delivery(readFixture('unknown-format.eml')));
    expect(h.created[0]).toMatchObject({
      status: 'unassigned', parse_status: 'unrecognized', amount: null, occurred_at: null,
      destination_account_last4: null, payer_name: null, reference: null, bank: 'bancolombia',
    });
  });

  it('discards bank-domain mail that is not a money movement (marketing) without keeping the original', async () => {
    const h = build();
    const unknown = readFixture('unknown-format.eml').toString('utf8');
    const marketing = Buffer.from(
      unknown
        .replace('Message-ID: <fx-u@', 'Message-ID: <fx-mkt@')
        .replace(/\r?\n\r?\n[\s\S]*$/, '\r\n\r\nConoce nuestras nuevas tarjetas de credito y beneficios exclusivos. Actualiza tus datos en la app.\r\n'),
    );
    expect(await h.service.receive(delivery(marketing))).toEqual({ status: 'discarded' });
    expect(h.created[0]).toMatchObject({ status: 'discarded', status_reason: 'not_payment_notice', parse_status: 'none', amount: null, raw_key: null });
  });

  it('stores a Gmail forwarding code encrypted on its mail and creates no notice', async () => {
    const h = build();
    const raw = Buffer.from(
      'From: Gmail Team <forwarding-noreply@google.com>\r\nTo: x@y.z\r\nSubject: Confirmacion\r\nMessage-ID: <g1@google.com>\r\nContent-Type: text/plain\r\n\r\nowner@gmail.com has requested to automatically forward mail.\r\nConfirmation code: 123456789\r\n',
    );
    const d = delivery(raw, {
      from_header: 'Gmail Team <forwarding-noreply@google.com>',
      facts: { virus_status: 'PASS', spam_status: 'PASS', gmail_authenticated: true },
    });
    expect(await h.service.receive(d)).toEqual({ status: 'accepted', notice_id: null, kind: 'gmail_code' });
    expect(h.encryption.encrypt).toHaveBeenCalledWith('123456789');
    const call = h.unscoped.payment_notice_sources.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 11, status: { not: 'removed' } });
    expect(call.data.gmail_code_encrypted).toBe('cipher-only');
    expect(JSON.stringify(call)).not.toContain('123456789');
    expect(call.data.gmail_code_expires_at.getTime() - call.data.gmail_code_received_at.getTime()).toBe(24 * 3600 * 1000);
    expect(h.scoped.bank_payment_notices.create).not.toHaveBeenCalled();
  });

  const gmailLinkMail = (link: string, type = 'text/plain', gmail_authenticated = true) =>
    delivery(
      Buffer.from(
        `From: Gmail Team <forwarding-noreply@google.com>\r\nSubject: Confirmacion\r\nMessage-ID: <g2@google.com>\r\nContent-Type: ${type}\r\n\r\n${link}\r\n`,
      ),
      {
        from_header: 'Gmail Team <forwarding-noreply@google.com>',
        facts: { virus_status: 'PASS', spam_status: 'PASS', gmail_authenticated },
      },
    );

  it.each([
    ['text', 'https://mail-settings.google.com/mail/vf-tok\r\nCancel: https://mail-settings.google.com/mail/uf-tok', 'text/plain'],
    ['html', '<p>Hola</p><a href="https://mail-settings.google.com/mail/vf-tok">Confirmar</a>', 'text/html'],
  ])('without a code keeps the Google confirmation link encrypted (%s)', async (_name, body, type) => {
    const h = build();
    expect(await h.service.receive(gmailLinkMail(body, type))).toEqual({ status: 'accepted', notice_id: null, kind: 'gmail_code' });
    expect(h.encryption.encrypt).toHaveBeenCalledWith('https://mail-settings.google.com/mail/vf-tok');
    expect(JSON.stringify(h.unscoped.payment_notice_sources.updateMany.mock.calls)).not.toContain('vf-tok');
    expect(h.created).toHaveLength(0);
  });

  it('discards a foreign link and a link from an unauthenticated sender', async () => {
    for (const mail of [
      gmailLinkMail('https://evil.example/mail/vf-tok'),
      gmailLinkMail('https://mail-settings.google.com/mail/vf-tok', 'text/plain', false),
    ]) {
      const h = build();
      expect(await h.service.receive(mail)).toEqual({ status: 'discarded' });
      expect(h.encryption.encrypt).not.toHaveBeenCalled();
    }
  });

  it('does not store a code from a Gmail sender that was not authenticated', async () => {
    const h = build();
    const d = delivery(Buffer.from('From: x\r\n\r\nforward\r\nConfirmation code: 123456\r\n'), {
      from_header: 'forwarding-noreply@google.com',
      facts: { virus_status: 'PASS', spam_status: 'PASS', gmail_authenticated: false },
    });
    expect(await h.service.receive(d)).toEqual({ status: 'discarded' });
    expect(h.encryption.encrypt).not.toHaveBeenCalled();
    expect(h.created[0].status_reason).toBe('not_bank_sender');
  });

  it('returns duplicate for a known SES message id without reading the mail', async () => {
    const h = build({ seenSes: true });
    const d = delivery(bankMail());
    expect(await h.service.receive(d)).toEqual({ status: 'duplicate' });
    expect(d.openRaw).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(0);
  });

  it('returns duplicate for the same content under another SES id', async () => {
    const h = build({ seenHash: true });
    expect(await h.service.receive(delivery(bankMail()))).toEqual({ status: 'duplicate' });
    expect(h.created).toHaveLength(0);
  });

  it('returns duplicate on a unique violation when creating', async () => {
    const h = build({ createError: Object.assign(new Error('unique'), { code: 'P2002' }) });
    expect(await h.service.receive(delivery(bankMail()))).toEqual({ status: 'duplicate' });
  });

  it('rethrows transient failures so the delivery is retried', async () => {
    const storage = build();
    await expect(storage.service.receive(delivery(async () => { throw new Error('S3 timeout'); }))).rejects.toThrow();
    const db = build({ createError: Object.assign(new Error('db down'), { name: 'PrismaClientInitializationError' }) });
    await expect(db.service.receive(delivery(bankMail()))).rejects.toThrow('db down');
    const lookup = build();
    lookup.scoped.bank_payment_notices.findFirst.mockRejectedValueOnce(Object.assign(new Error('conn'), { name: 'PrismaClientKnownRequestError', code: 'P1001' }));
    await expect(lookup.service.receive(delivery(bankMail()))).rejects.toThrow('conn');
  });

  it('never throws for an unexpected error that is not transient', async () => {
    const h = build({ verify: jest.fn(async () => { throw new TypeError('bug'); }) });
    expect(await h.service.receive(delivery(bankMail()))).toEqual({ status: 'discarded' });
  });

  describe('several mails (QUI-1467)', () => {
    const activated = (h: ReturnType<typeof build>) =>
      h.unscoped.payment_notice_sources.updateMany.mock.calls.filter(([call]: any) => call.data.status === 'active');

    it('the first authentic notice confirms a new mail, and it already counts', async () => {
      const h = build({ source: { status: 'pending' } });
      await h.service.receive(delivery(bankMail()));
      expect(h.created[0]).toMatchObject({ status: 'unassigned', source_id: 11 });
      expect(activated(h)[0][0].where).toEqual({ id: 11, status: 'pending', email: 'owner@gmail.com' });
    });

    it.each(['paused', 'removed'])('a %s mail stops counting right away', async (status) => {
      const h = build({ source: { status } });
      await h.service.receive(delivery(bankMail()));
      expect(h.created[0]).toMatchObject({ status: 'untrusted', status_reason: `source_${status}` });
      expect(activated(h)).toHaveLength(0);
    });

    it('nothing else is kept from a removed mail', async () => {
      const h = build({ source: { status: 'removed' } });
      expect(await h.service.receive(delivery(bankMail(), { from_header: 'x@tienda-ejemplo.co' }))).toEqual({ status: 'discarded' });
      expect(h.created).toHaveLength(0);
    });

    it('an authentic notice from a mail that is not listed is not used, and it is offered', async () => {
      const h = build({ source: { status: 'pending' } });
      await h.service.receive(delivery(bankMail(), { envelope_sender: 'otro+caf_=x@gmail.com' }));
      expect(h.created[0]).toMatchObject({ status: 'untrusted', unlisted_forwarder_email: 'otro@gmail.com' });
      expect(activated(h)).toHaveLength(0);
      const unsigned = build({ verify: jest.fn(async () => ({ method: 'none', verified: false, signing_domain: null, reason: 'x' })) });
      await unsigned.service.receive(delivery(bankMail(), { envelope_sender: 'otro@gmail.com' }));
      expect(unsigned.created[0]).not.toHaveProperty('unlisted_forwarder_email');
    });

    it('a listed mail that forwards to the address of another one is explained, not offered', async () => {
      const h = build({ others: [{ id: 12, email: 'Otro@gmail.com', stores: [{ store_id: 3 }], accounts: [] }] });
      await h.service.receive(delivery(bankMail(), { envelope_sender: 'otro+caf_=x@gmail.com' }));
      expect(h.created[0]).toMatchObject({ status: 'untrusted', status_reason: 'other_mailbox', forwarder_authorized: false });
      expect(h.created[0]).not.toHaveProperty('unlisted_forwarder_email');
    });

    it('the same payment through a second mail is kept as a copy that validates nothing', async () => {
      const h = build({
        source: { id: 12, is_primary: false },
        twins: [{ id: 40, status: 'assigned', bank: 'bancolombia', destination_account_last4: '1234', payer_name: 'JUAN PEREZ' }],
      });
      expect(await h.service.receive(delivery(bankMail()))).toMatchObject({ status: 'accepted' });
      expect(h.created[0]).toMatchObject({ status: 'discarded', status_reason: 'duplicate_source', duplicate_of_notice_id: 40 });
    });

    it('the same payment already used in another store of the organization is a copy too', async () => {
      const h = build({
        source: { id: 12, is_primary: false },
        twins: [{ id: 41, store_id: 4, status: 'assigned', bank: 'bancolombia', destination_account_last4: '1234', payer_name: null }],
      });
      await h.service.receive(delivery(bankMail()));
      expect(h.scoped.bank_payment_notices.findMany.mock.calls[0][0].where.store_id).toEqual({ in: [3, 4] });
      expect(h.created[0]).toMatchObject({ store_id: 3, status: 'discarded', duplicate_of_notice_id: 41 });
    });

    it('between two that cannot be proven, the one from a paused mail gives way to the one that is listening', async () => {
      const receive = async (status_reason: string) => {
        const h = build({
          source: { id: 12, is_primary: false },
          twins: [{ id: 40, store_id: 3, status: 'untrusted', status_reason, bank: 'nequi', destination_account_last4: null, payer_name: 'ANA RUIZ' }],
          verify: jest.fn(async () => ({ method: 'none', verified: false, signing_domain: null, reason: 'x' })),
        });
        await h.service.receive(delivery(readFixture('nequi-a-breb.eml'), { from_header: 'notificaciones@nequi.com.co' }));
        return h;
      };
      const paused = await receive('source_paused');
      expect(paused.created[0]).toMatchObject({ status: 'untrusted' });
      expect(paused.scoped.bank_payment_notices.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'discarded', duplicate_of_notice_id: 50 }) }),
      );
      expect((await receive('unsigned')).created[0]).toMatchObject({ status: 'discarded', duplicate_of_notice_id: 40 });
    });

    it('without the account in the notice, another store is the same payment only if it sees an account of this mail', async () => {
      const account = { id: 7, store_id: 3, account_number: '3001234567', bank_name: 'Nequi', available_in_all_stores: true };
      const receive = async (assigned: number[]) => {
        const h = build({
          source: { id: 12, is_primary: false },
          bankAccounts: [{ ...account, store_assignments: assigned.map((store_id) => ({ store_id })) }],
          twins: [{ id: 41, store_id: 4, status: 'assigned', bank: 'nequi', destination_account_last4: null, payer_name: 'ANA RUIZ' }],
          verify: jest.fn(async () => ({ method: 'none', verified: false, signing_domain: null, reason: 'x' })),
        });
        await h.service.receive(delivery(readFixture('nequi-a-breb.eml'), { from_header: 'notificaciones@nequi.com.co' }));
        return h.created[0];
      };
      expect(await receive([4])).toMatchObject({ status: 'discarded', duplicate_of_notice_id: 41 });
      expect(await receive([])).toMatchObject({ status: 'untrusted' });
    });

    it('Nequi stays proven after removing the other mail that had its own Nequi account', async () => {
      const nequi = (id: number) => ({ id, account_number: `300123456${id}`, bank_name: 'Nequi' });
      const h = build({
        bankAccounts: [nequi(7), nequi(8)],
        others: [{ id: 12, status: 'removed', is_primary: false, stores: [{ store_id: 3 }], accounts: [{ bank_account_id: 8 }] }],
        verify: jest.fn(async () => ({
          method: 'dkim', verified: true, signing_domain: 'firma.example', reason: 'ok', signed_recipient: 'owner@gmail.com',
        })),
      });
      await h.service.receive(delivery(readFixture('nequi-a-breb.eml'), { from_header: 'notificaciones@nequi.com.co' }));
      expect(h.created[0]).toMatchObject({ destination_account_last4: '4567' });
    });

    it('Nequi in one mail is proven even if another mail has its own Nequi account', async () => {
      const nequi = (id: number) => ({ id, account_number: `300123456${id}`, bank_name: 'Nequi' });
      const h = build({
        bankAccounts: [nequi(7), nequi(8)],
        others: [{ id: 12, status: 'active', is_primary: false, stores: [{ store_id: 3 }], accounts: [{ bank_account_id: 8 }] }],
        verify: jest.fn(async () => ({
          method: 'dkim', verified: true, signing_domain: 'firma.example', reason: 'ok', signed_recipient: 'owner@gmail.com',
        })),
      });
      await h.service.receive(delivery(readFixture('nequi-a-breb.eml'), { from_header: 'notificaciones@nequi.com.co' }));
      expect(h.created[0]).toMatchObject({ destination_account_last4: '4567' });
    });

    it('a mail shared by several stores is delivered by the holds service, not stored here', async () => {
      const shared = { scope: 'organization', store_id: null, stores: [{ store_id: 3 }, { store_id: 4 }] };
      const h = build({ source: shared });
      await h.service.receive(delivery(bankMail()));
      expect(h.holds.deliver).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'unassigned', amount: 150000 }) }),
      );
      expect(h.created).toHaveLength(0);
      const paused = build({ source: { ...shared, status: 'paused' } });
      expect(await paused.service.receive(delivery(bankMail()))).toEqual({ status: 'discarded' });
      expect(paused.holds.deliver).not.toHaveBeenCalled();
    });
  });
});
