import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import {
  addressDomain,
  canonBody,
  canonHeader,
  parseTags,
  singleAddressOf,
  splitMessage,
  type CanonMode,
  type RawHeader,
} from './email-headers.util';

/** Resolves TXT records as `node:dns/promises.resolveTxt` does. Injectable for tests. */
export type EmailTxtResolver = (name: string) => Promise<string[][]>;
export const EMAIL_SIGNATURE_TXT_RESOLVER = Symbol('EMAIL_SIGNATURE_TXT_RESOLVER');

/** Forwarders whose ARC seal we trust to have checked the original DKIM (Gmail, Microsoft 365). */
export const TRUSTED_ARC_SEALERS: readonly string[] = Object.freeze(['google.com', 'microsoft.com', 'outlook.com']);

export interface EmailSignatureResult {
  method: 'dkim' | 'arc' | 'none';
  verified: boolean;
  signing_domain: string | null;
  /** Stable code, never user text. */
  reason: string;
  /**
   * Only with `read_recipient`: the single `To` address, when the BANK's own
   * signature covers that header; `null` when it cannot be proven.
   */
  signed_recipient?: string | null;
}

export interface VerifyOptions {
  /** Exact domains that may sign (DKIM `d=`). */
  allowed_domains: readonly string[];
  /**
   * `From` domains the bank uses with any of its `allowed_domains`, even when
   * the signing domain is not the same or a parent of the `From` one.
   */
  from_domains?: readonly string[];
  read_recipient?: boolean;
}

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_HEADER_BYTES = 256 * 1024;
const MAX_DKIM_SIGNATURES = 5;
const MAX_ARC_INSTANCES = 50;
const MAX_H_NAMES = 100;
const DNS_TIMEOUT_MS = 3000;
const TOTAL_BUDGET_MS = 15_000;
const MIN_RSA_BITS = 1024;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const SELECTOR_RE = /^[a-z0-9_]([a-z0-9_.-]{0,62})$/i;

interface Ctx {
  headers: RawHeader[];
  body: string;
  deadline: number;
  bodyHashes: Map<CanonMode, string>;
  keys: Map<string, KeyObject | string>;
}

type SigCheck = { ok: true; d: string } | { ok: false; reason: string };

const fail = (method: EmailSignatureResult['method'], reason: string): EmailSignatureResult => ({
  method,
  verified: false,
  signing_domain: null,
  reason,
});

/** `a` is `d` or a subdomain of it. */
function aligned(fromDomain: string, d: string): boolean {
  return fromDomain === d || fromDomain.endsWith('.' + d);
}

function emptyB(raw: string): string {
  const colon = raw.indexOf(':');
  return raw.slice(0, colon + 1) + raw.slice(colon + 1).replace(/((?:^|;)[ \t\r\n]*b[ \t\r\n]*=)[^;]*/, '$1');
}

function signedNames(sig: RawHeader): string[] {
  return (parseTags(sig.value)?.get('h') ?? '').split(':').map((n) => n.trim()).filter((n) => n !== '');
}

/** The only `To` address, if `sig` covers that header. */
function recipientCoveredBy(headers: RawHeader[], sig: RawHeader): string | null {
  const to = headers.filter((h) => h.lname === 'to');
  if (to.length !== 1 || !selectHeaders(headers, signedNames(sig)).includes(to[0])) return null;
  return singleAddressOf(to[0].value);
}

function selectHeaders(headers: RawHeader[], names: string[]): RawHeader[] {
  const used = new Map<string, number>();
  const out: RawHeader[] = [];
  for (const name of names) {
    const lname = name.trim().toLowerCase();
    const skip = used.get(lname) ?? 0;
    used.set(lname, skip + 1);
    let seen = 0;
    for (let i = headers.length - 1; i >= 0; i--) {
      if (headers[i].lname !== lname) continue;
      if (seen === skip) {
        out.push(headers[i]);
        break;
      }
      seen++;
    }
  }
  return out;
}

