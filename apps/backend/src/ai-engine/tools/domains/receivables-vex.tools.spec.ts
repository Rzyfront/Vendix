import { EventEmitter2 } from '@nestjs/event-emitter';
import { Workbook } from 'exceljs';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ArAgingService } from '../../../domains/store/accounts-receivable/services/ar-aging.service';
import { buildAgingBreakdown } from '../../../domains/store/accounts-receivable/utils/aging-breakdown.util';
import {
  buildPaymentAgreementSchedule,
  PaymentAgreementService,
} from '../../../domains/store/accounts-receivable/services/payment-agreement.service';
import { AccountsReceivableService } from '../../../domains/store/accounts-receivable/accounts-receivable.service';
import { VexFiscalAuditService } from '../../../domains/store/vex/services/vex-fiscal-audit.service';
import { WriteBatchService } from '../../../domains/store/vex/services/write-batch.service';
import { AI_FISCAL_WRITE_APPLIED } from '../../../domains/store/vex/services/vex-fiscal-audit.labels';
import { AIToolRegistry } from '../ai-tool-registry';
import { FISCAL_WRITE_APPLIED_EVENT } from '../fiscal-write-applied.event';
import { createReceivablesVexTools, money } from './receivables-vex.tools';

/**
 * FV4 · TV4 (R1, R14 · RV1.1) — Vex en cartera. Specs con efectos, a través
 * del registro real (propuesta → token → aplicar), del auditor real de FV0 y
 * de los servicios reales de edades y de acuerdos de pago:
 *  - las consultas y la exportación no escriben ni piden confirmación;
 *  - las edades de Vex son las del servicio de la pantalla;
 *  - el castigo muestra el saldo antes y después, exige motivo y queda
 *    auditado;
 *  - el acuerdo muestra las mismas cuotas que guarda el servicio;
 *  - nada de ids internos en lo que ve el usuario (DT-68).
 */
const PERMISSIONS = [
  'store:accounts_receivable:read',
  'store:accounts_receivable:agreement',
  'store:accounts_receivable:write_off',
  'store:customers:read',
  'store:customers:update',
];
const ctx = (permissions = PERMISSIONS) => ({
  user_id: 3,
  store_id: 7,
  organization_id: 2,
  permissions,
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
});
const scope = <T>(work: () => Promise<T>, permissions = PERMISSIONS) =>
  RequestContextService.runIsolated(ctx(permissions), work) as Promise<T>;

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

const ANA = { id: 501, first_name: 'Ana', last_name: 'Ruiz' };
const BRUNO = { id: 502, first_name: 'Bruno', last_name: 'Gil' };
const CARLA = { id: 503, first_name: 'Carla', last_name: 'Mesa' };

/** Filas de `accounts_receivable` tal cual las ve el servicio de edades. */
function arRows() {
  return [
    {
      id: 11,
      customer_id: ANA.id,
      customer: ANA,
      document_number: 'FV-1001',
      status: 'open',
      balance: 100000,
      original_amount: 100000,
      paid_amount: 0,
      issue_date: ago(25),
      due_date: ago(-5),
    },
    {
      id: 12,
      customer_id: ANA.id,
      customer: ANA,
      document_number: 'FV-1002',
      status: 'overdue',
      balance: 250000,
      original_amount: 300000,
      paid_amount: 50000,
      issue_date: ago(75),
      due_date: ago(45.5),
    },
    {
      id: 13,
      customer_id: BRUNO.id,
      customer: BRUNO,
      document_number: 'FV-1003',
      status: 'overdue',
      balance: 300000,
      original_amount: 300000,
      paid_amount: 0,
      issue_date: ago(160),
      due_date: ago(130.5),
    },
    {
      id: 14,
      customer_id: BRUNO.id,
      customer: BRUNO,
      document_number: 'FV-1004',
      status: 'paid',
      balance: 0,
      original_amount: 80000,
      paid_amount: 80000,
      issue_date: ago(90),
      due_date: ago(60),
    },
    {
      id: 15,
      customer_id: CARLA.id,
      customer: CARLA,
      document_number: null,
      status: 'partial',
      balance: 50000.5,
      original_amount: 70000.5,
      paid_amount: 20000,
      issue_date: ago(40),
      due_date: ago(15.5),
    },
  ];
}

/** Prisma falso: solo lecturas de cartera; cuenta cualquier escritura. */
function fakeArPrisma() {
  const rows = arRows();
  const writes = { update: jest.fn(), create: jest.fn() };
  return {
    rows,
    writes,
    accounts_receivable: {
      findMany: jest.fn(async ({ where }: any) =>
        rows.filter(
          (r) =>
            where.status.in.includes(r.status) &&
            (!where.customer_id || r.customer_id === where.customer_id),
        ),
      ),
      ...writes,
    },
  };
}

