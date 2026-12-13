import { PlatformDianEventsService } from './platform-dian-events.service';

/**
 * QUI-1188: platform invoices live in `fiscal_transmissions`; their RADIAN
 * events go to `platform_dian_events`. Vendix (issuer) reads the buyer events
 * from DIAN and only registers 034. Every DIAN call here is a mock.
 */

const PLATFORM_ORG = 1;

const acceptedInvoice = {
  id: 7,
  organization_id: PLATFORM_ORG,
  source_type: 'platform_invoice',
  document_type: 'sales_invoice',
  document_number: 'FEV-10',
  dian_status: 'accepted',
  cufe: 'cufe-7',
  sent_at: new Date('2026-11-20T15:00:00Z'),
  created_at: new Date('2026-11-20T15:00:00Z'),
};

const snapshots = [
  {
    metadata: {
      kind: 'platform_invoice_snapshot',
      issue_date: '2026-11-20',
    },
  },
  {
    metadata: {
      kind: 'platform_acquirer_snapshot',
      legal_name: 'Comercio SAS',
      tax_id: '900.123.456',
      tax_id_dv: '7',
      person_type: '2',
    },
  },
];

function build(opts: {
  transmission?: unknown;
  rows?: any[];
  query?: any;
  queryThrows?: boolean;
  send?: any;
} = {}) {
  const rows: any[] = opts.rows ?? [];
  let nextId = 100;
  const platform_dian_events = {
    findMany: jest.fn(async ({ where }: any) =>
      rows
        .filter((r) => r.fiscal_transmission_id === where.fiscal_transmission_id)
        .sort((a, b) => b.id - a.id),
    ),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: nextId++, synced_at: null, event_date: null, cude: null, ...data };
      rows.push(row);
      return row;
    }),
    // Mirrors the conditional claim of a retry: status IN (...) OR stale pending.
    updateMany: jest.fn(async ({ where, data }: any) => {
      const row = rows.find((r) => r.id === where.id);
      const matches =
        row &&
        where.OR.some((c: any) =>
          c.status?.in
            ? c.status.in.includes(row.status)
            : row.status === c.status &&
              row.updated_at instanceof Date &&
              row.updated_at < c.updated_at.lt,
        );
      if (!matches) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = rows.find((r) => r.id === where.id);
      Object.assign(row, data);
      return row;
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const key = where.fiscal_transmission_id_event_code;
      const row = rows.find(
        (r) => r.fiscal_transmission_id === key.fiscal_transmission_id && r.event_code === key.event_code,
      );
      if (row) return Object.assign(row, update);
      const created = { id: nextId++, ...create };
      rows.push(created);
      return created;
    }),
  };
  const prisma: any = {
    fiscal_transmissions: {
      findFirst: jest.fn().mockResolvedValue(
        opts.transmission === undefined ? acceptedInvoice : opts.transmission,
      ),
    },
    fiscal_evidences: { findMany: jest.fn().mockResolvedValue(snapshots) },
    platform_dian_events,
  };
  const provider = {
    queryDocumentEvents: opts.queryThrows
      ? jest.fn().mockRejectedValue(new Error('no config'))
      : jest.fn().mockResolvedValue(
          opts.query ?? {
            success: true,
            dian_configuration_id: 3,
            status_code: '00',
            message: 'ok',
            events: [],
            response_xml: '<x/>',
          },
        ),
    sendDocumentEvent: jest.fn().mockResolvedValue(
      opts.send ?? {
        success: true,
        event_code: '034',
        dian_configuration_id: 3,
        cude: 'cude-034',
        status_code: '00',
        message: 'Evento 034 registrado en RADIAN',
        request_xml: '<req/>',
        response_xml: '<res/>',
        errors: [],
      },
    ),
  };
  const svc = new PlatformDianEventsService(
    { withoutScope: () => prisma } as any,
    { requirePlatformContext: jest.fn().mockResolvedValue({ organization_id: PLATFORM_ORG }) } as any,
    provider as any,
  );
  return { svc, prisma, provider, rows };
}

const dianEvents = (...events: Array<[string, string]>) => ({
  success: true,
  dian_configuration_id: 3,
  status_code: '00',
  message: 'ok',
  events: events.map(([event_code, event_date]) => ({
    event_code,
    event_date,
    cude: `cude-${event_code}`,
    description: null,
  })),
  response_xml: '<x/>',
});