/**
 * DKIM (RFC 6376) and ARC (RFC 8617) verification with `node:crypto` only.
 * It answers one question for the payment notice inbox: was this mail signed
 * by one of the bank's domains (directly, or vouched for by a trusted
 * forwarder's ARC chain)? It never throws: any malformed input, DNS failure or
 * timeout is `verified: false` with a reason code.
 */
@Injectable()
export class EmailSignatureVerifierService {
  private readonly logger = new Logger(EmailSignatureVerifierService.name);
  private readonly resolver: EmailTxtResolver;

  constructor(@Optional() @Inject(EMAIL_SIGNATURE_TXT_RESOLVER) resolver?: EmailTxtResolver) {
    this.resolver = resolver ?? ((name) => resolveTxt(name));
  }

  async verify(raw: Buffer, opts: VerifyOptions): Promise<EmailSignatureResult> {
    try {
      return await this.verifyInner(raw, opts);
    } catch {
      this.logger.warn('Signature verification aborted by an unexpected error.');
      return fail('none', 'internal_error');
    }
  }

  private async verifyInner(raw: Buffer, opts: VerifyOptions): Promise<EmailSignatureResult> {
    const allowed = opts.allowed_domains.map((d) => d.trim().toLowerCase()).filter((d) => d !== '');
    if (!allowed.length) return fail('none', 'no_allowed_domains');
    if (!Buffer.isBuffer(raw) || raw.length === 0 || raw.length > MAX_MESSAGE_BYTES) return fail('none', 'message_size');
    const parsed = splitMessage(raw, MAX_HEADER_BYTES);
    if (!parsed) return fail('none', 'malformed_message');
    const from = parsed.headers.filter((h) => h.lname === 'from');
    if (from.length !== 1) return fail('none', 'from_header_invalid');
    const fromDomain = addressDomain(from[0].value);
    if (!fromDomain) return fail('none', 'from_domain_invalid');
    const paired = !!opts.from_domains?.includes(fromDomain);

    const ctx: Ctx = {
      headers: parsed.headers,
      body: parsed.body,
      deadline: Date.now() + TOTAL_BUDGET_MS,
      bodyHashes: new Map(),
      keys: new Map(),
    };

    const dkimHeaders = parsed.headers.filter((h) => h.lname === 'dkim-signature');
    let reason = dkimHeaders.length ? 'dkim_failed' : 'no_signature';
    for (const sig of dkimHeaders.slice(0, MAX_DKIM_SIGNATURES)) {
      const tags = parseTags(sig.value);
      const d = tags?.get('d')?.toLowerCase();
      if (!tags || !d) {
        reason = 'dkim_malformed';
        continue;
      }
      if (!allowed.includes(d)) {
        reason = 'dkim_domain_not_allowed';
        continue;
      }
      if (!paired && !aligned(fromDomain, d)) {
        reason = 'dkim_not_aligned';
        continue;
      }
      const checked = await this.checkSignature(ctx, sig, 'dkim');
      if (checked.ok) {
        return {
          method: 'dkim',
          verified: true,
          signing_domain: d,
          reason: 'ok',
          ...(opts.read_recipient ? { signed_recipient: recipientCoveredBy(ctx.headers, sig) } : {}),
        };
      }
      reason = `dkim_${checked.reason}`;
    }

    const hasArc = parsed.headers.some((h) => h.lname === 'arc-seal');
    if (hasArc) return this.verifyArc(ctx, allowed, fromDomain, paired, !!opts.read_recipient);
    return fail(dkimHeaders.length ? 'dkim' : 'none', reason);
  }

  // ---- DKIM / ARC-Message-Signature ----

