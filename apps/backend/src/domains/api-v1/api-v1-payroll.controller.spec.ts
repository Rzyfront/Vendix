import 'reflect-metadata';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import { ApiV1PayrollController } from './api-v1-payroll.controller';
import {
  buildFiscalKit,
  errorCode,
  failure,
} from '../../testing/api-v1/api-v1-fiscal-kit';
import { PAYROLL_REQUEST_EXAMPLE } from './openapi/api-v1-openapi.examples';
import { validateV1Body } from './fiscal/api-v1-validation';
import { V1CreatePayrollDocumentDto } from './dto/api-v1-payroll.dto';

/** A fresh copy of the documented example (it adds up). */
const body = (patch: (b: any) => void = () => undefined) => {
  const b = JSON.parse(JSON.stringify(PAYROLL_REQUEST_EXAMPLE));
  patch(b);
  return b;
};

describe('/api/v1/payroll-documents (nómina electrónica ya liquidada)', () => {
  let kit: ReturnType<typeof buildFiscalKit>;
  let ctrl: ApiV1PayrollController;

  beforeEach(() => {
    kit = buildFiscalKit();
    ctrl = new ApiV1PayrollController(kit.payroll, kit.responses);
  });
  afterEach(() => jest.restoreAllMocks());

  const create = (
    b: unknown,
    key = 'nomina-1',
    p = kit.principal(),
  ) =>
    kit.call(ctrl, ApiV1PayrollController, 'create', p, (req) => [req, b, key], 'POST');

  describe('éxito con llave de producción', () => {
    it('numera, envía con el motor del ERP y responde el documento aceptado', async () => {
      const out = await create(body());

      expect(out).toMatchObject({
        kind: 'payroll',
        environment: 'live',
        test: false,
        status: 'accepted',
        dian_status: 'accepted',
        currency: 'COP',
        period: { start: '2026-11-01', end: '2026-11-30', payment_date: '2026-11-30' },
        employee: { document_type: 'CC', document_number: '1020304050', name: 'Laura Gómez Pérez' },
        totals: { earnings: 1623500, deductions: 113880, net: 1509620 },
        emission: { attempted: true, success: true, phase: null, error_code: null },
      });
      expect(out.number).toBe(`NEA${out.id}`);
      expect(out.cune).toBe(`CUNE-NEA${out.id}`);
      expect(out.sent_at).not.toBeNull();

      // The partner's amounts reach the engine as they are: nothing is recalculated.
      expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(1);
      const sent = kit.payrollProvider.sendLiquidatedDocument.mock.calls[0][0];
      expect(sent).toMatchObject({
        prefix: 'NEA',
        consecutive: String(out.id),
        payroll_period: '5',
        worker: {
          document_type: '13',
          document_number: '1020304050',
          first_name: 'Laura',
          last_name: 'Gómez',
          second_last_name: 'Pérez',
          contract_type: '2',
          worker_type: '01',
          sub_type: '00',
          employee_code: 'EMP-001',
          salary: 1423500,
          hire_date: '2025-02-01',
          work_department: '11',
          work_city: '11001',
        },
        payment: { form: '1', method: '47', payment_dates: ['2026-11-30'] },
        earnings: { worked_days: 30, base_salary: 1423500, transport_subsidy: 200000 },
        deductions: { health_pct: 4, health_amount: 56940, pension_pct: 4, pension_amount: 56940 },
      });
      expect(sent.period_start.toISOString()).toBe('2026-11-01T12:00:00.000Z');
      expect(sent.period_end.toISOString()).toBe('2026-11-30T12:00:00.000Z');

      // Persisted: number, CUNE, signed XML and the DIAN result.
      expect(kit.db.payroll).toHaveLength(1);
      expect(kit.db.payroll[0]).toMatchObject({
        store_id: 1,
        environment: 'live',
        idempotency_key: 'nomina-1',
        number: `NEA${out.id}`,
        status: 'accepted',
        xml_document: expect.stringContaining(`NEA${out.id}`),
      });
      expect(kit.planGate.assertIncludes).toHaveBeenCalledWith(
        'payroll',
        { organization_id: 1, store_id: 1 },
        { document: 'payroll' },
      );
    });

    it('rechazo de la DIAN: 201 con status rejected y el mensaje en emission', async () => {
      kit.payrollProvider.sendLiquidatedDocument.mockResolvedValueOnce({
        success: false,
        tracking_id: 'CUNE-X',
        cune: 'CUNE-X',
        xml: '<x/>',
        message: 'Documento rechazado: NIE024 regla',
      });
      const out = await create(body());
      expect(out).toMatchObject({
        status: 'rejected',
        dian_status: 'rejected',
        cune: 'CUNE-X',
        emission: { attempted: true, success: false, phase: 'send', message: 'Documento rechazado: NIE024 regla' },
      });
    });

    it('falla del envío (sin certificado, conexión): status error, el documento queda numerado', async () => {
      kit.payrollProvider.sendLiquidatedDocument.mockRejectedValueOnce(
        new Error('No active DIAN payroll configuration for fiscal entity 100'),
      );
      const out = await create(body());
      expect(out).toMatchObject({
        status: 'error',
        dian_status: null,
        cune: null,
        emission: {
          attempted: true,
          success: false,
          phase: 'send',
          message: 'No active DIAN payroll configuration for fiscal entity 100',
        },
      });
      expect(out.number).toBe(`NEA${out.id}`);
    });

    it('consulta, XML y lista del comercio de la llave', async () => {
      const out = await create(body());
      const p = kit.principal();
      const got = await kit.call(ctrl, ApiV1PayrollController, 'get', p, (req) => [req, String(out.id)]);
      expect(got).toMatchObject({ id: out.id, number: out.number, status: 'accepted' });
      expect(got.emission).toBeUndefined();

      const res: any = { status: jest.fn().mockReturnThis(), type: jest.fn().mockReturnThis(), send: jest.fn() };
      await kit.call(ctrl, ApiV1PayrollController, 'getXml', p, (req) => [req, String(out.id), res]);
      expect(res.type).toHaveBeenCalledWith('application/xml');
      expect(res.send).toHaveBeenCalledWith(expect.stringContaining(`NEA${out.id}`));

      const list = await kit.call(ctrl, ApiV1PayrollController, 'list', p, (req) => [req, {}]);
      expect(list).toEqual({ data: [expect.objectContaining({ id: out.id })], total: 1 });

      // Another store never sees it.
      const other = kit.principal({ store_id: 2 });
      const e = await failure(
        kit.call(ctrl, ApiV1PayrollController, 'get', other, (req) => [req, String(out.id)]),
      );
      expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
    });

    it('sin configuración DIAN de producción: 409 antes de numerar', async () => {
      kit.db.dian[1] = ['test'];
      const e = await failure(create(body()));
      expect(errorCode(e)).toBe('API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG');
      expect(kit.db.payroll).toHaveLength(0);
      expect(kit.payrollProvider.sendLiquidatedDocument).not.toHaveBeenCalled();
    });

    it('la regla de ambiente consulta la configuración DIAN de nómina, no la de facturación', async () => {
      await create(body());
      expect(kit.globalPrisma.dian_configurations.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ configuration_type: 'payroll' }),
        }),
      );
    });

    it('plan sin nómina electrónica: el 403 del gate pasa sin numerar', async () => {
      kit.planGate.assertIncludes.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.PLAN_MODULE_NOT_INCLUDED),
      );
      const e = await failure(create(body()));
      expect(errorCode(e)).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(kit.db.payroll).toHaveLength(0);
      expect(kit.db.idem).toHaveLength(0);
    });

    it('un scope solo de lectura no emite', async () => {
      const p = kit.principal({ scopes: ['fiscal:documents:read'] });
      const e = await failure(create(body(), 'k', p));
      expect(e.getStatus()).toBe(403);
      expect(kit.db.payroll).toHaveLength(0);
    });
  });

  describe('validación de totales (el documento debe cuadrar)', () => {
    it('totals.net que no cuadra: 400 API_V1_PAYROLL_INCONSISTENT con esperado y recibido', async () => {
      const e = await failure(create(body((b) => (b.totals.net = 1500000))));
      expect(e.getStatus()).toBe(400);
      expect(errorCode(e)).toBe('API_V1_PAYROLL_INCONSISTENT');
      expect((e.getResponse() as any).details.fields).toEqual({
        'totals.net': ['No cuadra: devengos menos deducciones es 1509620.00 y totals.net es 1500000.00.'],
      });
      expect(kit.touchedCore()).toEqual([]);
    });

    it('devengos y deducciones que no suman lo declarado: un mensaje por total', async () => {
      const e = await failure(
        create(
          body((b) => {
            b.earnings.overtime = [{ hours: 4, percentage: 25, amount: 30000 }];
            b.deductions.retention = 10000;
          }),
        ),
      );
      expect(errorCode(e)).toBe('API_V1_PAYROLL_INCONSISTENT');
      const fields = (e.getResponse() as any).details.fields;
      expect(fields['totals.earnings']).toEqual([
        'No cuadra: la suma de los devengos es 1653500.00 y totals.earnings es 1623500.00.',
      ]);
      expect(fields['totals.deductions']).toEqual([
        'No cuadra: la suma de las deducciones es 123880.00 y totals.deductions es 113880.00.',
      ]);
    });

    it('cuadra con todos los conceptos que el motor suma (horas extra, bonos, primas, cesantías, otras deducciones)', async () => {
      const out = await create(
        body((b) => {
          b.earnings.overtime = [{ hours: 4, percentage: 25, amount: 30000 }];
          b.earnings.bonuses = [{ taxable: 10000, non_taxable: 5000 }];
          b.earnings.primas = { quantity: 15, payment: 100000.5 };
          b.earnings.cesantias = { payment: 50000, percentage: 8.33, interest_payment: 6000 };
          b.deductions.retention = 10000;
          b.deductions.other_deductions = [{ description: 'Libranza', amount: 20000.25 }];
          b.totals = { earnings: 1824500.5, deductions: 143880.25, net: 1680620.25 };
        }),
      );
      expect(out.status).toBe('accepted');
    });

    it('fechas fuera de orden: 400 con el campo', async () => {
      const e = await failure(
        create(
          body((b) => {
            b.period.end = '2026-10-31';
            b.employee.hire_date = '2026-12-15';
          }),
        ),
      );
      expect(errorCode(e)).toBe('API_V1_PAYROLL_INCONSISTENT');
      expect(Object.keys((e.getResponse() as any).details.fields).sort()).toEqual([
        'employee.hire_date',
        'period.end',
      ]);
    });

    it('estructura inválida: 422 API_V1_VALIDATION por campo, igual que factura', async () => {
      const e = await failure(
        create(
          body((b) => {
            b.employee.document_type = 'XX';
            b.totals.net = 'mucho';
            b.store_id = 9;
            b.extra = true;
          }),
        ),
      );
      expect(e.getStatus()).toBe(422);
      expect(errorCode(e)).toBe('API_V1_VALIDATION');
      expect(kit.touchedCore()).toEqual([]);
    });

    it.each([
      ['employee', (b: any) => (b.employee = [])],
      ['employee.work_location', (b: any) => (b.employee.work_location = [])],
      ['period', (b: any) => (b.period = [])],
      ['payment', (b: any) => (b.payment = [])],
      ['totals', (b: any) => (b.totals = [])],
      ['earnings.primas', (b: any) => (b.earnings.primas = [])],
      ['earnings.bonuses', (b: any) => (b.earnings.bonuses = [[]])],
    ])('un array donde va un objeto (%s): 422, nunca 500 ni un documento a medias', async (field, patch) => {
      const e = await failure(create(body(patch)));
      expect(errorCode(e)).toBe('API_V1_VALIDATION');
      expect(Object.keys((e.getResponse() as any).details.fields)).toContain(field);
      expect(kit.touchedCore()).toEqual([]);
    });

    it('booleanos como texto ("false") no se convierten en true: 422', async () => {
      const e = await failure(create(body((b) => (b.employee.integral_salary = 'false'))));
      expect(errorCode(e)).toBe('API_V1_VALIDATION');
      expect(Object.keys((e.getResponse() as any).details.fields)).toEqual(['employee.integral_salary']);
    });

    it('un monto por encima de lo que guarda la columna DECIMAL(14,2): 422', async () => {
      const e = await failure(create(body((b) => (b.employee.salary = 1_000_000_000_000))));
      expect(errorCode(e)).toBe('API_V1_VALIDATION');
      expect(Object.keys((e.getResponse() as any).details.fields)).toEqual(['employee.salary']);
    });

    it('store_id en el cuerpo: 422 como en factura (el comercio sale de la llave)', async () => {
      const e = await failure(create(body((b) => (b.store_id = 2))));
      expect(errorCode(e)).toBe('API_V1_VALIDATION');
      expect((e.getResponse() as any).details.fields).toHaveProperty('store_id');
    });

    it('sin Idempotency-Key: 422 API_V1_IDEMPOTENCY_KEY_REQUIRED', async () => {
      const e = await failure(create(body(), ''));
      expect(errorCode(e)).toBe('API_V1_IDEMPOTENCY_KEY_REQUIRED');
    });

    it('el ejemplo documentado es un cuerpo válido', async () => {
      await expect(validateV1Body(V1CreatePayrollDocumentDto, body())).resolves.toBeDefined();
    });
  });

  describe('idempotencia', () => {
    it('misma llave y mismo cuerpo: el mismo documento, sin volver a numerar ni enviar', async () => {
      const first = await create(body());
      const again = await create(body());
      expect(again).toMatchObject({ id: first.id, number: first.number, idempotency_replayed: true });
      expect(kit.db.payroll).toHaveLength(1);
      expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(1);
    });

    it('el orden de las llaves del JSON no cambia el documento', async () => {
      const first = await create(body());
      const b = body();
      const reordered = { totals: b.totals, deductions: b.deductions, earnings: b.earnings, payment: b.payment, employee: b.employee, period: b.period };
      const again = await create(reordered);
      expect(again.id).toBe(first.id);
    });

    it('misma llave con otro cuerpo: 409 API_V1_IDEMPOTENCY_CONFLICT', async () => {
      await create(body());
      const e = await failure(
        create(body((b) => {
          b.earnings.base_salary = 1400000;
          b.totals = { earnings: 1600000, deductions: 113880, net: 1486120 };
        })),
      );
      expect(errorCode(e)).toBe('API_V1_IDEMPOTENCY_CONFLICT');
      expect(kit.db.payroll).toHaveLength(1);
    });

    it('otra llave: otro documento con otro número', async () => {
      const a = await create(body(), 'k-a');
      const b = await create(body(), 'k-b');
      expect(b.id).not.toBe(a.id);
      expect(b.number).not.toBe(a.number);
    });

    it('segunda barrera: un documento ya creado con la llave (primer intento caído) se repite, no se renumera', async () => {
      await create(body());
      // The first request died after creating the document: its idempotency row is gone.
      kit.db.idem = [];
      const again = await create(body());
      expect(again).toMatchObject({ id: kit.db.payroll[0].id, idempotency_replayed: true });
      expect(kit.db.payroll).toHaveLength(1);
      expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(1);
    });

    describe('reintento con la misma llave completa lo que quedó a medias', () => {
      /** Moves the row and the idempotency row past the takeover TTL. */
      const age = () => {
        const old = new Date(Date.now() - 10 * 60_000);
        kit.db.payroll.forEach((r) => (r.updated_at = old));
        kit.db.idem.forEach((r) => (r.updated_at = old));
      };

      it('caída entre crear la fila y numerarla: el reintento numera y envía la misma fila', async () => {
        // The first request died right after creating the row: no number,
        // pending, and its idempotency row still pending.
        kit.payrollTable.update.mockImplementationOnce(async () => {
          throw new Error('process killed');
        });
        await failure(create(body()));
        expect(kit.db.payroll).toHaveLength(1);
        expect(kit.db.payroll[0]).toMatchObject({ number: null, status: 'pending' });
        expect(kit.payrollProvider.sendLiquidatedDocument).not.toHaveBeenCalled();
        expect(kit.db.idem[0]).toMatchObject({ status: 'pending' });
        age();
        kit.globalPrisma.api_v1_idempotency_keys.updateMany.mockResolvedValueOnce({ count: 1 });

        const again = await create(body());

        const id = kit.db.payroll[0].id;
        expect(again).toMatchObject({
          id,
          number: `NEA${id}`,
          status: 'accepted',
          idempotency_replayed: true,
          emission: { attempted: true, success: true },
        });
        expect(kit.db.payroll).toHaveLength(1);
        expect(kit.db.payroll[0]).toMatchObject({ number: `NEA${id}`, status: 'accepted' });
        expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(1);
        expect(kit.payrollProvider.sendLiquidatedDocument.mock.calls[0][0].consecutive).toBe(String(id));
      });

      it('caída tras numerar y antes de enviar: el reintento envía con el mismo número', async () => {
        const send = kit.payrollProvider.sendLiquidatedDocument;
        send.mockImplementationOnce(async () => {
          throw new Error('process killed');
        });
        // Simulate the crash: the row is numbered and the key completed, but
        // the DIAN result was never stored (the row stays pending).
        const first = await create(body());
        Object.assign(kit.db.payroll[0], { status: 'pending', dian_message: null, emission_error_code: null });
        age();

        const again = await create(body());
        expect(again).toMatchObject({ id: first.id, number: first.number, status: 'accepted', idempotency_replayed: true });
        expect(kit.db.payroll).toHaveLength(1);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1][0].consecutive).toBe(String(first.id));
      });

      it('un documento pendiente reciente (primer intento en curso) no se reenvía', async () => {
        await create(body());
        Object.assign(kit.db.payroll[0], { status: 'pending', sent_at: null });
        const again = await create(body());
        expect(again).toMatchObject({ status: 'pending', idempotency_replayed: true });
        expect(again.emission).toBeUndefined();
        expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(1);
      });

      it('envío fallido (status error): la misma llave reintenta sobre la misma fila y actualiza el estado', async () => {
        kit.payrollProvider.sendLiquidatedDocument.mockRejectedValueOnce(
          new Error('connect ETIMEDOUT vpfe.dian.gov.co'),
        );
        const first = await create(body());
        expect(first).toMatchObject({ status: 'error' });

        const again = await create(body());
        expect(again).toMatchObject({
          id: first.id,
          number: first.number,
          status: 'accepted',
          dian_status: 'accepted',
          idempotency_replayed: true,
          emission: { attempted: true, success: true },
        });
        expect(kit.db.payroll).toHaveLength(1);
        expect(kit.db.payroll[0]).toMatchObject({ status: 'accepted', emission_error_code: null });
        expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(2);
        expect(kit.payrollProvider.sendLiquidatedDocument.mock.calls[1][0].consecutive).toBe(String(first.id));

        // Once accepted, the key only replays.
        await create(body());
        expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(2);
      });

      it('el reintento que vuelve a fallar deja status error con el nuevo mensaje', async () => {
        kit.payrollProvider.sendLiquidatedDocument
          .mockRejectedValueOnce(new Error('primera falla'))
          .mockRejectedValueOnce(new Error('segunda falla'));
        await create(body());
        const again = await create(body());
        expect(again).toMatchObject({ status: 'error', emission: { message: 'segunda falla' } });
        expect(kit.db.payroll).toHaveLength(1);
        expect(kit.db.payroll[0].dian_message).toBe('segunda falla');
      });

      it('sin veredicto de la DIAN no hay rechazo: queda en error y la misma llave lo termina', async () => {
        kit.payrollProvider.sendLiquidatedDocument.mockResolvedValueOnce({
          success: false,
          dian_status: 'pending',
          tracking_id: 'CUNE-X',
          cune: 'CUNE-X',
          message: 'La DIAN no confirmó si recibió el documento.',
        });
        const first = await create(body());
        expect(first).toMatchObject({ status: 'error', dian_status: null, cune: 'CUNE-X' });
        expect(await create(body())).toMatchObject({ id: first.id, status: 'accepted' });
      });

      it('datos inválidos (rechazo de la DIAN): la misma llave devuelve el mismo rechazo sin reenviar', async () => {
        kit.payrollProvider.sendLiquidatedDocument.mockResolvedValueOnce({
          success: false,
          tracking_id: 'CUNE-X',
          cune: 'CUNE-X',
          xml: '<x/>',
          message: 'Documento rechazado: NIE024 regla',
        });
        const first = await create(body());
        const again = await create(body());
        expect(again).toMatchObject({ id: first.id, status: 'rejected', dian_status: 'rejected', idempotency_replayed: true });
        expect(kit.db.payroll).toHaveLength(1);
        expect(kit.db.payroll[0].dian_message).toBe('Documento rechazado: NIE024 regla');
        expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(1);
      });

      it('datos inválidos en el cuerpo: la misma llave sigue respondiendo el mismo 400 sin crear ni enviar', async () => {
        const bad = body((b) => (b.totals.net = 1));
        const e1 = await failure(create(bad));
        const e2 = await failure(create(bad));
        expect(errorCode(e1)).toBe('API_V1_PAYROLL_INCONSISTENT');
        expect(errorCode(e2)).toBe('API_V1_PAYROLL_INCONSISTENT');
        expect(kit.db.payroll).toHaveLength(0);
        expect(kit.payrollProvider.sendLiquidatedDocument).not.toHaveBeenCalled();
      });

      it('dos reintentos a la vez de un envío fallido: solo uno reenvía', async () => {
        kit.payrollProvider.sendLiquidatedDocument.mockRejectedValueOnce(new Error('caída'));
        await create(body());
        await Promise.all([create(body()), create(body())]);
        expect(kit.db.payroll).toHaveLength(1);
        expect(kit.payrollProvider.sendLiquidatedDocument).toHaveBeenCalledTimes(2);
      });
    });

    it('la idempotencia es por comercio: la misma llave en otra tienda crea su propio documento', async () => {
      await create(body());
      const other = await create(body(), 'nomina-1', kit.principal({ store_id: 2 }));
      expect(other.idempotency_replayed).toBeUndefined();
      expect(kit.db.payroll).toHaveLength(2);
    });
  });

  describe('prueba vs real', () => {
    const testKey = () => kit.principal({ environment: 'test' });

    it('llave de prueba: simulación marcada, sin numerar, sin guardar, sin DIAN', async () => {
      const out = await create(body(), 'nomina-1', testKey());
      expect(out).toMatchObject({
        kind: 'payroll',
        environment: 'test',
        test: true,
        status: 'accepted',
        totals: { earnings: 1623500, deductions: 113880, net: 1509620 },
        emission: { success: true, message: 'Simulación de prueba: no se envió a la DIAN.' },
      });
      expect(out.id).toMatch(/^test_/);
      expect(out.number).toMatch(/^PRUEBA-NE-\d{8}$/);
      expect(out.cune).toMatch(/^TEST[0-9a-f]{92}$/);
      expect(kit.touchedCore()).toEqual([]);
      expect(kit.db.payroll).toHaveLength(0);
      expect(kit.db.idem).toHaveLength(0);
    });

    it('misma llave y mismo cuerpo en prueba: el mismo documento simulado; otro cuerpo, otro', async () => {
      const a = await create(body(), 'k', testKey());
      const b = await create(body(), 'k', testKey());
      expect(b).toEqual(a);
      const c = await create(body((x) => (x.employee.code = 'EMP-002')), 'k', testKey());
      expect(c.number).not.toBe(a.number);
    });

    it('la prueba valida igual que producción (400 si no cuadra, 422 si la estructura falla)', async () => {
      const e400 = await failure(create(body((b) => (b.totals.net = 1)), 'k', testKey()));
      expect(errorCode(e400)).toBe('API_V1_PAYROLL_INCONSISTENT');
      const e422 = await failure(create(body((b) => delete b.employee), 'k', testKey()));
      expect(errorCode(e422)).toBe('API_V1_VALIDATION');
      expect(kit.touchedCore()).toEqual([]);
    });

    it('una llave de prueba no ve documentos reales: GET 404 y lista vacía', async () => {
      const real = await create(body());
      const p = testKey();
      const e = await failure(
        kit.call(ctrl, ApiV1PayrollController, 'get', p, (req) => [req, String(real.id)]),
      );
      expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      const sim = await create(body(), 'k', p);
      const e2 = await failure(
        kit.call(ctrl, ApiV1PayrollController, 'get', p, (req) => [req, sim.id]),
      );
      expect(errorCode(e2)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      const list = await kit.call(ctrl, ApiV1PayrollController, 'list', p, (req) => [req, {}]);
      expect(list).toEqual({ data: [], total: 0 });
    });

    it('llave de producción con id no entero: 400 como en factura', async () => {
      const e = await failure(
        kit.call(ctrl, ApiV1PayrollController, 'get', kit.principal(), (req) => [req, 'test_abc']),
      );
      expect(e.getStatus()).toBe(400);
    });
  });
});
