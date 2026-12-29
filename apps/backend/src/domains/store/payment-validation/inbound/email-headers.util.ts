/**
 * Dependency-free helpers to split a raw RFC 5322 message and canonicalize it
 * as RFC 6376 (DKIM) and RFC 8617 (ARC) require. Everything works on
 * `latin1` strings so bytes round-trip unchanged. No helper throws on
 * malformed input beyond what the callers catch.
 */

export interface RawHeader {
  /** Name as written. */
  name: string;
  /** Lowercase name. */
  lname: string;
  /** Header exactly as received, folded lines included, without the trailing CRLF. */
  raw: string;
  /** Everything after the first colon, folding included. */
  value: string;
}

export interface SplitMessage {
  headers: RawHeader[];
  /** Body with CRLF line endings, latin1. */
  body: string;
  header_bytes: number;
}

export type CanonMode = 'simple' | 'relaxed';

/** Normalizes bare LF to CRLF so hashing is stable for stored mails. */
function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

/** `null` when there is no header/body separator or a header line is malformed. */
export function splitMessage(raw: Buffer, maxHeaderBytes: number): SplitMessage | null {
  const text = toCrlf(raw.toString('latin1'));
  const sep = text.indexOf('\r\n\r\n');
  const headerText = sep === -1 ? (text.endsWith('\r\n') ? text.slice(0, -2) : text) : text.slice(0, sep);
  const body = sep === -1 ? '' : text.slice(sep + 4);
  if (headerText.length > maxHeaderBytes) return null;
  const headers: RawHeader[] = [];
  for (const line of headerText.split('\r\n')) {
    if (line === '') return null;
    if (line[0] === ' ' || line[0] === '\t') {
      const last = headers[headers.length - 1];
      if (!last) return null;
      last.raw += '\r\n' + line;
      last.value += '\r\n' + line;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon < 1) return null;
    const name = line.slice(0, colon);
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name)) return null;
    headers.push({ name, lname: name.toLowerCase(), raw: line, value: line.slice(colon + 1) });
  }
  return { headers, body, header_bytes: headerText.length };
}

/** Header canonicalization (RFC 6376 section 3.4.1/3.4.2); no trailing CRLF. */
export function canonHeader(raw: string, mode: CanonMode): string {
  if (mode === 'simple') return raw;
  const colon = raw.indexOf(':');
  const name = raw.slice(0, colon).trim().toLowerCase();
  const value = raw.slice(colon + 1).replace(/\r\n(?=[ \t])/g, '').replace(/[ \t]+/g, ' ').trim();
  return `${name}:${value}`;
}

function stripTrailingEmptyLines(text: string): string {
  let end = text.length;
  while (end >= 2 && text[end - 1] === '\n' && text[end - 2] === '\r') end -= 2;
  return text.slice(0, end);
}

function trimTrailingWsp(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
  return line.slice(0, end);
}

/** Body canonicalization (RFC 6376 section 3.4.3/3.4.4). */
export function canonBody(body: string, mode: CanonMode): string {
  if (mode === 'simple') {
    const trimmed = stripTrailingEmptyLines(body);
    return trimmed === '' ? '\r\n' : trimmed + '\r\n';
  }
  const lines = body.split('\r\n').map((line) => trimTrailingWsp(line).replace(/[ \t]+/g, ' '));
  const trimmed = stripTrailingEmptyLines(lines.join('\r\n'));
  return trimmed === '' ? '' : trimmed + '\r\n';
}

/** Parses `a=b; c=d` tag lists. `null` on a malformed or duplicated tag. */
export function parseTags(value: string): Map<string, string> | null {
  const tags = new Map<string, string>();
  for (const part of value.split(';')) {
    if (part.trim() === '') continue;
    const eq = part.indexOf('=');
    if (eq < 1) return null;
    const name = part.slice(0, eq).trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || tags.has(name)) return null;
    tags.set(name, part.slice(eq + 1).replace(/[ \t\r\n]+/g, ' ').trim());
  }
  return tags;
}

/** Lowercase domain of the (only) address of a `From`-like header value, or `null`. */
export function addressDomain(headerValue: string): string | null {
  const unfolded = headerValue.replace(/\r\n(?=[ \t])/g, '');
  const angle = /<([^<>]{1,320})>\s*$/.exec(unfolded);
  const candidate = (angle ? angle[1] : unfolded).trim();
  const at = candidate.lastIndexOf('@');
  if (at < 1) return null;
  const domain = candidate.slice(at + 1).trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain) ? domain : null;
}

/** Lowercased address of a header that holds exactly ONE address; `null` with several or none. */
export function singleAddressOf(headerValue: string): string | null {
  const unfolded = headerValue.replace(/\r\n(?=[ \t])/g, '').trim();
  const angles = [...unfolded.matchAll(/<([^<>]*)>/g)];
  if (angles.length > 1) return null;
  // Any other `@` outside the brackets may be a second recipient: not safe.
  if (angles.length === 1 && unfolded.replace(angles[0][0], '').includes('@')) return null;
  const candidate = (angles.length ? angles[0][1] : unfolded).trim().toLowerCase();
  return /^[^\s@<>,;:"]+@[^\s@<>,;:"]+$/.test(candidate) ? candidate : null;
}

/** Lowercased address of a header value (`Name <a@b>` or `a@b`), or `null`. */
export function addressOf(headerValue: string): string | null {
  const unfolded = headerValue.replace(/\r\n(?=[ \t])/g, '');
  const angle = /<([^<>]{1,320})>/.exec(unfolded);
  const candidate = (angle ? angle[1] : unfolded.split(',')[0]).trim().toLowerCase();
  return /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(candidate) ? candidate : null;
}

/** Lowercase address without the `+tag` of its local part (`user+caf_=x@gmail.com` -> `user@gmail.com`). */
export function normalizeForwarder(address: string | null | undefined): string | null {
  const addr = address ? addressOf(address) : null;
  if (!addr) return null;
  const at = addr.lastIndexOf('@');
  const local = addr.slice(0, at).split('+')[0];
  return local ? `${local}@${addr.slice(at + 1)}` : null;
}