/** Lo que el listado de la pantalla (`findAll`) devuelve para un cliente. */
function listRow(r: ReturnType<typeof arRows>[number]) {
  return {
    ...r,
    customer: {
      id: r.customer.id,
      name: `${r.customer.first_name} ${r.customer.last_name}`,
      email: `${r.customer.first_name.toLowerCase()}@cliente.co`,
      phone: '3001112233',
    },
    ar_payments:
      r.paid_amount > 0
        ? [
            {
              payment_date: ago(30),
              amount: r.paid_amount,
              payment_method: 'cash',
              reference: 'RC-9',
              ...(r.id === 12 ? { given_back_amount: 20000 } : {}),
            },
          ]
        : [],
    payment_agreements:
      r.id === 12
        ? [
            {
              agreement_number: 'AGR-2026-0003',
              state: 'active',
              num_installments: 3,
              total_amount: 250000,
            },
          ]
        : [],
  };
}

function build() {
  const arPrisma = fakeArPrisma();
  const agingService = new ArAgingService(arPrisma as any);
  const uploads: Array<{ buffer: Buffer; key: string }> = [];
  const deps = {
    accountsReceivableService: {
      findAll: jest.fn(async (q: any) => {
        const data = arPrisma.rows
          .filter((r) => !q.customer_id || r.customer_id === q.customer_id)
          // Como la pantalla: documento, nombre o apellido, cada uno por separado.
          .filter(
            (r) =>
              !q.search ||
              [
                r.document_number,
                r.customer.first_name,
                r.customer.last_name,
              ].some((field) =>
                (field ?? '').toLowerCase().includes(q.search.toLowerCase()),
              ),
          )
          .map(listRow);
        return { data, meta: { total: data.length, page: 1, limit: 100 } };
      }),
      findOne: jest.fn(async (id: number) => {
        const row = arPrisma.rows.find((r) => r.id === id);
        return row ? listRow(row) : null;
      }),
      writeOff: jest.fn(async (id: number) => ({ id, status: 'written_off' })),
    },
    agingService,
    agreementService: {
      create: jest.fn(async (_id: number, dto: any) => {
        const schedule = buildPaymentAgreementSchedule(250000, dto);
        return {
          agreement_number: 'AGR-2026-0004',
          total_amount: schedule.total_with_interest,
          agreement_installments: schedule.installments.map((i) => ({
            ...i,
            state: 'pending',
          })),
        };
      }),
    },
    customersService: {
      findOne: jest.fn(async (_store: number, id: number) => {
        if (id !== ANA.id) throw new Error('Customer not found');
        return {
          id,
          first_name: 'Ana',
          last_name: 'Ruiz',
          email: 'ana@old.co',
          phone: '3001112233',
        };
      }),
      update: jest.fn(async (_store: number, id: number, dto: any) => ({
        id,
        ...dto,
      })),
    },
    s3: {
      uploadFile: jest.fn(async (buffer: Buffer, key: string) => {
        uploads.push({ buffer, key });
        return key;
      }),
      getPresignedUrl: jest
        .fn()
        .mockResolvedValue('https://firmado.example/archivo'),
    },
    storeTimezone: jest.fn().mockResolvedValue('America/Bogota'),
  };

  const created: any[] = [];
  const prisma = {
    audit_logs: {
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return data;
      }),
    },
    organizations: {
      findUnique: jest.fn(async () => ({
        name: 'Tech Solutions',
        fiscal_scope: 'STORE',
      })),
    },
    stores: { findUnique: jest.fn(async () => ({ name: 'Tienda Centro' })) },
  };
  const auditor = new VexFiscalAuditService(
    new AuditService(prisma as any),
    prisma as any,
  );
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => auditor.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  registry.registerMany(createReceivablesVexTools(deps as any));
  return {
    deps,
    registry,
    confirmations,
    audit: created,
    arPrisma,
    agingService,
    uploads,
  };
}

/** Escrituras de cada dependencia: ninguna debe correr en una consulta. */
function writeCalls(
  deps: ReturnType<typeof build>['deps'],
  arPrisma: ReturnType<typeof fakeArPrisma>,
) {
  return [
    deps.accountsReceivableService.writeOff,
    deps.agreementService.create,
    deps.customersService.update,
    arPrisma.writes.update,
    arPrisma.writes.create,
  ].reduce((n, fn) => n + fn.mock.calls.length, 0);
}

