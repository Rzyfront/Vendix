/**
 * Parser of the DIAN `GetStatusEvent` answer (QUI-1188).
 *
 * `GetStatusEvent(trackId = CUFE)` returns the usual `DianResponse` envelope;
 * the events registered on the invoice travel base64-encoded in
 * `XmlBase64Bytes` as an `ApplicationResponse` with one `cac:DocumentResponse`
 * per event (`cac:Response/cbc:ResponseCode` = event code, plus its date and
 * the event CUDE in `cac:DocumentReference/cbc:UUID`).
 *
 * Deliberately tolerant: it matches any namespace prefix, ignores blocks whose
 * code is not a RADIAN event (030–051) and never throws. A response with an
 * unexpected shape yields no events and the DIAN status, so the caller keeps
 * what it already stored instead of failing the screen.
 */

export interface DianQueriedEvent {
  event_code: string;
  /** `YYYY-MM-DD` as reported by DIAN, when present. */
  event_date: string | null;
  /** CUDE of the event, when present. */
  cude: string | null;
  description: string | null;
}

export interface DianStatusEventParseResult {
  status_code: string;
  status_description: string;
  events: DianQueriedEvent[];
}

const RADIAN_EVENT_CODE = /^0(3\d|4\d|5[01])$/;

function firstTag(xml: string, tag: string): string | null {
  const match = xml.match(
    new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`),
  );
  const value = match?.[1]?.trim();
  return value ? value : null;
}

function allBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(
    `<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`,
    'g',
  );
  return Array.from(xml.matchAll(re), (m) => m[1]);
}

function decodeApplicationResponse(soap_xml: string): string {
  const encoded = firstTag(soap_xml, 'XmlBase64Bytes');
  if (!encoded) return '';
  try {
    return Buffer.from(encoded, 'base64').toString('utf-8');
  } catch {
    return '';
  }
}

export function parseDianStatusEventResponse(
  soap_xml: string,
): DianStatusEventParseResult {
  const raw = typeof soap_xml === 'string' ? soap_xml : '';
  const status_code = firstTag(raw, 'StatusCode') ?? 'unknown';
  const status_description = firstTag(raw, 'StatusDescription') ?? '';

  const application_response = decodeApplicationResponse(raw);
  const events: DianQueriedEvent[] = [];
  const seen = new Set<string>();

  for (const block of allBlocks(application_response, 'DocumentResponse')) {
    const response = firstTag(block, 'Response') ?? block;
    const event_code = firstTag(response, 'ResponseCode');
    if (!event_code || !RADIAN_EVENT_CODE.test(event_code) || seen.has(event_code)) {
      continue;
    }
    seen.add(event_code);

    const reference = firstTag(block, 'DocumentReference') ?? '';
    const date = firstTag(response, 'EffectiveDate') ?? firstTag(block, 'IssueDate');

    events.push({
      event_code,
      event_date: date ? date.slice(0, 10) : null,
      cude: firstTag(reference, 'UUID'),
      description: firstTag(response, 'Description'),
    });
  }

  return { status_code, status_description, events };
}