  private async checkSignature(ctx: Ctx, sig: RawHeader, kind: 'dkim' | 'ams'): Promise<SigCheck> {
    const tags = parseTags(sig.value);
    if (!tags) return { ok: false, reason: 'malformed' };
    if (kind === 'dkim' && tags.get('v') !== '1') return { ok: false, reason: 'bad_version' };
    const alg = tags.get('a');
    if (alg !== 'rsa-sha256' && alg !== 'ed25519-sha256') return { ok: false, reason: 'unsupported_algorithm' };
    const d = tags.get('d')?.toLowerCase();
    const s = tags.get('s');
    const b = tags.get('b')?.replace(/\s+/g, '');
    const bh = tags.get('bh')?.replace(/\s+/g, '');
    const h = tags.get('h');
    if (!d || !s || !b || !bh || !h) return { ok: false, reason: 'missing_tag' };
    if (!DOMAIN_RE.test(d) || !SELECTOR_RE.test(s)) return { ok: false, reason: 'bad_domain_or_selector' };
    // A signature that covers only a prefix of the body lets an attacker append text.
    if (tags.has('l')) return { ok: false, reason: 'body_length_limit' };
    const x = tags.get('x');
    if (x !== undefined && (!/^\d{1,12}$/.test(x) || Number(x) * 1000 < Date.now())) return { ok: false, reason: 'expired' };

    const canon = (tags.get('c') ?? 'simple/simple').toLowerCase().split('/');
    const headerMode = canon[0] as CanonMode;
    const bodyMode = (canon[1] ?? 'simple') as CanonMode;
    if (canon.length > 2 || !['simple', 'relaxed'].includes(headerMode) || !['simple', 'relaxed'].includes(bodyMode)) {
      return { ok: false, reason: 'bad_canonicalization' };
    }

    const names = h.split(':').map((n) => n.trim()).filter((n) => n !== '');
    if (!names.length || names.length > MAX_H_NAMES) return { ok: false, reason: 'bad_header_list' };
    const fromCount = ctx.headers.filter((hd) => hd.lname === 'from').length;
    if (names.filter((n) => n.toLowerCase() === 'from').length < fromCount || fromCount !== 1) {
      return { ok: false, reason: 'from_not_signed' };
    }

    let bodyHash = ctx.bodyHashes.get(bodyMode);
    if (!bodyHash) {
      bodyHash = createHash('sha256').update(Buffer.from(canonBody(ctx.body, bodyMode), 'latin1')).digest('base64');
      ctx.bodyHashes.set(bodyMode, bodyHash);
    }
    if (bodyHash !== bh) return { ok: false, reason: 'body_hash_mismatch' };

    const signed = selectHeaders(ctx.headers, names)
      .map((hd) => canonHeader(hd.raw, headerMode) + '\r\n')
      .join('');
    const data = Buffer.from(signed + canonHeader(emptyB(sig.raw), headerMode), 'latin1');
    return this.verifyWithKey(ctx, s, d, alg, data, b);
  }

  private async verifyWithKey(
    ctx: Ctx,
    selector: string,
    domain: string,
    alg: 'rsa-sha256' | 'ed25519-sha256',
    data: Buffer,
    b64: string,
  ): Promise<SigCheck> {
    const key = await this.getKey(ctx, selector, domain, alg);
    if (typeof key === 'string') return { ok: false, reason: key };
    const signature = Buffer.from(b64, 'base64');
    if (!signature.length) return { ok: false, reason: 'bad_signature_encoding' };
    try {
      const ok =
        alg === 'rsa-sha256'
          ? cryptoVerify('sha256', data, key, signature)
          : cryptoVerify(null, createHash('sha256').update(data).digest(), key, signature);
      return ok ? { ok: true, d: domain } : { ok: false, reason: 'signature_mismatch' };
    } catch {
      return { ok: false, reason: 'signature_error' };
    }
  }

  // ---- DNS key lookup ----

