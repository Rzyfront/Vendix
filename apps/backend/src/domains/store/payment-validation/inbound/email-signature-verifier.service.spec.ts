import {
  EmailSignatureVerifierService,
  TRUSTED_ARC_SEALERS,
  type EmailTxtResolver,
  type VerifyOptions,
} from './email-signature-verifier.service';
import { canonBody, canonHeader } from './email-headers.util';
import { SUPPORTED_BANKS } from '../payment-validation.types';
import { readFixture } from './__tests__/fixtures';
import { arcSeal, dkimSign, ed25519Key, message, rsaKey, type TestKey } from './__tests__/mail-signing';

const BANK = 'notificacionesbancolombia.com';
const ALLOWED = { allowed_domains: [BANK] };
const BODY = 'Bancolombia le informa\r\nTransferencia recibida por $150,000.00   de JUAN PEREZ \r\nen su cuenta *1234.\r\n\r\n';

const bankKey = rsaKey();
const googleKey = rsaKey();
const msKey = rsaKey();
const evilKey = rsaKey();

const records: Record<string, string> = {
  [`sel._domainkey.${BANK}`]: bankKey.txt,
  'arc-20160816._domainkey.google.com': googleKey.txt,
  'selector1._domainkey.microsoft.com': msKey.txt,
  'x._domainkey.evil.example': evilKey.txt,
};
const resolver: EmailTxtResolver = jest.fn(async (name: string) => {
  const txt = records[name];
  if (!txt) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  // DNS splits long TXT records in 255-byte chunks.
  return [txt.match(/[\s\S]{1,200}/g) as string[]];
});

const verifier = new EmailSignatureVerifierService(resolver);
const base = (from = `Bancolombia <alertas@${BANK}>`) =>
  message(
    [
      ['From', from],
      ['To', 'pagos-00112233445566778899aabbccddeeff@recepcion.vendix.online'],
      ['Subject', 'Transferencia recibida'],
      ['Date', 'Tue, 08 Dec 2026 14:32:00 -0500'],
      ['Message-ID', '<abc123@notificacionesbancolombia.com>'],
    ],
    BODY,
  );
const sign = (msg: string, extra: Partial<Parameters<typeof dkimSign>[1]> = {}) =>
  dkimSign(msg, { d: BANK, s: 'sel', key: bankKey, ...extra });
const run = (msg: string, opts: VerifyOptions = ALLOWED) => verifier.verify(Buffer.from(msg, 'latin1'), opts);

describe('canonicalization (RFC 6376 section 3.4.5 vectors)', () => {
  it('relaxed header', () => {
    expect(canonHeader(' A: X', 'relaxed')).toBe('a:X');
    expect(canonHeader('B : Y\t\r\n\tZ  ', 'relaxed')).toBe('b:Y Z');
  });
  it('relaxed and simple body', () => {
    const body = ' C \r\nD \t E\r\n\r\n\r\n';
    expect(canonBody(body, 'relaxed')).toBe(' C\r\nD E\r\n');
    expect(canonBody(body, 'simple')).toBe(' C \r\nD \t E\r\n');
    expect(canonBody('', 'simple')).toBe('\r\n');
    expect(canonBody('', 'relaxed')).toBe('');
  });
});