async function proposal(
  registry: AIToolRegistry,
  tool: string,
  args: Record<string, unknown>,
) {
  const error: any = await registry.executeTool(tool, args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

async function apply(
  registry: AIToolRegistry,
  tool: string,
  args: Record<string, unknown>,
) {
  return JSON.parse(
    await registry.executeTool(tool, args, { confirmationToken: 'tok' }),
  );
}

async function read(
  registry: AIToolRegistry,
  tool: string,
  args: Record<string, unknown> = {},
) {
  return JSON.parse(await registry.executeTool(tool, args));
}

/** Texto visible: sin las llaves `*_id` que solo encadenan herramientas. */
function visibleText(value: unknown): string {
  return JSON.stringify(value, (key, v) =>
    /(^|_)id$/.test(key) || key === 'note' ? undefined : v,
  );
}

describe('get_receivables_aging · edades = pantalla', () => {
  it('devuelve los totales del reporte de la pantalla, con sus cortes, sin escribir ni pedir confirmación', () =>
    scope(async () => {
      const { deps, registry, confirmations, audit, arPrisma, agingService } =
        build();
      const screen = await agingService.getAgingReport();
      const answer = await read(registry, 'get_receivables_aging');

      // Mismos cortes y montos que el servicio de la pantalla.
      expect(answer.by_age).toEqual([
        { range: 'Al día', amount: screen.buckets.current },
        { range: '1 a 30 días', amount: screen.buckets.days_1_30 },
        { range: '31 a 60 días', amount: screen.buckets.days_31_60 },
        { range: '61 a 90 días', amount: screen.buckets.days_61_90 },
        { range: '91 a 120 días', amount: screen.buckets.days_91_120 },
        { range: 'Más de 120 días', amount: screen.buckets.days_120_plus },
      ]);
      expect(screen.buckets).toEqual({
        current: 100000,
        days_1_30: 50000.5,
        days_31_60: 250000,
        days_61_90: 0,
        days_91_120: 0,
        days_120_plus: 300000,
      });
      expect(answer.total).toBe(700000.5);
      expect(answer.accounts).toBe(4);

      // Por cliente, con las mismas reglas: la suma cuadra con la pantalla.
      expect(
        answer.top_customers.map((c: any) => [c.customer, c.total]),
      ).toEqual([
        ['Ana Ruiz', 350000],
        ['Bruno Gil', 300000],
        ['Carla Mesa', 50000.5],
      ]);
      const sum = answer.top_customers.reduce(
        (n: number, c: any) => n + c.total,
        0,
      );
      expect(sum).toBeCloseTo(screen.total, 2);

      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps, arPrisma)).toBe(0);
      expect(audit).toHaveLength(0);
      expect(visibleText(answer)).not.toMatch(/\b50[123]\b/);
    }));

  it('el detalle por cuenta clasifica igual que el reporte de la pantalla (mismos días y cortes)', async () => {
    const arPrisma = fakeArPrisma();
    const service = new ArAgingService(arPrisma as any);
    const now = new Date();
    const [report, detail] = await Promise.all([
      service.getAgingReport(),
      service.getAgingDetail({ now }),
    ]);
    const fromDetail: Record<string, number> = {};
    for (const row of detail)
      fromDetail[row.bucket] = (fromDetail[row.bucket] ?? 0) + row.balance;
    for (const [bucket, amount] of Object.entries(report.buckets)) {
      expect(fromDetail[bucket] ?? 0).toBeCloseTo(amount, 2);
    }
    expect(
      detail.map((d) => [d.document_number, d.days_overdue, d.bucket]),
    ).toEqual([
      ['FV-1001', -5, 'current'],
      ['FV-1002', 45, 'days_31_60'],
      ['FV-1003', 130, 'days_120_plus'],
      [null, 15, 'days_1_30'],
    ]);
    expect(arPrisma.writes.update).not.toHaveBeenCalled();
  });
});