  private async getKey(ctx: Ctx, selector: string, domain: string, alg: string): Promise<KeyObject | string> {
    const cacheKey = `${selector}|${domain}|${alg}`;
    const cached = ctx.keys.get(cacheKey);
    if (cached !== undefined) return cached;
    const result = await this.lookupKey(ctx, selector, domain, alg);
    ctx.keys.set(cacheKey, result);
    return result;
  }

  private async lookupKey(ctx: Ctx, selector: string, domain: string, alg: string): Promise<KeyObject | string> {
    if (Date.now() >= ctx.deadline) return 'timeout';
    let records: string[][];
    try {
      records = await this.withTimeout(this.resolver(`${selector}._domainkey.${domain}`));
    } catch {
      return 'dns_failure';
    }
    if (!Array.isArray(records) || records.length > 10) return 'dns_failure';
    let reason = 'key_not_found';
    for (const record of records) {
      const text = (Array.isArray(record) ? record.join('') : String(record)).trim();
      const tags = parseTags(text);
      if (!tags) continue;
      if (tags.has('v') && tags.get('v') !== 'DKIM1') continue;
      const keyType = (tags.get('k') ?? 'rsa').toLowerCase();
      if (keyType !== (alg === 'rsa-sha256' ? 'rsa' : 'ed25519')) continue;
      const p = (tags.get('p') ?? '').replace(/\s+/g, '');
      if (p === '') {
        reason = 'key_revoked';
        continue;
      }
      try {
        const der = Buffer.from(p, 'base64');
        if (keyType === 'ed25519') {
          return createPublicKey({
            key: der.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, der]) : der,
            format: 'der',
            type: 'spki',
          });
        }
        const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
        if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
          reason = 'weak_key';
          continue;
        }
        return key;
      } catch {
        reason = 'key_invalid';
      }
    }
    return reason;
  }

  private withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS);
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => timer && clearTimeout(timer));
  }

  // ---- ARC ----

  private async verifyArc(
    ctx: Ctx,
    allowed: string[],
    fromDomain: string,
    paired: boolean,
    readRecipient: boolean,
  ): Promise<EmailSignatureResult> {
    const arcFail = (reason: string) => fail('arc', `arc_${reason}`);
    const collect = (lname: string) => ctx.headers.filter((h) => h.lname === lname);
    const seals = collect('arc-seal');
    const signatures = collect('arc-message-signature');
    const results = collect('arc-authentication-results');
    if (seals.length > MAX_ARC_INSTANCES || signatures.length > MAX_ARC_INSTANCES || results.length > MAX_ARC_INSTANCES) {
      return arcFail('too_many_instances');
    }
    if (seals.length === 0 || seals.length !== signatures.length || seals.length !== results.length) {
      return arcFail('chain_incomplete');
    }
    const n = seals.length;

    const byInstance = (list: RawHeader[], read: (h: RawHeader) => number | null): Map<number, RawHeader> | null => {
      const map = new Map<number, RawHeader>();
      for (const h of list) {
        const i = read(h);
        if (i === null || i < 1 || i > n || map.has(i)) return null;
        map.set(i, h);
      }
      return map.size === n ? map : null;
    };
    const tagInstance = (h: RawHeader): number | null => {
      const i = parseTags(h.value)?.get('i');
      return i && /^\d{1,3}$/.test(i) ? Number(i) : null;
    };
    const aarInstance = (h: RawHeader): number | null => {
      const m = /^\s*i\s*=\s*(\d{1,3})\s*(?:;|$)/.exec(h.value);
      return m ? Number(m[1]) : null;
    };
    const as = byInstance(seals, tagInstance);
    const ams = byInstance(signatures, tagInstance);
    const aar = byInstance(results, aarInstance);
    if (!as || !ams || !aar) return arcFail('chain_invalid');

    const sealTags = new Map<number, Map<string, string>>();
    for (let i = 1; i <= n; i++) {
      const tags = parseTags(as.get(i)!.value);
      if (!tags) return arcFail('seal_malformed');
      sealTags.set(i, tags);
    }
    for (let i = 1; i <= n; i++) {
      const cv = sealTags.get(i)!.get('cv')?.toLowerCase();
      if (cv === 'fail') return arcFail('chain_failed');
      if (cv !== (i === 1 ? 'none' : 'pass')) return arcFail('cv_invalid');
    }

    const sealer = sealTags.get(n)!.get('d')?.toLowerCase();
    if (!sealer || !TRUSTED_ARC_SEALERS.includes(sealer)) return arcFail('untrusted_sealer');

    const bankDomain = this.arcDkimPassDomain(aar.get(n)!, allowed);
    if (!bankDomain) return arcFail('no_bank_dkim_pass');
    if (!paired && !aligned(fromDomain, bankDomain)) return arcFail('not_aligned');

    const amsCheck = await this.checkSignature(ctx, ams.get(n)!, 'ams');
    if (!amsCheck.ok) return arcFail(`ams_${amsCheck.reason}`);

    for (let j = 1; j <= n; j++) {
      const tags = sealTags.get(j)!;
      const alg = tags.get('a');
      const d = tags.get('d')?.toLowerCase();
      const s = tags.get('s');
      const b = tags.get('b')?.replace(/\s+/g, '');
      if ((alg !== 'rsa-sha256' && alg !== 'ed25519-sha256') || !d || !s || !b || !DOMAIN_RE.test(d) || !SELECTOR_RE.test(s)) {
        return arcFail('seal_malformed');
      }
      let data = '';
      for (let k = 1; k <= j; k++) {
        data += canonHeader(aar.get(k)!.raw, 'relaxed') + '\r\n';
        data += canonHeader(ams.get(k)!.raw, 'relaxed') + '\r\n';
        data += k === j ? canonHeader(emptyB(as.get(k)!.raw), 'relaxed') : canonHeader(as.get(k)!.raw, 'relaxed') + '\r\n';
      }
      const checked = await this.verifyWithKey(ctx, s, d, alg, Buffer.from(data, 'latin1'), b);
      if (!checked.ok) return arcFail(`seal_${checked.reason}`);
    }
    return {
      method: 'arc',
      verified: true,
      signing_domain: bankDomain,
      reason: 'ok',
      ...(readRecipient ? { signed_recipient: this.arcSignedRecipient(ctx, ams.get(n)!, bankDomain) } : {}),
    };
  }

  /**
   * The forwarder's seal covers `To` as IT received it, which does not prove the
   * bank wrote it: somebody could resend their own genuine notice with another
   * `To`. So the bank's DKIM signature (the one the sealer checked, itself
   * covered by the seal) must cover `To` as well.
   */
  private arcSignedRecipient(ctx: Ctx, seal: RawHeader, bankDomain: string): string | null {
    const bankSignatures = ctx.headers.filter(
      (h) => h.lname === 'dkim-signature' && parseTags(h.value)?.get('d')?.toLowerCase() === bankDomain,
    );
    if (bankSignatures.length !== 1) return null;
    if (!selectHeaders(ctx.headers, signedNames(seal)).includes(bankSignatures[0])) return null;
    return recipientCoveredBy(ctx.headers, seal) && recipientCoveredBy(ctx.headers, bankSignatures[0]);
  }

  /** Bank domain named by a `dkim=pass` result of an ARC-Authentication-Results header. */
  private arcDkimPassDomain(header: RawHeader, allowed: string[]): string | null {
    const text = header.value.replace(/\r\n(?=[ \t])/g, '');
    for (const part of text.split(';').slice(1)) {
      if (!/(^|\s)dkim\s*=\s*pass(\s|$|\()/i.test(part)) continue;
      const found = /header\.(?:d|i)\s*=\s*"?(?:[^\s@";]*@)?([a-z0-9.-]+)"?/i.exec(part);
      const domain = found?.[1]?.toLowerCase();
      if (domain && allowed.includes(domain)) return domain;
    }
    return null;
  }
}
