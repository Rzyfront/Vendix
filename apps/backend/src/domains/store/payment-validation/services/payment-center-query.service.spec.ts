import { PLAN_NOT_INCLUDED } from '../auto/payment-auto-rules';
import { RequestContextService } from '@common/context/request-context.service';
import { PaymentCenterQueryService } from './payment-center-query.service';

// Se mockea la clase de conciliación: aquí solo importa su contrato.
jest.mock('./payment-matching.service', () => ({
  PaymentMatchingService: class {},
  lastDigits: (value: string | null) => value?.slice(-4) ?? null,
}));
jest.mock('../auto/payment-auto-validation.service', () => ({ PaymentAutoValidationService: class {} }));

jest.mock('../disclaimer/payment-disclaimer.service', () => ({ PaymentDisclaimerService: class {} }));

const STORE_ID = 7;

describe('PaymentCenterQueryService', () => {
  let service: PaymentCenterQueryService;
  let raw: { $queryRaw: jest.Mock; [k: string]: any };
  let prisma: any;
  let matching: { summarize: jest.Mock; getSettings: jest.Mock };
  let s3: { getPresignedUrl: jest.Mock };
  let auto: { explain: jest.Mock };
  let disclaimer: { isAccepted: jest.Mock };

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run({ store_id: STORE_ID, organization_id: 1, user_id: 9, is_super_admin: false, is_owner: true }, fn);

  /** SQL de la consulta n (Prisma.Sql plano: texto con $n y sus valores). */
  const asPg = (q: any) => ({ sql: q.text as string, values: q.values as unknown[] });
  const sqlOf = (call: number) => asPg(raw.$queryRaw.mock.calls[call][0]);
  const dataQuery = () => asPg(raw.$queryRaw.mock.calls.map((c) => c[0]).find((q) => /LIMIT/.test(q.text)));

  const orderRow = (over: Record<string, unknown> = {}) => ({
    source_type: 'order_payment',
    source_id: 11,
    origin_id: 5,
    order_id: 5,
    origin_number: 'ORD-5',
    payment_request_id: null,
    layaway_plan_id: null,
    reservation_id: null,
    customer_id: 3,
    customer_name: 'Ana Pérez',
    method_type: 'bank_transfer',
    method_name: 'Transferencia',
    bank_account_id: 2,
    bank_account_name: 'Bancolombia ahorros',
    bank_account_number: '12345678901234',
    amount: '150000.00',
    currency: 'COP',
    state: 'pending',
    validation_state: 'pending',
    has_receipt: true,
    receipt_s3_key: 'receipts/secret-key.png',
    receipt_uploaded_at: new Date('2027-03-01T10:00:00Z'),
    channel: 'ecommerce',
    lane: 'ecommerce',
    reference: 'TRX-1',
    order_state: 'pending_payment',
    created_at: new Date('2027-03-01T09:00:00Z'),
    paid_at: null,
    registered_at: new Date('2027-03-01T09:00:00Z'),
    ...over,
  });

  beforeEach(() => {
    raw = { $queryRaw: jest.fn().mockResolvedValue([]) };
    prisma = {
      withoutScope: () => raw,
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
    };
    matching = {
      summarize: jest.fn().mockResolvedValue(new Map()),
      getSettings: jest.fn().mockResolvedValue({ enabled: false }),
    };
    s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://signed.example/receipt') };
    auto = { explain: jest.fn().mockResolvedValue(null) };
    disclaimer = { isAccepted: jest.fn().mockResolvedValue(true) };
    service = new PaymentCenterQueryService(prisma, matching as any, s3 as any, auto as any, disclaimer as any);
  });

  describe('list', () => {
    it('pone el scope de tienda en cada origen del UNION', async () => {
      raw.$queryRaw.mockResolvedValue([{ total: 0 }]);
      await run(() => service.list({}));
      const { sql, values } = dataQuery();
      for (const scope of [/o\.store_id = \$\d+/, /pr\.store_id = \$\d+/, /pl\.store_id = \$\d+/, /lp\.store_id = \$\d+/]) {
        expect(sql).toMatch(scope);
      }
      expect(values.filter((v: unknown) => v === STORE_ID).length).toBeGreaterThanOrEqual(7);
      // No es un origen: pagos a proveedores ni suscripción de Vendix.
      expect(sql).not.toMatch(/supplier_payments|subscription/i);
    });

    it('traduce cada filtro del ticket a SQL con valores parametrizados', async () => {
      raw.$queryRaw.mockResolvedValue([{ total: 0 }]);
      await run(() =>
        service.list({
          date_from: '2027-03-01',
          date_to: '2027-03-31',
          state: ['pending', 'succeeded'],
          validation_state: ['pending'],
          validation_source: ['assistant'],
          method_type: ['bank_transfer'],
          bank_account_id: [2, 4],
          source: ['order_payment', 'payment_request'],
          channel: ['pos'],
          has_receipt: true,
          amount_min: 1000,
          amount_max: 500000,
          search: 'ana',
          sort_by: 'amount',
          sort_order: 'asc',
          page: 3,
          limit: 10,
        }),
      );
      const { sql, values } = dataQuery();
      expect(sql).toMatch(/u\.effective_at >= \$\d+/);
      expect(sql).toMatch(/u\.effective_at <= \$\d+/);
      for (const col of ['u.state IN', 'u.validation_state IN', 'u.validation_source IN', 'u.method_type IN', 'u.bank_account_id IN', 'u.source_type IN', 'u.channel IN', 'u.has_receipt =', 'u.amount >=', 'u.amount <=']) {
        expect(sql).toContain(col);
      }
      expect(sql).toMatch(/ORDER BY u\.amount ASC, u\.source_type ASC, u\.source_id ASC LIMIT \$\d+ OFFSET \$\d+/);
      expect(values).toEqual(expect.arrayContaining(['pending', 'succeeded', 'bank_transfer', 2, 4, 'order_payment', 'payment_request', 'pos', true, 1000, 500000, '%ana%', 10, 20]));
      expect(values.filter((v) => v instanceof Date)).toHaveLength(2);
    });

    it('la búsqueda cubre cliente, orden y referencia, y un número también el valor', async () => {
      raw.$queryRaw.mockResolvedValue([{ total: 0 }]);
      await run(() => service.list({ search: '150000' }));
      const { sql, values } = dataQuery();
      for (const col of ['u.customer_name ILIKE', 'u.customer_email ILIKE', 'u.customer_document ILIKE', 'u.origin_number ILIKE', 'u.search_refs ILIKE', 'u.amount = ']) {
        expect(sql).toContain(col);
      }
      expect(values).toContain(150000);

      raw.$queryRaw.mockClear();
      await run(() => service.list({ search: 'ORD-9' }));
      expect(dataQuery().sql).not.toContain('u.amount = ');
    });

    it('acota page/limit (máx. 100, por defecto 20) y ordena por fecha desc con desempate estable', async () => {
      raw.$queryRaw.mockResolvedValue([{ total: 0 }]);
      await run(() => service.list({ limit: 999 }));
      expect(dataQuery().values).toEqual(expect.arrayContaining([100, 0]));
      expect(dataQuery().sql).toMatch(/ORDER BY u\.effective_at DESC, u\.source_type DESC, u\.source_id DESC/);
      raw.$queryRaw.mockClear();
      const out = await run(() => service.list({}));
      expect(out).toMatchObject({ page: 1, limit: 20 });
    });

    it('deriva el estado de validación: re-subir comprobante tras un rechazo vuelve a pendiente', async () => {
      raw.$queryRaw.mockResolvedValue([{ total: 0 }]);
      await run(() => service.list({}));
      const { sql } = dataQuery();
      const flat = sql.replace(/\s+/g, ' ');
      // Pago de orden: manual pendiente en orden pending_payment, sin registro / pendiente / rechazado con comprobante nuevo.
      // D15: solo transferencias son validables (efectivo/tarjeta siguen por caja).
      expect(flat).toContain("sys.type::text = 'bank_transfer'");
      expect(flat).not.toContain("sys.type::text NOT IN ('wallet', 'wompi')");
      expect(flat).toContain("sys.processing_mode::text <> 'ON_DELIVERY'");
      expect(flat).toContain("o.state::text = 'pending_payment'");
      expect(flat).toContain("(p.receipt_uploaded_at AT TIME ZONE 'UTC') > r.rejected_at");
      // Rechazado y luego cobrado en la orden («Registrar pago»): nunca «rechazado».
      expect(flat).toContain("WHEN r.status::text = 'rejected' AND p.state::text NOT IN ('succeeded', 'captured') THEN 'rejected'");
      expect(flat).toContain("WHEN r.status::text = 'rejected' AND pr.status::text <> 'paid' THEN 'rejected'");
      // Anticipo: awaiting_confirmation con la misma regla sobre transfer_submitted_at.
      expect(flat).toContain("pr.status::text = 'awaiting_confirmation'");
      expect(flat).toContain('pr.transfer_submitted_at > r.rejected_at');
      // QUI-1488: lo ya cobrado por transferencia queda por verificar desde que se publicó, no antes.
      expect(flat).toContain('p.created_at >= (SELECT started_at');
      expect(flat).toContain("ELSE 'not_required'");
    });

    it('mapea la fila: origen, cliente, método, cuenta con solo últimos 4 y sin llave del comprobante', async () => {
      raw.$queryRaw.mockImplementation(async (q: any) =>
        /COUNT\(\*\)/.test(q.text) ? [{ total: 1n }] : [orderRow()],
      );
      const out = await run(() => service.list({}));
      expect(out.total).toBe(1);
      const item = out.data[0];
      expect(item).toMatchObject({
        ref: 'order_payment:11',
        source_type: 'order_payment',
        source_id: 11,
        origin: { type: 'order', id: 5, number: 'ORD-5', order_id: 5, payment_request_id: null },
        customer: { id: 3, name: 'Ana Pérez' },
        method: { type: 'bank_transfer', name: 'Transferencia' },
        bank_account: { id: 2, name: 'Bancolombia ahorros', last4: '1234' },
        amount: 150000,
        validation_state: 'pending',
        has_receipt: true,
        channel: 'ecommerce',
      });
      const json = JSON.stringify(out);
      expect(json).not.toContain('12345678901234');
      expect(json).not.toContain('secret-key');
    });

    it('dice si el pago es de una mesa: verificarlo no emite la factura', async () => {
      raw.$queryRaw.mockImplementation(async (q: any) =>
        /COUNT\(\*\)/.test(q.text) ? [{ total: 2n }] : [orderRow({ at_table: true }), orderRow({ source_id: 12 })],
      );
      const out = await run(() => service.list({}));
      expect(dataQuery().sql).toMatch(/table_session_id[\s\S]+AS at_table FROM u/);
      expect(out.data.map((item: any) => item.at_table)).toEqual([true, false]);
    });

    it('exige tienda en el contexto', async () => {
      const spy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue(undefined);
      await expect(service.list({})).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
      spy.mockRestore();
    });

    it('F2 (ticket 4): con el asistente activo, solo las filas pendientes llevan su indicador de confianza', async () => {
      const validated = { ...orderRow(), source_id: 12, validation_state: 'validated' };
      raw.$queryRaw.mockImplementation(async (q: any) =>
        /COUNT\(\*\)/.test(q.text) ? [{ total: 2n }] : [orderRow(), validated],
      );
      matching.getSettings.mockResolvedValue({ enabled: true });
      const candidate = { notice_id: 9, payment_ref: 'order_payment:11', score: 90, band: 'verified', explanation: 'Valor exacto', ambiguous: false, trusted: true };
      matching.summarize.mockResolvedValue(new Map([['order_payment:11', candidate]]));
      const out = await run(() => service.list({}));
      expect(matching.summarize.mock.calls[0][0].map((p: any) => p.ref)).toEqual(['order_payment:11']);
      expect(out.data.map((i: any) => i.match)).toEqual([candidate, null]);
    });

    it('F2: include_match=false (export) no consulta la conciliación aunque el asistente esté activo', async () => {
      raw.$queryRaw.mockImplementation(async (q: any) =>
        /COUNT\(\*\)/.test(q.text) ? [{ total: 1n }] : [orderRow()],
      );
      matching.getSettings.mockResolvedValue({ enabled: true });
      const out = await run(() => service.list({ include_match: false }));
      expect(matching.summarize).not.toHaveBeenCalled();
      expect(out.data[0].match).toBeNull();
    });

    it('F2: con el asistente apagado el listado no consulta la conciliación', async () => {
      raw.$queryRaw.mockImplementation(async (q: any) =>
        /COUNT\(\*\)/.test(q.text) ? [{ total: 1n }] : [orderRow()],
      );
      const out = await run(() => service.list({}));
      expect(matching.summarize).not.toHaveBeenCalled();
      expect(out.data[0].match).toBeNull();
    });
  });

  describe('summary', () => {
    it('devuelve las 4 tarjetas con la tienda explícita', async () => {
      raw.$queryRaw.mockResolvedValue([
        {
          received_amount: '900000', received_count: 3n,
          pending_amount: '250000', pending_count: 2n,
          validated_today_amount: '100000', validated_today_count: 1n,
          rejected_count: 4n,
        },
      ]);
      const out = await run(() => service.summary({ date_from: '2027-03-01', date_to: '2027-03-31' }));
      expect(out).toEqual({
        total_received: { amount: 900000, count: 3 },
        pending_validation: { amount: 250000, count: 2 },
        validated_today: { amount: 100000, count: 1 },
        rejected: { count: 4 },
      });
      const { sql, values } = sqlOf(0);
      expect(sql).toMatch(/o\.store_id = \$\d+/);
      expect(sql).toContain("u.validation_state = 'pending'");
      expect(sql).toContain("u.validation_state = 'rejected' AND u.rejected_at >=");
      expect(values).toContain('succeeded');
      expect(values).toContain(STORE_ID);
    });
  });

  describe('queue', () => {
    const queueRows = () => [
      orderRow({ source_id: 1, registered_at: new Date('2027-03-01T08:00:00Z') }),
      orderRow({ source_type: 'payment_request', source_id: 2, payment_request_id: 2, order_id: null, origin_number: 'deposit', registered_at: new Date('2027-03-02T08:00:00Z'), bank_account_id: null }),
    ];
    const mockRows = () =>
      raw.$queryRaw.mockImplementation(async (q: any) => (/COUNT\(\*\)/.test(q.text) ? [{ total: 2n }] : queueRows()));

    it('solo pendientes validables y los más antiguos primero', async () => {
      mockRows();
      await run(() => service.queue({}));
      const { sql } = dataQuery();
      expect(sql).toContain("u.validation_state = 'pending'");
      // QUI-1488: toda transferencia se verifica, sin importar de dónde viene.
      expect(sql).not.toContain('u.source_type IN');
      expect(sql.replace(/\s+/g, ' ')).toContain('ORDER BY u.collected ASC, u.registered_at ASC, u.source_type ASC, u.source_id ASC');
    });

    it('con el asistente apagado no consulta la conciliación y match es null', async () => {
      mockRows();
      matching.getSettings.mockResolvedValue({ enabled: false });
      const out = await run(() => service.queue({}));
      expect(matching.summarize).not.toHaveBeenCalled();
      expect(out.data.map((i) => i.match)).toEqual([null, null]);
      expect(out.total).toBe(2);
    });

    it('con el asistente activo adjunta el mejor candidato por pago', async () => {
      mockRows();
      matching.getSettings.mockResolvedValue({ enabled: true });
      const candidate = { notice_id: 9, payment_ref: 'order_payment:1', score: 95, band: 'verified', explanation: 'Valor exacto', ambiguous: false, trusted: true };
      matching.summarize.mockResolvedValue(new Map([['order_payment:1', candidate]]));
      const out = await run(() => service.queue({}));
      const arg = matching.summarize.mock.calls[0][0];
      expect(arg.map((p: any) => p.ref)).toEqual(['order_payment:1', 'payment_request:2']);
      expect(arg[0]).toMatchObject({ source_type: 'order_payment', source_id: 1, amount: 150000, channel: 'ecommerce', customer_name: 'Ana Pérez', bank_account_id: 2 });
      expect(arg[0].registered_at).toBeInstanceOf(Date);
      expect(out.data[0].match).toEqual(candidate);
      expect(out.data[1].match).toBeNull();
    });
  });

  describe('detail', () => {
    beforeEach(() => {
      Object.assign(prisma, {
        payment_validation_records: { findFirst: jest.fn().mockResolvedValue(null) },
        bank_payment_notice_uses: { findFirst: jest.fn().mockResolvedValue(null) },
        bank_payment_notices: { findFirst: jest.fn() },
        payment_requests: { findFirst: jest.fn() },
        order_events: { findMany: jest.fn().mockResolvedValue([]) },
        orders: { findFirst: jest.fn().mockResolvedValue(null) },
        users: { findMany: jest.fn().mockResolvedValue([]) },
      });
    });

    it('rechaza una referencia inválida con 400', async () => {
      await expect(run(() => service.detail('foo:1'))).rejects.toMatchObject({ errorCode: 'PAYVAL_INVALID_REF' });
      expect(raw.$queryRaw).not.toHaveBeenCalled();
    });

    it('QUI-1449: dice por qué un pago pendiente no se validó solo, y si no se puede calcular el detalle igual se muestra', async () => {
      raw.$queryRaw.mockResolvedValue([orderRow()]);
      const decision = { status: 'blocked', reasons: [{ code: 'above_cap', text: 'El valor supera el tope.' }] };
      auto.explain.mockResolvedValueOnce(decision).mockRejectedValueOnce(new Error('x'));
      expect((await run(() => service.detail('order_payment:11'))).auto_validation).toEqual(decision);
      expect((await run(() => service.detail('order_payment:11'))).auto_validation).toBeNull();
      auto.explain.mockClear();
      raw.$queryRaw.mockResolvedValue([orderRow({ validation_state: 'validated', validation_source: 'assistant' })]);
      expect(await run(() => service.detail('order_payment:11'))).toMatchObject({ validation_source: 'assistant', auto_validation: null });
      expect(auto.explain).not.toHaveBeenCalled();
    });

    it('QUI-1464: sin aceptar el aviso de responsabilidad vigente dice que está en pausa', async () => {
      raw.$queryRaw.mockResolvedValue([orderRow()]);
      disclaimer.isAccepted.mockResolvedValue(false);
      auto.explain.mockResolvedValueOnce({ status: 'ready', reasons: [] });
      expect((await run(() => service.detail('order_payment:11'))).auto_validation).toMatchObject({
        status: 'blocked', reasons: [{ code: 'disclaimer_pending' }],
      });
      // Con la automática apagada no se nombra.
      expect((await run(() => service.detail('order_payment:11'))).auto_validation).toBeNull();
    });

    it('QUI-1522: si el plan no la incluye dice eso, no que falta aceptar el aviso', async () => {
      raw.$queryRaw.mockResolvedValue([orderRow()]);
      disclaimer.isAccepted.mockResolvedValue(false);
      auto.explain.mockResolvedValueOnce(PLAN_NOT_INCLUDED);
      expect((await run(() => service.detail('order_payment:11'))).auto_validation).toEqual(PLAN_NOT_INCLUDED);
    });

    it('404 cuando el pago no es de la tienda', async () => {
      raw.$queryRaw.mockResolvedValue([]);
      await expect(run(() => service.detail('order_payment:99'))).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_FOUND' });
      const { sql, values } = sqlOf(0);
      expect(sql).toMatch(/o\.store_id = \$\d+/);
      expect(values).toEqual(expect.arrayContaining(['order_payment', 99, STORE_ID]));
    });

    it('arma comprobante, validación, aviso usado e historial ordenado, sin número de cuenta ni llave S3', async () => {
      raw.$queryRaw.mockResolvedValue([orderRow()]);
      prisma.payment_validation_records.findFirst.mockResolvedValue({
        validation_source: 'manual',
        validated_by_user_id: null,
        validated_at: null,
        rejected_by_user_id: 20,
        rejected_at: new Date('2027-03-01T12:00:00Z'),
        rejection_reason: 'No coincide el valor',
        score: 70,
        explanation: 'Valor exacto',
        events: [
          { created_at: new Date('2027-03-01T12:00:00Z'), action: 'rejected', actor_user_id: 20, reason: 'No coincide el valor' },
        ],
      });
      prisma.bank_payment_notice_uses.findFirst.mockResolvedValue({ notice_id: 4, used_at: new Date('2027-03-01T13:00:00Z'), method: 'manual' });
      prisma.bank_payment_notices.findFirst.mockResolvedValue({
        id: 4, bank: 'bancolombia', amount: '150000.00', currency: 'COP',
        occurred_at: new Date('2027-03-01T09:30:00Z'), payer_name: 'ANA PEREZ', destination_account_last4: '1234', reference: null,
        source: { name: 'Correo del local', email: 'local@example.com' },
      });
      prisma.payment_assistant_destination_accounts = {
        findMany: jest.fn().mockResolvedValue([
          { bank_account: { name: 'Ahorros', account_number: '99991234', bank_name: 'Bancolombia', bank_code: null } },
          { bank_account: { name: 'Nequi caja', account_number: '3000001234', bank_name: 'Nequi', bank_code: null } },
        ]),
      };
      prisma.order_events.findMany.mockResolvedValue([
        { created_at: new Date('2027-03-01T09:00:00Z'), event_type: 'payment_registered', actor_user_id: null, actor_label: 'Ana Pérez', payload: null },
      ]);
      prisma.users.findMany.mockResolvedValue([{ id: 20, first_name: 'Luis', last_name: 'Gómez' }]);

      const out: any = await run(() => service.detail('order_payment:11'));

      expect(out.ref).toBe('order_payment:11');
      expect(out.receipt).toEqual({
        available: true,
        url: 'https://signed.example/receipt',
        download_url: 'https://signed.example/receipt',
        expires_in_seconds: 300,
        uploaded_at: '2027-03-01T10:00:00.000Z',
        uploaded_by: 'Cliente',
      });
      expect(s3.getPresignedUrl).toHaveBeenCalledWith('receipts/secret-key.png', 300);
      // QUI-1197: «Descargar» firma con Content-Disposition: attachment.
      expect(s3.getPresignedUrl).toHaveBeenCalledWith('receipts/secret-key.png', 300, {
        downloadName: expect.stringMatching(/^comprobante-pago-\d+\.png$/),
      });
      expect(out.validation).toMatchObject({
        state: 'pending',
        source: 'manual',
        rejected_by: { id: 20, name: 'Luis Gómez' },
        reason: 'No coincide el valor',
        score: 70,
        explanation: 'Valor exacto',
      });
      expect(out.matched_notice).toMatchObject({ id: 4, bank: 'bancolombia', amount: 150000, payer_name: 'ANA PEREZ', destination_account_last4: '1234', method: 'manual' });
      // QUI-1467: por qué correo y a qué cuenta entró.
      expect(out.matched_notice).toMatchObject({
        source: { name: 'Correo del local', email: 'local@example.com' }, destination_account_name: 'Ahorros',
      });
      expect(out.history.map((h: any) => h.action)).toEqual(['payment_registered', 'rejected']);
      expect(out.history[0].actor).toEqual({ id: null, name: 'Ana Pérez' });
      expect(out.history[1]).toMatchObject({ actor: { id: 20, name: 'Luis Gómez' }, reason: 'No coincide el valor' });
      const json = JSON.stringify(out);
      expect(json).not.toContain('12345678901234');
      expect(json).not.toContain('receipt_s3_key');
      expect(prisma.order_events.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: STORE_ID, order_id: 5, payment_id: 11 } }));
      expect(prisma.payment_validation_records.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: STORE_ID, source_type: 'order_payment', source_id: 11 } }));
    });

    it('avisa que revertir quita la propina, salvo en una venta a crédito', async () => {
      raw.$queryRaw.mockResolvedValue([orderRow()]);
      for (const [order, removes] of [[{ payment_form: '1' }, true], [{ payment_form: '2' }, false], [null, false]] as const) {
        prisma.orders.findFirst.mockResolvedValue(order);
        const out: any = await run(() => service.detail('order_payment:11'));
        expect(out.revert_removes_tip).toBe(removes);
      }
      expect(prisma.orders.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 5, store_id: STORE_ID, tip_amount: { gt: 0 } } }),
      );
    });

    it('el anticipo mezcla su ciclo de vida con los eventos de validación', async () => {
      raw.$queryRaw.mockResolvedValue([
        orderRow({ source_type: 'payment_request', source_id: 8, payment_request_id: 8, order_id: null, receipt_s3_key: null, has_receipt: false, bank_account_id: null }),
      ]);
      prisma.payment_requests.findFirst.mockResolvedValue({
        description: 'Anticipo reserva', created_by_user_id: 20, created_at: new Date('2027-03-01T08:00:00Z'),
        transfer_submitted_at: new Date('2027-03-01T09:00:00Z'), confirmed_by_user_id: null, confirmed_at: null,
      });
      prisma.users.findMany.mockResolvedValue([{ id: 20, first_name: 'Luis', last_name: null }]);
      const out: any = await run(() => service.detail('payment_request:8'));
      expect(out.description).toBe('Anticipo reserva');
      expect(out.receipt).toMatchObject({ available: false, url: null });
      expect(out.history.map((h: any) => h.action)).toEqual(['created', 'receipt_submitted']);
      expect(out.history[0].actor).toEqual({ id: 20, name: 'Luis' });
      expect(prisma.payment_requests.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 8, store_id: STORE_ID } }));
    });

    it('separe y reservas muestran su plan o su reserva', async () => {
      raw.$queryRaw.mockResolvedValue([
        orderRow({ source_type: 'layaway_payment', source_id: 3, origin_id: 6, order_id: null, layaway_plan_id: 6, validation_state: 'not_required', receipt_s3_key: null, has_receipt: false }),
      ]);
      const out: any = await run(() => service.detail('layaway_payment:3'));
      expect(out.validation.state).toBe('not_required');
      expect(out.origin).toMatchObject({ type: 'layaway_plan', id: 6 });
      expect(out.collected).toBe(false);
    });
  });
});