describe('get_customer_statement · estado de cuenta', () => {
  it('el correo de cobro solo sale si se pide el detalle', () =>
    scope(async () => {
      const { registry } = build();
      const answer = await read(registry, 'get_customer_statement', {
        customer_name: 'ana  ruíz',
        detail: true,
      });

      expect(answer.collection_profile).toEqual({
        email: 'ana@cliente.co',
        phone: '3001112233',
      });
    }));

  it('lista las cuentas del cliente con abonos, acuerdos y su cartera por edades, por nombre y sin escribir', () =>
    scope(async () => {
      const { deps, registry, confirmations, audit, arPrisma } = build();
      const answer = await read(registry, 'get_customer_statement', {
        customer_name: 'ana  ruíz',
      });

      expect(answer.customer).toBe('Ana Ruiz');
      expect(answer.collection_profile).toEqual({
        phone: '3001112233',
      });
      expect(answer.totals).toEqual({
        accounts: 2,
        open_accounts: 2,
        original_amount: 400000,
        paid_amount: 50000,
        open_balance: 350000,
      });
      expect(answer.open_by_age).toEqual(
        expect.arrayContaining([
          { range: 'Al día', amount: 100000 },
          { range: '31 a 60 días', amount: 250000 },
        ]),
      );
      const overdue = answer.accounts.find(
        (a: any) => a.document === 'FV-1002',
      );
      expect(overdue).toMatchObject({
        status: 'Vencida',
        days_overdue: 45,
        age_range: '31 a 60 días',
        balance: 250000,
        payments: [{ amount: 50000, returned_amount: 20000, method: 'cash', reference: 'RC-9' }],
        agreements: [
          { number: 'AGR-2026-0003', state: 'Activo', installments: 3 },
        ],
      });
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps, arPrisma)).toBe(0);
      expect(audit).toHaveLength(0);
      expect(visibleText(answer)).not.toMatch(/\b501\b/);
    }));

  it('una cuenta pagada no suma saldo abierto y se puede ocultar', () =>
    scope(async () => {
      const { registry } = build();
      const all = await read(registry, 'get_customer_statement', {
        customer_id: BRUNO.id,
      });
      expect(all.totals).toMatchObject({
        accounts: 2,
        open_accounts: 1,
        open_balance: 300000,
      });
      expect(
        all.accounts.find((a: any) => a.document === 'FV-1004'),
      ).toMatchObject({ status: 'Pagada', balance: 0 });
      const open = await read(registry, 'get_customer_statement', {
        customer_id: BRUNO.id,
        include_closed: false,
      });
      expect(open.accounts.map((a: any) => a.document)).toEqual(['FV-1003']);
    }));
});

describe('export_receivables_report · exportación sin tarjeta', () => {
  it('sube un Excel con hojas Filtros, Edades y Detalle, con los totales de la pantalla y sin confirmar', () =>
    scope(async () => {
      const {
        deps,
        registry,
        confirmations,
        audit,
        arPrisma,
        agingService,
        uploads,
      } = build();
      const screen = await agingService.getAgingReport();
      const answer = await read(registry, 'export_receivables_report');

      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps, arPrisma)).toBe(0);
      expect(audit).toHaveLength(0);
      expect(answer).toMatchObject({
        report: 'Cartera por edades',
        customer: 'Todos',
        accounts: 4,
      });
      expect(answer.total).toBe(screen.total);
      expect(answer.file_name).toMatch(/^cartera_por_edades_.*\.xlsx$/);
      expect(uploads).toHaveLength(1);

      const book = new Workbook();
      await book.xlsx.load(uploads[0].buffer as any);
      expect(book.worksheets.map((ws) => ws.name)).toEqual([
        'Filtros',
        'Edades',
        'Detalle',
      ]);
      const filters = book.getWorksheet('Filtros')!;
      const filterText = filters.getSheetValues().flat().join(' | ');
      expect(filterText).toMatch(
        /Estados incluidos \| Abierta, Parcial y Vencida/,
      );
      expect(filterText).toMatch(/Cliente \| Todos/);
      const ages = book.getWorksheet('Edades')!;
      const lastAges = ages.getRow(ages.rowCount).values as any[];
      expect(lastAges).toEqual(expect.arrayContaining(['Total', screen.total]));
      const detail = book.getWorksheet('Detalle')!;
      const detailText = detail.getSheetValues().flat().join(' | ');
      expect(detailText).toMatch(/Bruno Gil \| FV-1003/);
      expect(detailText).not.toMatch(/FV-1004/); // pagada: no es cartera abierta
      expect(detailText).not.toMatch(/\b50[123]\b/);
    }));

  it('si el detalle no cuadra con el reporte de la pantalla, no entrega el archivo', () =>
    scope(async () => {
      const { registry, agingService, uploads } = build();
      jest.spyOn(agingService, 'getAgingReport').mockResolvedValueOnce({
        buckets: {
          current: 1,
          days_1_30: 0,
          days_31_60: 0,
          days_61_90: 0,
          days_91_120: 0,
          days_120_plus: 0,
        },
        total: 1,
        record_count: 1,
        top_customers: [],
        ...buildAgingBreakdown([]),
      });
      const answer = await read(registry, 'export_receivables_report');
      expect(answer.error).toMatch(/no cuadra con el reporte de la pantalla/);
      expect(uploads).toHaveLength(0);
    }));
});

