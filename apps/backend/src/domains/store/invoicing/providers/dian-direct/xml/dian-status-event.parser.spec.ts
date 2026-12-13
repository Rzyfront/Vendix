import { parseDianStatusEventResponse } from './dian-status-event.parser';

const wrap = (inner: string, status = '00', description = 'Procesado Correctamente.') =>
  `<s:Envelope><s:Body><GetStatusEventResponse><GetStatusEventResult>` +
  `<b:IsValid>true</b:IsValid><b:StatusCode>${status}</b:StatusCode>` +
  `<b:StatusDescription>${description}</b:StatusDescription>` +
  (inner ? `<b:XmlBase64Bytes>${Buffer.from(inner, 'utf-8').toString('base64')}</b:XmlBase64Bytes>` : '') +
  `</GetStatusEventResult></GetStatusEventResponse></s:Body></s:Envelope>`;

const documentResponse = (code: string, date: string, uuid: string, description = '') =>
  `<cac:DocumentResponse><cac:Response><cbc:ResponseCode>${code}</cbc:ResponseCode>` +
  (description ? `<cbc:Description>${description}</cbc:Description>` : '') +
  `<cbc:EffectiveDate>${date}</cbc:EffectiveDate></cac:Response>` +
  `<cac:DocumentReference><cbc:ID>EV-1</cbc:ID><cbc:UUID schemeName="CUDE-SHA384">${uuid}</cbc:UUID></cac:DocumentReference>` +
  `</cac:DocumentResponse>`;

describe('parseDianStatusEventResponse', () => {
  it('extracts every RADIAN event of the decoded ApplicationResponse with code, date and CUDE', () => {
    const xml =
      `<ApplicationResponse>` +
      documentResponse('030', '2026-12-01', 'cude-030', 'Acuse de recibo') +
      documentResponse('032', '2026-12-02', 'cude-032') +
      `</ApplicationResponse>`;

    const result = parseDianStatusEventResponse(wrap(xml));

    expect(result.status_code).toBe('00');
    expect(result.status_description).toBe('Procesado Correctamente.');
    expect(result.events).toEqual([
      { event_code: '030', event_date: '2026-12-01', cude: 'cude-030', description: 'Acuse de recibo' },
      { event_code: '032', event_date: '2026-12-02', cude: 'cude-032', description: null },
    ]);
  });

  it('ignores DocumentResponse blocks whose code is not a RADIAN event (e.g. the DIAN verdict 02)', () => {
    const xml =
      `<ApplicationResponse>` +
      documentResponse('02', '2026-12-01', 'x') +
      documentResponse('031', '2026-12-03', 'cude-031', 'Mercancía incompleta') +
      `</ApplicationResponse>`;

    const result = parseDianStatusEventResponse(wrap(xml));

    expect(result.events.map((e) => e.event_code)).toEqual(['031']);
  });

  it('keeps one entry per code (the first one) when DIAN repeats a code', () => {
    const xml =
      documentResponse('030', '2026-12-01', 'a') + documentResponse('030', '2026-12-04', 'b');

    const result = parseDianStatusEventResponse(wrap(xml));

    expect(result.events).toHaveLength(1);
    expect(result.events[0].cude).toBe('a');
  });

  it('falls back to IssueDate when EffectiveDate is absent', () => {
    const xml =
      `<cac:DocumentResponse><cbc:IssueDate>2026-11-30</cbc:IssueDate>` +
      `<cac:Response><cbc:ResponseCode listID="1">033</cbc:ResponseCode></cac:Response></cac:DocumentResponse>`;

    const result = parseDianStatusEventResponse(wrap(xml));

    expect(result.events).toEqual([
      { event_code: '033', event_date: '2026-11-30', cude: null, description: null },
    ]);
  });

  it('returns no events, but the DIAN status, when the invoice has no events', () => {
    const result = parseDianStatusEventResponse(
      wrap('', '66', 'No se encontraron eventos para el documento'),
    );

    expect(result).toEqual({
      status_code: '66',
      status_description: 'No se encontraron eventos para el documento',
      events: [],
    });
  });

  it('never throws on an unreadable body', () => {
    const result = parseDianStatusEventResponse('not xml at all');

    expect(result.events).toEqual([]);
    expect(result.status_code).toBe('unknown');
  });
});