describe('PlatformDianEventsService (QUI-1188)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    // 15:00 UTC = 10:00 in Bogotá.
    jest.setSystemTime(new Date('2026-12-15T15:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  describe('which documents admit events', () => {
    it('reads the platform invoice from fiscal_transmissions of the platform org (not invoices)', async () => {
      const { svc, prisma } = build({ rows: [{ id: 1, fiscal_transmission_id: 7, event_code: '030', status: 'accepted' }] });

      const events = await svc.listEvents(7);

      expect(prisma.fiscal_transmissions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 7, organization_id: PLATFORM_ORG } }),
      );
      expect(prisma.platform_dian_events.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { fiscal_transmission_id: 7 } }),
      );
      expect(events.map((e) => e.event_code)).toEqual(['030']);
      expect(prisma.invoices).toBeUndefined();
      expect(prisma.dian_document_events).toBeUndefined();
    });

    it.each([
      ['credit note', { source_type: 'platform_credit_note', document_type: 'credit_note' }],
      ['debit note', { source_type: 'platform_debit_note', document_type: 'debit_note' }],
      ['support document', { source_type: 'platform_support_document', document_type: 'support_document' }],
    ])('refuses a %s with FISCAL_DOCUMENT_UNSUPPORTED', async (_label, override) => {
      const { svc, prisma } = build({ transmission: { ...acceptedInvoice, ...override } });

      await expect(svc.getSummary(7)).rejects.toMatchObject({
        errorCode: 'FISCAL_DOCUMENT_UNSUPPORTED',
      });
      expect(prisma.platform_dian_events.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ['not accepted', { dian_status: 'rejected' }],
      ['accepted without CUFE', { cufe: null }],
    ])('refuses an invoice %s with DIAN_EVENT_001', async (_label, override) => {
      const { svc, provider } = build({ transmission: { ...acceptedInvoice, ...override } });

      await expect(svc.syncFromDian(7)).rejects.toMatchObject({ errorCode: 'DIAN_EVENT_001' });
      expect(provider.queryDocumentEvents).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown id', null],
      ['a transmission that is not a platform document', { ...acceptedInvoice, source_type: 'invoice' }],
    ])('answers INVOICING_FIND_001 for %s', async (_label, transmission) => {
      const { svc } = build({ transmission });

      await expect(svc.listEvents(99)).rejects.toMatchObject({ errorCode: 'INVOICING_FIND_001' });
    });
  });

  describe('getSummary', () => {
    it('returns status, history, last sync and the 034 eligibility', async () => {
      const synced_at = new Date('2026-12-14T12:00:00Z');
      const { svc } = build({
        rows: [
          { id: 1, fiscal_transmission_id: 7, event_code: '030', status: 'accepted', event_date: new Date('2026-12-01T00:00:00Z'), synced_at },
          { id: 2, fiscal_transmission_id: 7, event_code: '032', status: 'accepted', event_date: new Date('2026-12-04T00:00:00Z'), synced_at },
        ],
      });

      const summary = await svc.getSummary(7);

      expect(summary).toMatchObject({
        invoice_id: 7,
        document_number: 'FEV-10',
        cufe: 'cufe-7',
        status: 'goods_received',
        last_synced_at: synced_at,
        tacit_acceptance: { allowed: true, available_from: '2026-12-11' },
      });
      expect(summary.events.map((e) => e.event_code)).toEqual(['032', '030']);
    });
  });

  describe('syncFromDian', () => {
    it('stores each event DIAN reports, tied to the transmission, as dian_sync', async () => {
      const { svc, provider, prisma, rows } = build({
        query: dianEvents(['030', '2026-12-01'], ['032', '2026-12-04']),
      });

      const result = await svc.syncFromDian(7);

      expect(provider.queryDocumentEvents).toHaveBeenCalledWith('cufe-7');
      expect(prisma.platform_dian_events.upsert).toHaveBeenCalledTimes(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fiscal_transmission_id: 7,
            organization_id: PLATFORM_ORG,
            event_code: '032',
            source: 'dian_sync',
            status: 'accepted',
            cude: 'cude-032',
            referenced_cufe: 'cufe-7',
            event_date: new Date('2026-12-04T00:00:00Z'),
          }),
        ]),
      );
      expect(result.sync).toEqual({ success: true, status_code: '00', message: 'ok' });
      expect(result.status).toBe('goods_received');
    });

    it('a successful query without events still reports when DIAN was consulted', async () => {
      const { svc } = build();

      const result = await svc.syncFromDian(7);

      expect(result.events).toHaveLength(0);
      expect(result.last_synced_at).toEqual(new Date('2026-12-15T15:00:00Z'));
    });

    it('stores only the acceptance-cycle events 030-034 (one row per code)', async () => {
      const { svc, prisma, rows } = build({
        query: dianEvents(['030', '2026-12-01'], ['037', '2026-12-02'], ['045', '2026-12-03']),
      });

      await svc.syncFromDian(7);

      expect(prisma.platform_dian_events.upsert).toHaveBeenCalledTimes(1);
      expect(rows.map((r) => r.event_code)).toEqual(['030']);
    });

    it('a second sync updates instead of duplicating', async () => {
      const { svc, rows } = build({ query: dianEvents(['030', '2026-12-01']) });

      await svc.syncFromDian(7);
      await svc.syncFromDian(7);

      expect(rows.filter((r) => r.event_code === '030')).toHaveLength(1);
    });

    it('keeps the stored events and reports the failure when DIAN cannot be queried', async () => {
      const { svc, prisma } = build({
        queryThrows: true,
        rows: [{ id: 1, fiscal_transmission_id: 7, event_code: '030', status: 'accepted' }],
      });

      const result = await svc.syncFromDian(7);

      expect(result.sync).toEqual({ success: false, status_code: 'error', message: 'no config' });
      expect(result.events).toHaveLength(1);
      expect(prisma.platform_dian_events.upsert).not.toHaveBeenCalled();
    });
  });

  describe('syncFromDian with a DIAN error envelope', () => {
    it('reports failure with the DIAN message when StatusCode is not 00, and stores nothing', async () => {
      const { svc, prisma } = build({
        query: { ...dianEvents(['030', '2026-12-01']), status_code: '66', message: 'CUFE no encontrado' },
      });

      const result = await svc.syncFromDian(7);

      expect(result.sync).toEqual({
        success: false,
        status_code: '66',
        message: 'La DIAN respondió con el código 66: CUFE no encontrado',
      });
      expect(prisma.platform_dian_events.upsert).not.toHaveBeenCalled();
      expect(result.last_synced_at).toBeNull();
    });
  });

  describe('registerEvent', () => {
    it.each(['030', '031', '032', '033', '037', ''])(
      'refuses %j with DIAN_EVENT_007 without touching DIAN or the DB',
      async (code) => {
        const { svc, provider, prisma } = build();

        await expect(svc.registerEvent(7, { event_code: code })).rejects.toMatchObject({
          errorCode: 'DIAN_EVENT_007',
        });
        expect(provider.queryDocumentEvents).not.toHaveBeenCalled();
        expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
        expect(prisma.fiscal_transmissions.findFirst).not.toHaveBeenCalled();
      },
    );

    it('registers 034 after re-checking DIAN, as issuer, towards the buyer snapshot', async () => {
      const { svc, provider, rows } = build({
        query: dianEvents(['030', '2026-12-01'], ['032', '2026-12-04']),
      });

      const event = await svc.registerEvent(7, { event_code: '034' });

      expect(provider.queryDocumentEvents).toHaveBeenCalledWith('cufe-7');
      expect(provider.sendDocumentEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event_code: '034',
          event_number: String(event.id),
          generated_by: 'issuer',
          referenced_document_number: 'FEV-10',
          referenced_document_key: 'cufe-7',
          referenced_document_date: '2026-11-20',
          issue_date: '2026-12-15',
          customer: {
            document_type: '31',
            document_number: '900123456',
            document_dv: '7',
            legal_name: 'Comercio SAS',
          },
        }),
      );
      expect(event).toMatchObject({
        event_code: '034',
        source: 'vendix',
        status: 'accepted',
        cude: 'cude-034',
        fiscal_transmission_id: 7,
        dian_configuration_id: 3,
      });
      expect(rows.filter((r) => r.event_code === '034')).toHaveLength(1);
    });

    it('sends the sworn statement the annex requires as cbc:Note (032 date, buyer name and NIT-DV)', async () => {
      const { svc, provider } = build({ query: dianEvents(['032', '2026-12-04']) });

      await svc.registerEvent(7, { event_code: '034' });

      expect(provider.sendDocumentEvent.mock.calls[0][0].note).toBe(
        'Manifiesto bajo la gravedad de juramento que transcurridos 3 días hábiles contados desde la creación del Recibo de bienes y servicios 2026-12-04 el adquirente Comercio SAS identificado con NIT 900123456-7 no manifestó expresamente la aceptación o rechazo de la referida factura en el término establecido.',
      );
    });

    it('refuses 034 when DIAN answers the query with a non-OK StatusCode', async () => {
      const { svc, provider, prisma } = build({
        query: { ...dianEvents(['032', '2026-12-04']), status_code: '66', message: 'Error de validación' },
      });

      await expect(svc.registerEvent(7, { event_code: '034' })).rejects.toMatchObject({
        errorCode: 'DIAN_EVENT_006',
      });
      expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
      expect(prisma.platform_dian_events.create).not.toHaveBeenCalled();
    });

    it('stores a transport failure (no DIAN verdict) as error, not rejected', async () => {
      const { svc } = build({
        query: dianEvents(['032', '2026-12-04']),
        send: {
          success: false, event_code: '034', dian_configuration_id: 3, cude: 'cude-x',
          message: 'timeout of 30000ms exceeded', request_xml: '<r/>',
          errors: [{ message: 'timeout of 30000ms exceeded' }],
        },
      });

      const event = await svc.registerEvent(7, { event_code: '034' });

      expect(event).toMatchObject({ status: 'error', dian_status_message: expect.stringContaining('timeout of 30000ms exceeded') });
    });

    // Real shape of a timeout / network error / DIAN unavailable: the SOAP client
    // returns raw_response '' and sendDocumentEvent parses it to status 'unknown'.
    it.each([
      ['timeout (empty response)', ''],
      ['SOAP fault without verdict', '<s:Envelope><s:Body><s:Fault><faultstring>Unauthorized</faultstring></s:Fault></s:Body></s:Envelope>'],
    ])('stores a 034 without DIAN verdict (%s) as error, never rejected', async (_label, response_xml) => {
      const { svc } = build({
        query: dianEvents(['032', '2026-12-04']),
        send: {
          success: false, event_code: '034', dian_configuration_id: 3, cude: 'cude-x',
          tracking_id: 'cude-x', status_code: 'unknown', message: 'Evento 034 rechazado',
          request_xml: '<r/>', response_xml, errors: [],
        },
      });

      const event = await svc.registerEvent(7, { event_code: '034' });

      expect(event.status).toBe('error');
      expect(event.dian_status_message).toMatch(/resultado.*desconocido/i);
    });

    it('answers 409 DIAN_EVENT_003 when a simultaneous 034 already created the row', async () => {
      const { svc, provider, prisma } = build({ query: dianEvents(['032', '2026-12-04']) });
      prisma.platform_dian_events.create.mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
      );

      await expect(svc.registerEvent(7, { event_code: '034' })).rejects.toMatchObject({
        errorCode: 'DIAN_EVENT_003',
      });
      expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
    });

    it('does not retransmit a 034 another request is sending right now (fresh pending)', async () => {
      const { svc, provider } = build({
        query: dianEvents(['032', '2026-12-04']),
        rows: [{ id: 50, fiscal_transmission_id: 7, event_code: '034', status: 'pending', updated_at: new Date() }],
      });

      await expect(svc.registerEvent(7, { event_code: '034' })).rejects.toMatchObject({
        errorCode: 'DIAN_EVENT_003',
      });
      expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
    });

    it('only one of two simultaneous retries of a failed 034 transmits', async () => {
      const { svc, provider } = build({
        query: dianEvents(['032', '2026-12-04']),
        rows: [{ id: 50, fiscal_transmission_id: 7, event_code: '034', status: 'rejected', updated_at: new Date() }],
      });

      const results = await Promise.allSettled([
        svc.registerEvent(7, { event_code: '034' }),
        svc.registerEvent(7, { event_code: '034' }),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({
        reason: expect.objectContaining({ errorCode: 'DIAN_EVENT_003' }),
      });
      expect(provider.sendDocumentEvent).toHaveBeenCalledTimes(1);
      expect(provider.sendDocumentEvent.mock.calls[0][0].event_number).toBe('50');
    });

    it('takes over a pending 034 abandoned for more than 5 minutes', async () => {
      const { svc, provider } = build({
        query: dianEvents(['032', '2026-12-04']),
        rows: [{
          id: 50, fiscal_transmission_id: 7, event_code: '034', status: 'pending',
          updated_at: new Date(Date.now() - 10 * 60 * 1000),
        }],
      });

      const event = await svc.registerEvent(7, { event_code: '034' });

      expect(event).toMatchObject({ id: 50, status: 'accepted' });
      expect(provider.sendDocumentEvent).toHaveBeenCalledTimes(1);
    });

    it('refuses 034 with DIAN_EVENT_006 when the buyer claimed (fresh from DIAN)', async () => {
      const { svc, provider } = build({
        query: dianEvents(['032', '2026-12-04'], ['031', '2026-12-07']),
      });

      await expect(svc.registerEvent(7, { event_code: '034' })).rejects.toMatchObject({
        errorCode: 'DIAN_EVENT_006',
      });
      expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
    });

    it('refuses 034 before the 3 business days lapse', async () => {
      jest.setSystemTime(new Date('2026-12-10T15:00:00Z'));
      const { svc, provider, prisma } = build({ query: dianEvents(['032', '2026-12-04']) });

      await expect(svc.registerEvent(7, { event_code: '034' })).rejects.toMatchObject({
        errorCode: 'DIAN_EVENT_006',
      });
      expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
      expect(prisma.platform_dian_events.create).not.toHaveBeenCalled();
    });

    it('refuses 034 when DIAN cannot confirm the current state', async () => {
      const { svc, provider } = build({
        queryThrows: true,
        rows: [{ id: 1, fiscal_transmission_id: 7, event_code: '032', status: 'accepted', event_date: new Date('2026-12-04T00:00:00Z') }],
      });

      await expect(svc.registerEvent(7, { event_code: '034' })).rejects.toMatchObject({
        errorCode: 'DIAN_EVENT_006',
      });
      expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
    });

    it('refuses a second 034 with DIAN_EVENT_003', async () => {
      const { svc, provider } = build({
        query: dianEvents(['032', '2026-12-04'], ['034', '2026-12-11']),
      });

      await expect(svc.registerEvent(7, { event_code: '034' })).rejects.toMatchObject({
        errorCode: 'DIAN_EVENT_003',
      });
      expect(provider.sendDocumentEvent).not.toHaveBeenCalled();
    });

    it('persists a DIAN rejection and reuses the same row (same consecutive) on retry', async () => {
      const { svc, provider, rows } = build({
        query: dianEvents(['032', '2026-12-04']),
        send: {
          success: false, event_code: '034', dian_configuration_id: 3, cude: 'cude-x',
          status_code: '99', message: 'Rechazado', request_xml: '<r/>',
          response_xml: '<s:Envelope><s:Body><b:StatusCode>99</b:StatusCode></s:Body></s:Envelope>',
          errors: [{ code: 'R1', message: 'x' }],
        },
      });

      const first = await svc.registerEvent(7, { event_code: '034' });
      const second = await svc.registerEvent(7, { event_code: '034' });

      expect(first.status).toBe('rejected');
      expect(second.id).toBe(first.id);
      expect(provider.sendDocumentEvent.mock.calls[1][0].event_number).toBe(String(first.id));
      expect(rows.filter((r) => r.event_code === '034')).toHaveLength(1);
    });

    it('persists an error (not pending) when the provider throws before SOAP', async () => {
      const { svc, provider } = build({ query: dianEvents(['032', '2026-12-04']) });
      provider.sendDocumentEvent.mockRejectedValueOnce(new Error('sin certificado'));

      const event = await svc.registerEvent(7, { event_code: '034' });

      expect(event).toMatchObject({ status: 'error', dian_status_message: expect.stringContaining('sin certificado'), cude: null });
    });
  });
});