describe('update_customer_collection_profile · datos de cobro', () => {
  it('propone con antes y después y sin escribir hasta confirmar', () =>
    scope(async () => {
      const { deps, registry, confirmations, arPrisma } = build();
      const { error, preview } = await proposal(
        registry,
        'update_customer_collection_profile',
        {
          customer_id: ANA.id,
          email: 'Cobros@Ana.co',
        },
      );
      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(preview).toMatchObject({
        status: 'ok',
        target: 'Datos de cobro de Ana Ruiz',
        changes: [
          {
            field: 'email',
            label: 'Correo de cobro',
            from: 'ana@old.co',
            to: 'cobros@ana.co',
          },
        ],
        fiscalResponsibility: 'standard',
      });
      expect(JSON.stringify(preview)).not.toMatch(/\b501\b/);
      expect(confirmations.issue).toHaveBeenCalledTimes(1);
      expect(writeCalls(deps, arPrisma)).toBe(0);
    }));

  it('al confirmar guarda solo lo que cambia con el servicio de clientes y deja auditoría', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const answer = await apply(
        registry,
        'update_customer_collection_profile',
        {
          customer_id: ANA.id,
          email: 'cobros@ana.co',
          phone: '3001112233', // igual al actual: no viaja
        },
      );
      // Solo cambia el correo; nombre y apellido viajan con su valor actual
      // porque el servicio guarda `dto.first_name ?? ''` (un PATCH parcial
      // dejaría al cliente sin nombre).
      expect(deps.customersService.update).toHaveBeenCalledWith(7, ANA.id, {
        first_name: 'Ana',
        last_name: 'Ruiz',
        email: 'cobros@ana.co',
      });
      expect(answer).toMatchObject({ applied: true, customer: 'Ana Ruiz' });
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe(AI_FISCAL_WRITE_APPLIED);
      expect(audit[0].old_values).toEqual({ email: 'ana@old.co' });
      expect(audit[0].new_values).toMatchObject({ email: 'cobros@ana.co' });
      expect(audit[0].metadata).toMatchObject({
        action_label: 'Cambiar datos de cobro del cliente',
        module_label: 'Cartera y cuentas por pagar',
        fiscal_responsibility: 'standard',
        irreversible: false,
      });
    }));

  it('vaciar el correo avisa que el cliente deja de recibir recordatorios por correo', () =>
    scope(async () => {
      const { registry } = build();
      const { preview } = await proposal(
        registry,
        'update_customer_collection_profile',
        { customer_id: ANA.id, email: '' },
      );
      expect(preview.changes).toEqual([
        {
          field: 'email',
          label: 'Correo de cobro',
          from: 'ana@old.co',
          to: '(vacío)',
        },
      ]);
      expect(preview.message).toMatch(/no recibe recordatorios por correo/);
    }));

  it('un correo inválido no emite token ni escribe', () =>
    scope(async () => {
      const { deps, registry, confirmations, arPrisma } = build();
      const { preview, error } = await proposal(
        registry,
        'update_customer_collection_profile',
        {
          customer_id: ANA.id,
          email: 'ana-en-ningun-lado',
        },
      );
      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(preview?.status ?? 'error').toBe('error');
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps, arPrisma)).toBe(0);
    }));
});

