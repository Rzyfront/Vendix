/**
 * Test-only DKIM / ARC signer. Builds messages and signs them with keys
 * generated inside the spec. It reuses the canonicalization helpers (covered
 * by RFC 6376 vectors in the verifier spec) and nothing else from the
 * verifier, so a verifier bug cannot hide behind the signer.
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { canonBody, canonHeader, type CanonMode } from '../email-headers.util';

export interface TestKey {
  privateKey: KeyObject;
  /** DNS TXT record content. */
  txt: string;
}

export function rsaKey(bits = 2048): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  const p = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64');
  return { privateKey, txt: `v=DKIM1; k=rsa; p=${p}` };
}

export function ed25519Key(): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return { privateKey, txt: `v=DKIM1; k=ed25519; p=${der.subarray(der.length - 32).toString('base64')}` };
}

export function message(headers: Array<[string, string]>, body: string): string {
  return headers.map(([n, v]) => `${n}: ${v}\r\n`).join('') + '\r\n' + body;
}

export interface SignOptions {
  d: string;
  s: string;
  key: TestKey;
  alg?: 'rsa-sha256' | 'ed25519-sha256';
  c?: string;
  h?: string[];
  l?: number;
  x?: number;
  /** Header name; `DKIM-Signature` by default. */
  header?: string;
  /** Extra leading tags (ARC adds `i=`). */
  prefixTags?: string;
  /** `v=1; ` for DKIM only. */
  version?: boolean;
}

function selectBottomUp(lines: string[][], names: string[]): string[] {
  const used = new Map<string, number>();
  const out: string[] = [];
  for (const name of names) {
    const skip = used.get(name) ?? 0;
    used.set(name, skip + 1);
    const matches = lines.filter(([n]) => n.toLowerCase() === name);
    const pick = matches[matches.length - 1 - skip];
    if (pick) out.push(pick[1]);
  }
  return out;
}

function splitRaw(msg: string): { headerLines: string[][]; body: string } {
  const sep = msg.indexOf('\r\n\r\n');
  const head = msg.slice(0, sep);
  const lines: string[][] = [];
  for (const line of head.split('\r\n')) {
    if (/^[ \t]/.test(line)) lines[lines.length - 1][1] += '\r\n' + line;
    else lines.push([line.slice(0, line.indexOf(':')), line]);
  }
  return { headerLines: lines, body: msg.slice(sep + 4) };
}

/** Builds the signature header (without CRLF) for `msg`. */
export function signatureHeader(msg: string, o: SignOptions): string {
  const { headerLines, body } = splitRaw(msg);
  const alg = o.alg ?? 'rsa-sha256';
  const c = o.c ?? 'relaxed/relaxed';
  const [hm, bm] = c.split('/') as [CanonMode, CanonMode];
  const names = o.h ?? ['from', 'to', 'subject', 'date', 'message-id'];
  const bh = createHash('sha256').update(Buffer.from(canonBody(body, bm), 'latin1')).digest('base64');
  const tags = [
    ...(o.version === false ? [] : ['v=1']),
    ...(o.prefixTags ? [o.prefixTags] : []),
    `a=${alg}`,
    `c=${c}`,
    `d=${o.d}`,
    `s=${o.s}`,
    ...(o.l !== undefined ? [`l=${o.l}`] : []),
    ...(o.x !== undefined ? [`x=${o.x}`] : []),
    `h=${names.join(':')}`,
    `bh=${bh}`,
    'b=',
  ];
  const header = `${o.header ?? 'DKIM-Signature'}: ${tags.join('; ')}`;
  const signedHeaders = selectBottomUp(headerLines, names).map((raw) => canonHeader(raw, hm) + '\r\n').join('');
  const data = Buffer.from(signedHeaders + canonHeader(header, hm), 'latin1');
  const signature =
    alg === 'rsa-sha256'
      ? sign('sha256', data, o.key.privateKey)
      : sign(null, createHash('sha256').update(data).digest(), o.key.privateKey);
  return header + signature.toString('base64');
}

export function dkimSign(msg: string, o: SignOptions): string {
  return signatureHeader(msg, o) + '\r\n' + msg;
}

export interface ArcOptions {
  i: number;
  d: string;
  s: string;
  key: TestKey;
  /** Authentication results payload after `i=N; `. */
  results: string;
  cv: 'none' | 'pass' | 'fail';
  h?: string[];
  /** Corrupt the seal after signing. */
  tamperSeal?: boolean;
}

/** Adds one ARC set (AAR, AMS, AS) on top of `msg`. */
export function arcSeal(msg: string, o: ArcOptions): string {
  const aar = `ARC-Authentication-Results: i=${o.i}; ${o.results}`;
  const ams = signatureHeader(msg, {
    d: o.d, s: o.s, key: o.key, header: 'ARC-Message-Signature', prefixTags: `i=${o.i}`, version: false, h: o.h,
  });
  // Existing sets, oldest first, as they appear in `msg`.
  const { headerLines } = splitRaw(msg);
  const pick = (name: string) => headerLines.filter(([n]) => n.toLowerCase() === name).map(([, raw]) => raw);
  const aars = pick('arc-authentication-results');
  const amss = pick('arc-message-signature');
  const seals = pick('arc-seal');
  const byInstance = (list: string[]) => [...list].sort((a, b) => instanceOf(a) - instanceOf(b));
  let data = '';
  const oldAar = byInstance(aars), oldAms = byInstance(amss), oldSeal = byInstance(seals);
  for (let k = 0; k < oldAar.length; k++) {
    data += canonHeader(oldAar[k], 'relaxed') + '\r\n' + canonHeader(oldAms[k], 'relaxed') + '\r\n' + canonHeader(oldSeal[k], 'relaxed') + '\r\n';
  }
  const sealHeader = `ARC-Seal: i=${o.i}; a=rsa-sha256; cv=${o.cv}; d=${o.d}; s=${o.s}; b=`;
  data += canonHeader(aar, 'relaxed') + '\r\n' + canonHeader(ams, 'relaxed') + '\r\n' + canonHeader(sealHeader, 'relaxed');
  let b = sign('sha256', Buffer.from(data, 'latin1'), o.key.privateKey).toString('base64');
  if (o.tamperSeal) b = (b[0] === 'A' ? 'B' : 'A') + b.slice(1);
  return `${sealHeader}${b}\r\n${ams}\r\n${aar}\r\n${msg}`;
}

function instanceOf(raw: string): number {
  const m = /(?:^|[:;])\s*i\s*=\s*(\d+)/.exec(raw);
  return m ? Number(m[1]) : 0;
}

export { createPrivateKey };
