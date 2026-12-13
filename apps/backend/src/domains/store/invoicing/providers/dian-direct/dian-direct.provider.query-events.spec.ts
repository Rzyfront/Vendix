import { DianDirectProvider } from './dian-direct.provider';

const eventsXml =
  '<ApplicationResponse><cac:DocumentResponse><cac:Response><cbc:ResponseCode>032</cbc:ResponseCode>' +
  '<cbc:EffectiveDate>2026-12-02</cbc:EffectiveDate></cac:Response>' +
  '<cac:DocumentReference><cbc:UUID>cude-032</cbc:UUID></cac:DocumentReference></cac:DocumentResponse></ApplicationResponse>';

const soapAnswer = (status: string, xml = '') =>
  `<s:Envelope><b:StatusCode>${status}</b:StatusCode><b:StatusDescription>ok</b:StatusDescription>` +
  (xml ? `<b:XmlBase64Bytes>${Buffer.from(xml).toString('base64')}</b:XmlBase64Bytes>` : '') +
  '</s:Envelope>';

function buildProvider(response: Record<string, unknown>) {
  const soap = { getStatusEvent: jest.fn().mockResolvedValue(response) };
  const provider = new DianDirectProvider(
    {} as any, {} as any, {} as any, soap as any, {} as any, {} as any, {} as any, {} as any,
  );
  const ws = { signer: {}, certificate_der_base64: 'cert' };
  Object.assign(provider as any, {
    loadConfig: jest.fn().mockResolvedValue({ id: 7, environment: 'test' }),
    loadWsCredentials: jest.fn().mockResolvedValue(ws),
  });
  return { provider, soap, ws };
}

describe('DianDirectProvider.queryDocumentEvents (QUI-1188)', () => {
  it('queries GetStatusEvent by CUFE with the configured environment and WS-Security, and parses the events', async () => {
    const { provider, soap, ws } = buildProvider({
      success: true, timed_out: false, raw_response: soapAnswer('00', eventsXml),
    });

    const result = await provider.queryDocumentEvents('cufe-1');

    expect(soap.getStatusEvent).toHaveBeenCalledWith('cufe-1', 'test', ws);
    expect(result).toEqual({
      success: true,
      dian_configuration_id: 7,
      status_code: '00',
      message: 'ok',
      events: [{ event_code: '032', event_date: '2026-12-02', cude: 'cude-032', description: null }],
      response_xml: soapAnswer('00', eventsXml),
    });
  });

  it('reports a transport failure (timeout / SOAP fault) as unsuccessful, without events', async () => {
    const { provider } = buildProvider({
      success: false, timed_out: true, failure_class: 'timeout', raw_response: '', status_message: 'timeout',
    });

    const result = await provider.queryDocumentEvents('cufe-1');

    expect(result.success).toBe(false);
    expect(result.events).toEqual([]);
    expect(result.message).toBe('timeout');
  });

  it('never calls the DIAN with a blank CUFE', async () => {
    const { provider, soap } = buildProvider({ success: true, raw_response: '' });

    await expect(provider.queryDocumentEvents('  ')).rejects.toThrow('CUFE');
    expect(soap.getStatusEvent).not.toHaveBeenCalled();
  });
});