describe('create_payment_agreement · cuotas antes de confirmar', () => {
  const ARGS = {
    receivable_id: 12,
    num_installments: 3,
    start_date: '2027-01-15',
    interest_rate: 3,
  };

  it('la vista previa muestra cada cuota con su fecha y monto, iguales a los que guarda el servicio', () =>
    scope(async () => {
      const { deps, registry, arPrisma } = build();
      const { preview } = await proposal(
        registry,
        'create_payment_agreement',
        ARGS,
      );
      const schedule = buildPaymentAgreementSchedule(250000, ARGS);

      expect(preview).toMatchObject({
        target: 'Acuerdo de pago de la cuenta FV-1002 de Ana Ruiz',
        fiscalResponsibility: 'standard',
        status: 'warning', // ya tiene el acuerdo activo AGR-2026-0003
      });
      expect(preview.message).toMatch(/AGR-2026-0003/);
      expect(preview.changes).toEqual(
        expect.arrayContaining([
          {
            field: 'total_acuerdo',
            label: 'Total del acuerdo',
            from: null,
            to: money(257500),
          },
          ...schedule.installments.map((inst) => ({
            field: `cuota_${inst.installment_number}`,
            label: `Cuota ${inst.installment_number} · vence ${inst.due_date.toISOString().slice(0, 10)}`,
            from: null,
            to: money(inst.amount),
          })),
        ]),
      );
      expect(
        schedule.installments.map((i) => i.due_date.toISOString().slice(0, 10)),
      ).toEqual(['2027-01-15', '2027-02-15', '2027-03-15']);
      expect(writeCalls(deps, arPrisma)).toBe(0);
    }));

  it('al confirmar crea el acuerdo con el servicio de la pantalla y queda auditado como irreversible', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const answer = await apply(registry, 'create_payment_agreement', ARGS);
      expect(deps.agreementService.create).toHaveBeenCalledWith(
        12,
        { num_installments: 3, interest_rate: 3, start_date: '2027-01-15' },
        3,
      );
      expect(answer).toMatchObject({
        applied: true,
        agreement: 'AGR-2026-0004',
        total: 257500,
      });
      expect(answer.installments).toHaveLength(3);
      expect(audit).toHaveLength(1);
      expect(audit[0].metadata).toMatchObject({
        action_label: 'Crear acuerdo de pago',
        fiscal_responsibility: 'standard',
        irreversible: true,
      });
    }));

  it('más cuotas de las que caben, un interés fuera de rango o una cuenta pagada no emiten token', () =>
    scope(async () => {
      const { deps, registry, confirmations, arPrisma } = build();
      const many = await proposal(registry, 'create_payment_agreement', {
        ...ARGS,
        num_installments: 61,
      });
      expect(many.preview?.message ?? many.error?.message).toMatch(
        /entre 1 y 60/,
      );
      const rate = await proposal(registry, 'create_payment_agreement', {
        ...ARGS,
        interest_rate: 12,
      });
      expect(rate.preview?.message ?? rate.error?.message).toMatch(/9,9999 %/);
      const paid = await proposal(registry, 'create_payment_agreement', {
        ...ARGS,
        receivable_id: 14,
      });
      expect(paid.preview?.message ?? paid.error?.message).toMatch(
        /está pagada/,
      );
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(writeCalls(deps, arPrisma)).toBe(0);
    }));

  it('el servicio guarda exactamente el calendario de la vista previa', async () => {
    const created: any[] = [];
    const tx = {
      accounts_receivable: { updateMany: jest.fn(async () => ({ count: 1 })) },
      payment_agreements: {
        create: jest.fn(async ({ data }: any) => {
          created.push(data);
          return data;
        }),
      },
    };
    const prisma = {
      accounts_receivable: {
        findFirst: jest.fn(async () => ({
          id: 12,
          store_id: 7,
          status: 'overdue',
          balance: 250000,
        })),
      },
      payment_agreements: { findFirst: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new PaymentAgreementService(prisma as any);
    await service.create(
      12,
      { num_installments: 3, interest_rate: 3, start_date: '2027-01-15' },
      3,
    );
    const schedule = buildPaymentAgreementSchedule(250000, ARGS);
    expect(created[0].total_amount).toBe(schedule.total_with_interest);
    expect(
      created[0].agreement_installments.create.map((i: any) => [
        i.amount,
        i.due_date.toISOString(),
      ]),
    ).toEqual(
      schedule.installments.map((i) => [i.amount, i.due_date.toISOString()]),
    );
  });
});