describe('EmailSignatureVerifierService DKIM', () => {
  it('accepts a valid relaxed/relaxed signature', async () => {
    expect(await run(sign(base()))).toEqual({ method: 'dkim', verified: true, signing_domain: BANK, reason: 'ok' });
  });

  it('accepts a valid simple/simple signature', async () => {
    const result = await run(sign(base(), { c: 'simple/simple' }));
    expect(result).toMatchObject({ method: 'dkim', verified: true, signing_domain: BANK });
  });

  it('accepts ed25519-sha256', async () => {
    const key: TestKey = ed25519Key();
    records[`ed._domainkey.${BANK}`] = key.txt;
    const result = await run(sign(base(), { s: 'ed', key, alg: 'ed25519-sha256' }));
    expect(result).toMatchObject({ method: 'dkim', verified: true });
  });

  it('accepts a subdomain From aligned with d', async () => {
    const result = await run(sign(base(`Alertas <a@mail.${BANK}>`)));
    expect(result).toMatchObject({ verified: true, signing_domain: BANK });
  });

  it('rejects a tampered body', async () => {
    const signed = sign(base());
    const result = await run(signed.replace('150,000.00', '950,000.00'));
    expect(result).toMatchObject({ method: 'dkim', verified: false, signing_domain: null, reason: 'dkim_body_hash_mismatch' });
  });

  it('rejects a tampered signed header', async () => {
    const signed = sign(base());
    const result = await run(signed.replace('Subject: Transferencia recibida', 'Subject: Transferencia aprobada'));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_signature_mismatch' });
  });

  it('rejects a tampered From (display address changed after signing)', async () => {
    const signed = sign(base());
    const result = await run(signed.replace(`alertas@${BANK}`, `alertas@${BANK}`.replace('alertas', 'fraude')));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_signature_mismatch' });
  });

  it('rejects a second From header added after signing (oversigning)', async () => {
    const signed = sign(base());
    const result = await run(`From: Attacker <x@evil.example>\r\n${signed}`);
    expect(result).toMatchObject({ verified: false, reason: 'from_header_invalid' });
  });

  it('rejects an attacker domain signing its own message with its own key', async () => {
    const msg = dkimSign(base(), { d: 'evil.example', s: 'x', key: evilKey });
    const result = await run(msg);
    expect(result).toMatchObject({ method: 'dkim', verified: false, reason: 'dkim_domain_not_allowed' });
    // The same forged mail also fails when it claims the bank in From and signs as the attacker.
    expect((await run(dkimSign(base(`Banco <a@${BANK}>`), { d: 'evil.example', s: 'x', key: evilKey }))).verified).toBe(false);
  });

  it('rejects an allowed d whose key is not the bank key', async () => {
    const result = await run(dkimSign(base(), { d: BANK, s: 'sel', key: evilKey }));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_signature_mismatch' });
  });

  it('rejects an allowed d when From is not aligned', async () => {
    const result = await run(sign(base('Someone <someone@evil.example>')));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_not_aligned' });
  });

  it('rejects a From that only ends with the allowed domain text', async () => {
    const result = await run(sign(base(`X <a@evil${BANK}>`)));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_not_aligned' });
  });

  it('rejects a signature with the l= tag', async () => {
    const result = await run(sign(base(), { l: 20 }));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_body_length_limit' });
  });

  it('rejects an expired signature (x=)', async () => {
    const result = await run(sign(base(), { x: Math.floor(Date.now() / 1000) - 100 }));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_expired' });
    expect((await run(sign(base(), { x: Math.floor(Date.now() / 1000) + 3600 }))).verified).toBe(true);
  });

  it('requires From to be in h=', async () => {
    const result = await run(sign(base(), { h: ['to', 'subject', 'date'] }));
    expect(result).toMatchObject({ verified: false, reason: 'dkim_from_not_signed' });
  });

  it('returns method none without any signature', async () => {
    expect(await run(base())).toEqual({ method: 'none', verified: false, signing_domain: null, reason: 'no_signature' });
  });

  it('never throws on malformed input', async () => {
    for (const raw of [Buffer.alloc(0), Buffer.from('not a mail'), Buffer.from('From: a\r\n\r\nx'), Buffer.from('\x00\x01\x02'), Buffer.alloc(3 * 1024 * 1024, 65)]) {
      const result = await verifier.verify(raw, ALLOWED);
      expect(result.verified).toBe(false);
      expect(typeof result.reason).toBe('string');
    }
    expect((await verifier.verify(Buffer.from(base()), { allowed_domains: [] })).reason).toBe('no_allowed_domains');
  });

  it('treats a DNS failure as not verified', async () => {
    const down = new EmailSignatureVerifierService(jest.fn().mockRejectedValue(new Error('SERVFAIL')));
    const result = await down.verify(Buffer.from(sign(base()), 'latin1'), ALLOWED);
    expect(result).toMatchObject({ method: 'dkim', verified: false, reason: 'dkim_dns_failure' });
  });

  it('treats a missing key, a revoked key and a garbage key as not verified', async () => {
    const msg = sign(base());
    for (const txt of [undefined, 'v=DKIM1; k=rsa; p=', 'v=DKIM1; k=rsa; p=AAAA', 'garbage']) {
      const custom = new EmailSignatureVerifierService(async () => (txt === undefined ? [] : [[txt]]));
      expect((await custom.verify(Buffer.from(msg, 'latin1'), ALLOWED)).verified).toBe(false);
    }
  });

  it('times out a hanging resolver', async () => {
    jest.useFakeTimers();
    try {
      const hanging = new EmailSignatureVerifierService(() => new Promise(() => undefined));
      const pending = hanging.verify(Buffer.from(sign(base()), 'latin1'), ALLOWED);
      await jest.advanceTimersByTimeAsync(3500);
      expect(await pending).toMatchObject({ verified: false, reason: 'dkim_dns_failure' });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('EmailSignatureVerifierService ARC', () => {
  const results = `mx.google.com; dkim=pass header.i=@${BANK} header.s=sel header.b=abcd; spf=pass smtp.mailfrom=${BANK}`;
  const seal1 = (msg: string, over: Partial<Parameters<typeof arcSeal>[1]> = {}) =>
    arcSeal(msg, { i: 1, d: 'google.com', s: 'arc-20160816', key: googleKey, results, cv: 'none', ...over });

  it('trusts google.com, microsoft.com and outlook.com as sealers', () => {
    expect([...TRUSTED_ARC_SEALERS]).toEqual(['google.com', 'microsoft.com', 'outlook.com']);
  });

  it('accepts a valid ARC chain sealed by google.com with the bank DKIM pass', async () => {
    const result = await run(seal1(base()));
    expect(result).toEqual({ method: 'arc', verified: true, signing_domain: BANK, reason: 'ok' });
  });

  it('accepts a valid two-hop chain (google then microsoft)', async () => {
    const hop1 = seal1(base());
    const hop2 = arcSeal(hop1, {
      i: 2, d: 'microsoft.com', s: 'selector1', key: msKey, cv: 'pass',
      results: `spf.protection.outlook.com; dkim=pass header.d=${BANK}`,
    });
    expect(await run(hop2)).toMatchObject({ method: 'arc', verified: true, signing_domain: BANK });
  });

  it('prefers a valid DKIM signature over ARC', async () => {
    expect((await run(seal1(sign(base())))).method).toBe('dkim');
  });

  it('rejects an untrusted sealer', async () => {
    records['x._domainkey.evil.example'] = evilKey.txt;
    const result = await run(seal1(base(), { d: 'evil.example', s: 'x', key: evilKey }));
    expect(result).toMatchObject({ method: 'arc', verified: false, reason: 'arc_untrusted_sealer' });
  });

  it('rejects cv=fail', async () => {
    expect(await run(seal1(base(), { cv: 'fail' }))).toMatchObject({ method: 'arc', verified: false, reason: 'arc_chain_failed' });
  });

  it('rejects i=1 with cv=pass and i=2 with cv=none', async () => {
    expect((await run(seal1(base(), { cv: 'pass' }))).reason).toBe('arc_cv_invalid');
    const hop2 = arcSeal(seal1(base()), { i: 2, d: 'google.com', s: 'arc-20160816', key: googleKey, results, cv: 'none' });
    expect((await run(hop2)).reason).toBe('arc_cv_invalid');
  });

  it('rejects a tampered seal', async () => {
    expect(await run(seal1(base(), { tamperSeal: true }))).toMatchObject({ verified: false, reason: 'arc_seal_signature_mismatch' });
  });

  it('rejects a body changed after sealing', async () => {
    const result = await run(seal1(base()).replace('150,000.00', '950,000.00'));
    expect(result).toMatchObject({ verified: false, reason: 'arc_ams_body_hash_mismatch' });
  });

  it('rejects a chain whose AAR has no dkim=pass for an allowed domain', async () => {
    const wrong = seal1(base(), { results: 'mx.google.com; dkim=pass header.i=@evil.example; spf=pass' });
    expect(await run(wrong)).toMatchObject({ verified: false, reason: 'arc_no_bank_dkim_pass' });
    const failed = seal1(base(), { results: `mx.google.com; dkim=fail header.i=@${BANK}` });
    expect((await run(failed)).reason).toBe('arc_no_bank_dkim_pass');
  });

  it('rejects an incomplete chain (a seal without its message signature)', async () => {
    const full = seal1(base());
    const withoutAms = full.split('\r\n').filter((l) => !l.startsWith('ARC-Message-Signature')).join('\r\n');
    expect((await run(withoutAms)).reason).toBe('arc_chain_incomplete');
  });

  it('rejects an ARC chain with a From that is not aligned with the bank domain', async () => {
    const result = await run(seal1(base('Fake <a@evil.example>')));
    expect(result).toMatchObject({ verified: false, reason: 'arc_not_aligned' });
  });

  it('rejects an ARC chain when the sealer key cannot be fetched', async () => {
    const down = new EmailSignatureVerifierService(jest.fn().mockRejectedValue(new Error('timeout')));
    const result = await down.verify(Buffer.from(seal1(base()), 'latin1'), ALLOWED);
    expect(result).toMatchObject({ method: 'arc', verified: false, reason: 'arc_ams_dns_failure' });
  });
});

/** T153: el banco firma con `an.`, y el proveedor que envía agrega su propia firma. */
describe('Aviso real de Bancolombia: lo firma an.notificacionesbancolombia.com', () => {
  const AN = `an.${BANK}`;
  const bank = { allowed_domains: [...SUPPORTED_BANKS.find((b) => b.key === 'bancolombia')!.sender_domains] };
  const anKey = rsaKey();
  const senderKey = rsaKey();
  const h = ['from', 'reply-to', 'subject', 'to', 'mime-version', 'content-type'];
  const real = readFixture('bancolombia-f-an-subdomain.eml').toString('latin1');
  const bySender = (msg: string) => dkimSign(msg, { d: 'proveedor.example', s: 's1', key: senderKey, h });
  const byBank = (msg: string, key = anKey) => dkimSign(msg, { d: AN, s: 'sctrans', key, h });
  const seal = (msg: string, results: string) =>
    arcSeal(msg, { i: 1, d: 'google.com', s: 'arc-20160816', key: googleKey, cv: 'none', results, h });

  beforeAll(() => {
    records[`sctrans._domainkey.${AN}`] = anKey.txt;
    records['s1._domainkey.proveedor.example'] = senderKey.txt;
    records[`x._domainkey.otro.${BANK}`] = evilKey.txt;
  });

  it('con las dos firmas es confiable, y el dominio que cuenta es el del banco', async () => {
    expect(await run(byBank(bySender(real)), bank)).toEqual({ method: 'dkim', verified: true, signing_domain: AN, reason: 'ok' });
  });

  it('solo con la firma del proveedor de envío no vale', async () => {
    expect(await run(bySender(real), bank)).toMatchObject({ verified: false, reason: 'dkim_domain_not_allowed' });
  });

  it('alterado, o firmado con otra llave a nombre del banco, no vale', async () => {
    const altered = byBank(bySender(real)).split('$2,500.00').join('$9,000.00');
    expect(await run(altered, bank)).toMatchObject({ verified: false });
    expect(await run(byBank(real, evilKey), bank)).toMatchObject({ verified: false, reason: 'dkim_signature_mismatch' });
  });

  it('otro subdominio, aunque firme bien, no se acepta', async () => {
    const from = real.split(`@${AN}`).join(`@otro.${BANK}`);
    const msg = dkimSign(from, { d: `otro.${BANK}`, s: 'x', key: evilKey, h });
    expect(await run(msg, bank)).toMatchObject({ verified: false, reason: 'dkim_domain_not_allowed' });
  });

  it('ARC: Gmail vio pasar la firma de an. → vale; solo la del proveedor → no', async () => {
    const both = `mx.google.com; dkim=pass header.i=@proveedor.example header.s=s1; dkim=pass header.i=@${AN} header.s=sctrans`;
    expect(await run(seal(real, both), bank)).toMatchObject({ method: 'arc', verified: true, signing_domain: AN });
    expect(await run(seal(real, 'mx.google.com; dkim=pass header.i=@proveedor.example header.s=s1'), bank)).toMatchObject({
      verified: false,
      reason: 'arc_no_bank_dkim_pass',
    });
  });
});

/** QUI-1450: Nequi never says the account, so the signed `To` has to prove it. Invented signing domain. */
describe('signed recipient and paired From domains', () => {
  const SIGNER = 'correo.firma.example';
  const signerKey = rsaKey();
  const opts = { allowed_domains: [SIGNER], from_domains: ['nequi.com.co'], read_recipient: true };
  const raw = readFixture('nequi-a-breb.eml').toString('latin1').replace(/\r?\n/g, '\r\n');
  const full = ['from', 'to', 'subject', 'date', 'message-id'];
  const byBank = (msg: string, h = full) => dkimSign(msg, { d: SIGNER, s: 'n1', key: signerKey, h });
  const results = `mx.google.com; dkim=pass header.i=@${SIGNER} header.s=n1`;
  // A trailing line breaks the DKIM body hash, as a forwarder that rewrites the mail does.
  const seal = (msg: string, h: string[]) =>
    arcSeal(`${msg}added\r\n`, { i: 1, d: 'google.com', s: 'arc-20160816', key: googleKey, cv: 'none', results, h });

  beforeAll(() => {
    records[`n1._domainkey.${SIGNER}`] = signerKey.txt;
  });

  it('DKIM: returns To only when the signature covers it', async () => {
    expect(await run(byBank(raw), opts)).toMatchObject({ method: 'dkim', verified: true, signed_recipient: 'owner@gmail.com' });
    expect(await run(byBank(raw, ['from', 'subject']), opts)).toMatchObject({ verified: true, signed_recipient: null });
  });

  it('several recipients or a second To prove nothing', async () => {
    const two = raw.replace('To: <owner@gmail.com>', 'To: <owner@gmail.com>, <otra@gmail.com>');
    expect(await run(byBank(two), opts)).toMatchObject({ verified: true, signed_recipient: null });
    expect(await run(`To: <otra@gmail.com>\r\n${byBank(raw)}`, opts)).toMatchObject({ verified: true, signed_recipient: null });
  });

  it('ARC: the seal is not enough, the bank signature must cover To too', async () => {
    const h = [...full, 'dkim-signature'];
    expect(await run(seal(byBank(raw), h), opts)).toMatchObject({ method: 'arc', verified: true, signed_recipient: 'owner@gmail.com' });
    expect(await run(seal(byBank(raw, ['from', 'subject']), h), opts)).toMatchObject({ method: 'arc', verified: true, signed_recipient: null });
    expect(await run(seal(byBank(raw), full), opts)).toMatchObject({ method: 'arc', verified: true, signed_recipient: null });
    expect(await run(seal(raw, h), opts)).toMatchObject({ method: 'arc', verified: true, signed_recipient: null });
  });

  it('without the paired From domain the alignment rule still applies', async () => {
    expect(await run(byBank(raw), { allowed_domains: [SIGNER] })).toMatchObject({ verified: false, reason: 'dkim_not_aligned' });
  });

  it('a bank without a confirmed signing domain (Nequi today) is never trusted', async () => {
    expect(await run(byBank(raw), { ...opts, allowed_domains: [] })).toMatchObject({ verified: false, reason: 'no_allowed_domains' });
  });
});