describe('write_off_receivable · castigar cartera', () => {
  it('muestra el saldo antes y después, exige motivo y no escribe hasta confirmar', () =>
    scope(async () => {
      const { deps, registry, confirmations, arPrisma } = build();
      const noReason = await proposal(registry, 'write_off_receivable', {
        receivable_id: 13,
        reason: '',
      });
      expect(noReason.preview?.message ?? noReason.error?.message).toMatch(
        /exige un motivo/,
      );
      expect(confirmations.issue).not.toHaveBeenCalled();

      const { preview } = await proposal(registry, 'write_off_receivable', {
        receivable_id: 13,
        reason: 'Cliente ilocalizable tras 180 días de cobro',
      });
      expect(preview).toMatchObject({
        status: 'warning',
        target: 'Castigar la cuenta FV-1003 de Bruno Gil',
        fiscalResponsibility: 'standard',
      });
      expect(preview.changes).toEqual([
        { field: 'estado', label: 'Estado', from: 'Vencida', to: 'Castigada' },
        {
          field: 'saldo_por_cobrar',
          label: 'Saldo por cobrar de la cuenta',
          from: money(300000),
          to: money(0),
        },
        {
          field: 'cartera_del_cliente',
          label: 'Cartera abierta de Bruno Gil',
          from: money(300000),
          to: money(0),
        },
        {
          field: 'valor_castigado',
          label: 'Valor castigado',
          from: null,
          to: money(300000),
        },
        {
          field: 'motivo',
          label: 'Motivo',
          from: null,
          to: 'Cliente ilocalizable tras 180 días de cobro',
        },
      ]);
      expect(preview.message).toMatch(/irreversible/);
      expect(JSON.stringify(preview)).not.toMatch(/\b(13|502)\b/);
      expect(writeCalls(deps, arPrisma)).toBe(0);
    }));

  it('al confirmar castiga con el motivo y la auditoría guarda el saldo antes y después', () =>
    scope(async () => {
      const { deps, registry, audit } = build();
      const answer = await apply(registry, 'write_off_receivable', {
        receivable_id: 12,
        reason: 'Acuerdo incumplido y cliente sin respuesta',
      });
      expect(deps.accountsReceivableService.writeOff).toHaveBeenCalledWith(
        12,
        3,
        'Acuerdo incumplido y cliente sin respuesta',
      );
      expect(answer).toMatchObject({
        applied: true,
        balance_before: 250000,
        balance_after: 0,
      });
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe(AI_FISCAL_WRITE_APPLIED);
      expect(audit[0].old_values).toMatchObject({
        estado: 'Vencida',
        saldo_por_cobrar: money(250000),
        cartera_del_cliente: money(350000),
      });
      expect(audit[0].new_values).toMatchObject({
        estado: 'Castigada',
        saldo_por_cobrar: money(0),
        cartera_del_cliente: money(100000),
        motivo: 'Acuerdo incumplido y cliente sin respuesta',
      });
      expect(audit[0].metadata).toMatchObject({
        action_label: 'Castigar cartera',
        fiscal_responsibility: 'standard',
        irreversible: true,
      });
    }));

  it('una cuenta pagada no se castiga', () =>
    scope(async () => {
      const { deps, registry, arPrisma } = build();
      const answer = await apply(registry, 'write_off_receivable', {
        receivable_id: 14,
        reason: 'Ya no se cobra',
      });
      expect(answer.error ?? JSON.stringify(answer)).toMatch(/está pagada/);
      expect(writeCalls(deps, arPrisma)).toBe(0);
    }));

  it('sin el permiso de castigo la herramienta no corre', () =>
    scope(
      async () => {
        const { deps, registry, arPrisma } = build();
        const error: any = await registry
          .executeTool('write_off_receivable', {
            receivable_id: 13,
            reason: 'Sin permiso',
          })
          .catch((e) => e);
        expect(error?.errorCode).toBe('AI_AGENT_004');
        expect(writeCalls(deps, arPrisma)).toBe(0);
      },
      PERMISSIONS.filter((p) => p !== 'store:accounts_receivable:write_off'),
    ));

  it('el servicio de la pantalla guarda el motivo en las notas y en el evento contable', async () => {
    const updates: any[] = [];
    const prisma: any = {
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      $executeRawUnsafe: jest.fn(),
      accounts_receivable: {
        findFirst: jest.fn(async () => ({
          id: 12,
          store_id: 7,
          organization_id: 2,
          customer_id: ANA.id,
          status: 'overdue',
          balance: 250000,
          notes: null,
          document_number: 'FV-1002',
        })),
        update: jest.fn(async (args: any) => {
          updates.push(args.data);
          return args.data;
        }),
      },
    };
    const events = { emit: jest.fn() };
    const service = new AccountsReceivableService(
      prisma as any,
      events as any,
      {} as any,
      {} as any,
    );
    await service.writeOff(12, 3, 'Acuerdo incumplido');
    expect(updates[0].status).toBe('written_off');
    expect(updates[0].notes).toMatch(/Motivo: Acuerdo incumplido$/);
    expect(events.emit).toHaveBeenCalledWith(
      'ar.written_off',
      expect.objectContaining({ amount: 250000, reason: 'Acuerdo incumplido' }),
    );

    // Sin motivo (la pantalla), la nota y el evento quedan como antes.
    await service.writeOff(12, 3);
    expect(updates[1].notes).not.toMatch(/Motivo/);
    expect(events.emit.mock.calls[1][1]).not.toHaveProperty('reason');
  });
});

describe('castigo y acuerdo · nunca en un lote (R3 / A2)', () => {
  /**
   * Lote real (`WriteBatchService.propose`) sobre el registro real de cartera.
   * El clasificador del plan no marca nada: el rechazo sale del propio
   * contrato de la herramienta (`irreversible: true`).
   */
  function batch() {
    const built = build();
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const batchPrisma = {
      ai_agent_write_batches: {
        createMany,
        findFirst: jest.fn(),
        updateMany: jest.fn(),
      },
      ai_conversations: {
        findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })),
      },
    };
    const blocks = { create: jest.fn(), toUiBlock: jest.fn() };
    const service = new WriteBatchService(
      batchPrisma as any,
      built.registry,
      { classifySteps: jest.fn().mockReturnValue({ reconfirm: [] }) } as any,
      blocks as any,
    );
    return { ...built, service, createMany, blocks };
  }

  const PROFILE_STEP = {
    tool: 'update_customer_collection_profile',
    arguments: { customer_id: ANA.id, email: 'cobros@ana.co' },
    label: 'Correo de cobro de Ana Ruiz',
  };

  it.each([
    {
      tool: 'write_off_receivable',
      arguments: { receivable_id: 13, reason: 'Cliente ilocalizable tras 180 días' },
      label: 'Castigar la cuenta FV-1003',
    },
    {
      tool: 'create_payment_agreement',
      arguments: {
        receivable_id: 12,
        num_installments: 3,
        start_date: '2027-01-15',
        interest_rate: 3,
      },
      label: 'Acuerdo de pago de FV-1002',
    },
  ])('un lote con $tool se rechaza: sin lote, sin token y sin escribir', (step) =>
    scope(async () => {
      const h = batch();
      // Solo, o acompañado de un cambio reversible: siempre fuera del lote.
      for (const steps of [[step], [step, PROFILE_STEP]]) {
        const answer: any = await h.service.propose({
          conversationId: 9,
          goal: 'Gestionar la cartera de Ana y Bruno',
          steps,
        });
        expect(answer).toMatchObject({ refused: true, reason: 'irreversible' });
        expect(answer.explanation).toMatch(/no se puede deshacer/);
        expect(answer.explanation).toMatch(/No la incluí en el lote/);
        expect(answer).not.toHaveProperty('batches');
      }
      expect(h.createMany).not.toHaveBeenCalled();
      expect(h.blocks.create).not.toHaveBeenCalled();
      expect(h.confirmations.issue).not.toHaveBeenCalled();
      expect(h.deps.accountsReceivableService.writeOff).not.toHaveBeenCalled();
      expect(h.deps.agreementService.create).not.toHaveBeenCalled();
      expect(writeCalls(h.deps, h.arPrisma)).toBe(0);
    }),
  );

  it('el mismo lote sin el paso irreversible sí se propone (control)', () =>
    scope(async () => {
      const h = batch();
      const answer: any = await h.service.propose({
        conversationId: 9,
        goal: 'Actualizar datos de cobro',
        steps: [PROFILE_STEP],
      });
      expect(answer.batches).toHaveLength(1);
      expect(h.createMany).toHaveBeenCalledTimes(1);
      expect(writeCalls(h.deps, h.arPrisma)).toBe(0);
    }));
});

describe('fecha de corte · día de la tienda, no de UTC', () => {
  // 3 de diciembre, 20:30 en Bogotá = 4 de diciembre, 01:30 en UTC.
  const BOGOTA_NIGHT = new Date('2026-12-04T01:30:00Z');
  beforeEach(() =>
    jest.useFakeTimers({
      now: BOGOTA_NIGHT,
      doNotFake: [
        'nextTick',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'hrtime',
        'performance',
      ],
    }),
  );
  afterEach(() => jest.useRealTimers());

  it('después de las 19:00 en Bogotá, edades, estado de cuenta y Excel dicen que el corte es hoy', () =>
    scope(async () => {
      const { registry, uploads } = build();

      const aging = await read(registry, 'get_receivables_aging');
      expect(aging.as_of).toBe('2026-12-03');

      const statement = await read(registry, 'get_customer_statement', {
        customer_name: 'Ana Ruiz',
      });
      expect(statement.as_of).toBe('2026-12-03');

      await read(registry, 'export_receivables_report');
      const book = new Workbook();
      await book.xlsx.load(uploads[0].buffer as any);
      const filterText = book
        .getWorksheet('Filtros')!
        .getSheetValues()
        .flat()
        .join(' | ');
      expect(filterText).toMatch(/Fecha de corte \| 2026-12-03/);
      expect(filterText).not.toMatch(/2026-12-04/);
    }));

  it('sigue la zona configurada de la tienda (en UTC el corte ya es el día siguiente)', () =>
    scope(async () => {
      const { deps, registry } = build();
      deps.storeTimezone.mockResolvedValue('UTC');
      const aging = await read(registry, 'get_receivables_aging');
      expect(aging.as_of).toBe('2026-12-04');
    }));
});
