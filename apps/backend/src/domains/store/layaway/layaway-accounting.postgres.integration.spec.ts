import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../accounting/account-mappings/account-mapping.service';
import { AccountingEntryFailureService } from '../accounting/auto-entries/accounting-entry-failure.service';
import { AccountingEventsListener } from '../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { LayawayService } from './layaway.service';

/**
 * QUI-1498 — Como dueño, quiero que toda la plata de un separado quede en la
 * contabilidad y se sepa por dónde entró.
 *
 * El separado se crea, se abona y se entrega con el servicio real; los asientos
 * los hace el servicio real a partir de los avisos. Datos inventados.
 */
const CASH = '110505';
const BANK = '111005';
const ADVANCE = '280505';

describeDestructiveE2E('Separado: todo lo recibido llega a contabilidad (QUI-1498)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const global = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const tag = `sep-${Date.now()}`;

  const scope = new FiscalScopeService(prisma);
  const mapping = new AccountMappingService(
    prisma,
    { get: async () => undefined, set: async () => undefined, del: async () => undefined } as any,
    { keys: async () => [], del: async () => 0 } as any,
    scope,
  );
  const gate = { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } as any;
  const failures = new AccountingEntryFailureService(prisma, { add: async () => undefined } as any);
  const accounting = new AccountingEventsListener(
    new AutoEntryService(prisma, mapping, scope, gate, failures),
    mapping,
    gate,
    {} as any,
    failures,
  );

  /** Entrega cada aviso a quien lo declara con `@OnEvent`, como en producción. */
  const running: Promise<unknown>[] = [];
  const deliver = (name: string, payload: unknown) => {
    for (const method of Object.getOwnPropertyNames(AccountingEventsListener.prototype)) {
      const handler = (accounting as any)[method];
      if (typeof handler !== 'function') continue;
      const listens: { event: string }[] =
        Reflect.getMetadata('EVENT_LISTENER_METADATA', handler) ?? [];
      if (listens.some(({ event }) => event === name)) {
        running.push(handler.call(accounting, payload));
      }
    }
    return true;
  };
  const sent: [string, unknown][] = [];
  /** Sin caja encendida no escribe nada; con caja, el movimiento real del arqueo. */
  const movements = new MovementsService(prisma, { emit: () => true } as any);
  const service = new LayawayService(
    prisma,
    {
      reserveStock: async () => undefined,
      releaseReservationsByReference: async () => undefined,
    } as any,
    {
      emit: (name: string, payload: unknown) => {
        sent.push([name, payload]);
        return deliver(name, payload);
      },
    } as any,
    movements,
    { assertSessionForSales: async () => undefined } as any,
    {} as any,
  );

  let organization_id: number;
  let user_id: number;
  let store_id: number;
  let product_id: number;
  let location_id: number;
  let cash: number;
  let transfer: number;
  let foreign: number;
  let wallet: number;
  let other: number;

  const asOwner = async <T>(fn: () => Promise<T>, at = store_id): Promise<T> => {
    const result = await RequestContextService.runIsolated(
      { organization_id, store_id: at, user_id, is_super_admin: false, is_owner: true, permissions: [] },
      async () => {
        const settled = await fn().then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        await Promise.all(running.splice(0));
        return settled;
      },
    );
    if ('error' in result) throw result.error;
    return result.value;
  };

  /** Saldo (débito − crédito) de una cuenta. */
  const balance = async (code: string): Promise<number> => {
    const { _sum } = await db.accounting_entry_lines.aggregate({
      where: { entry: { organization_id }, account: { code } },
      _sum: { debit_amount: true, credit_amount: true },
    });
    return Number(_sum.debit_amount ?? 0) - Number(_sum.credit_amount ?? 0);
  };

  const create = (over: Record<string, unknown> = {}, key?: string) =>
    service.create({
      customer_id: user_id,
      down_payment_amount: 50_000,
      down_payment_method_id: cash,
      items: [
        { product_id, product_name: 'Bicicleta', quantity: 1, unit_price: 200_000, location_id },
      ],
      installments: [
        { amount: 100_000, due_date: '2027-01-15' },
        { amount: 50_000, due_date: '2027-02-15' },
      ],
      ...over,
    } as any, key);

  beforeAll(async () => {
    assertDisposableDatabase();
    // Vive solo en una migración: impide dos asientos del mismo documento.
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"
       ON "accounting_entries" ("organization_id", "source_type", "source_id", "accounting_entity_id")
       WHERE "source_type" IS NOT NULL AND "source_id" IS NOT NULL AND "accounting_entity_id" IS NOT NULL`,
    );
  });

  beforeEach(async () => {
    const name = `${tag}-${Math.random().toString(36).slice(2, 8)}`;
    sent.length = 0;
    organization_id = (
      await db.organizations.create({
        data: { name, slug: name, email: `${name}@example.com`, fiscal_scope: 'STORE' },
      })
    ).id;
    user_id = (
      await db.users.create({
        data: { organization_id, username: name, password: 'x', first_name: 'Ana', last_name: 'Prueba' },
      })
    ).id;
    const store = (slug: string) =>
      db.stores.create({ data: { name: slug, slug, organization_id, tax_id: '900111222' } });
    store_id = (await store(name)).id;
    other = (await store(`${name}-b`)).id;
    await new DefaultChartOfAccountsSeederService(global, scope).seed({ organization_id, store_id });
    product_id = (
      await db.products.create({ data: { store_id, name: 'Bicicleta', slug: name, base_price: 200_000 } })
    ).id;
    location_id = (
      await db.inventory_locations.create({
        data: { organization_id, store_id, name: 'Bodega', code: name },
      })
    ).id;
    const method = async (type: 'cash' | 'bank_transfer' | 'wallet', at: number) => {
      const system = await db.system_payment_methods.create({
        data: { name: `${name}-${type}-${at}`, display_name: type, type, provider: 'system' },
      });
      return (
        await db.store_payment_methods.create({
          data: { store_id: at, system_payment_method_id: system.id },
        })
      ).id;
    };
    cash = await method('cash', store_id);
    transfer = await method('bank_transfer', store_id);
    foreign = await method('cash', other);
    wallet = await method('wallet', store_id);
  });

  afterAll(() => Promise.all([prisma.$disconnect(), global.$disconnect()]));

  it('separado de 200.000 con cuota inicial de 50.000: entran 200.000 y los anticipos quedan en cero', async () => {
    const plan = await asOwner(() => create());
    expect(await balance(CASH)).toBe(50_000);
    expect(await balance(ADVANCE)).toBe(-50_000);
    // Crear el separado no manda además el aviso de «abono recibido».
    expect(sent.map(([name]) => name)).toEqual(['layaway.down_payment_received', 'layaway.created']);

    await asOwner(() =>
      service.makePayment(plan.id, { amount: 100_000, store_payment_method_id: transfer }),
    );
    await asOwner(() =>
      service.makePayment(plan.id, { amount: 50_000, store_payment_method_id: cash }),
    );

    expect(await balance(CASH)).toBe(100_000);
    expect(await balance(BANK)).toBe(100_000);
    expect(await balance(ADVANCE)).toBe(0);
    expect(
      await db.accounting_entry_failures.count({ where: { organization_id, resolved_at: null } }),
    ).toBe(0);
  });

  it('el mismo aviso dos veces deja un solo asiento de la cuota inicial', async () => {
    await asOwner(() => create());
    const [name, payload] = sent[0];
    await asOwner(async () => deliver(name, payload));
    expect(await balance(CASH)).toBe(50_000);
    expect(
      await db.accounting_entries.count({ where: { organization_id, source_type: 'layaway.payment' } }),
    ).toBe(1);
  });

  it('doble toque al abonar una cuota: entra un pago y el otro se rechaza', async () => {
    const plan = await asOwner(() => create());
    const installment_id = plan.layaway_installments[0].id;
    const tap = () =>
      service.makePayment(plan.id, { amount: 100_000, installment_id, store_payment_method_id: cash });
    const taps = await asOwner(() => Promise.allSettled([tap(), tap()]));

    expect(taps.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await balance(CASH)).toBe(150_000);
    const saved = await db.layaway_plans.findUniqueOrThrow({ where: { id: plan.id } });
    expect(Number(saved.paid_amount)).toBe(150_000);
    expect(await db.layaway_payments.count({ where: { layaway_plan_id: plan.id } })).toBe(2);
  });

  it('sin medio de pago, o con el de otra tienda, no guarda nada', async () => {
    const missing = { errorCode: 'LAY_PAYMENT_METHOD_REQUIRED_001' };
    await expect(asOwner(() => create({ down_payment_method_id: undefined }))).rejects.toMatchObject(missing);
    await expect(asOwner(() => create({ down_payment_method_id: foreign }))).rejects.toMatchObject(missing);
    expect(await db.layaway_plans.count({ where: { store_id } })).toBe(0);
    expect(sent).toEqual([]);
    expect(await balance(ADVANCE)).toBe(0);
  });

  it('el saldo del cliente no sirve para abonar ni para la cuota inicial', async () => {
    const refused = { errorCode: 'LAY_PAYMENT_METHOD_NOT_ALLOWED_001' };
    await expect(asOwner(() => create({ down_payment_method_id: wallet }))).rejects.toMatchObject(refused);
    const plan = await asOwner(() => create());
    await expect(
      asOwner(() => service.makePayment(plan.id, { amount: 50_000, store_payment_method_id: wallet })),
    ).rejects.toMatchObject(refused);
    expect(await balance(BANK)).toBe(0);
    expect(await balance(ADVANCE)).toBe(-50_000);
  });

  it('cancelar mientras entra un abono devuelve también ese abono', async () => {
    const plan = await asOwner(() => create());
    let paying!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => (paying = resolve));
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const drawer = jest
      .spyOn(movements, 'recordModuleCashMovement')
      .mockImplementationOnce(async () => {
        paying();
        await gate;
        return null;
      });

    await asOwner(async () => {
      const payment = service.makePayment(plan.id, { amount: 100_000, store_payment_method_id: cash });
      await started;
      const cancel = service.cancel(plan.id, { cancellation_reason: 'Desiste', refund_method: 'cash' });
      // Le da tiempo a leer el plan antes de que el abono termine.
      await new Promise((resolve) => setTimeout(resolve, 500));
      finish();
      await Promise.all([payment, cancel]);
    });
    drawer.mockRestore();

    expect(sent.find(([name]) => name === 'layaway.cancelled')?.[1]).toMatchObject({
      total_paid: 150_000,
      refund_amount: 150_000,
    });
    expect(await balance(ADVANCE)).toBe(0);
    expect(await balance(CASH)).toBe(0);
  });

  it('desde otra tienda no se abona, no se completa ni se cambian las cuotas', async () => {
    const plan = await asOwner(() => create());
    const hidden = { errorCode: 'LAY_FIND_001' };
    await expect(
      asOwner(() => service.makePayment(plan.id, { amount: 50_000, store_payment_method_id: cash }), other),
    ).rejects.toMatchObject(hidden);
    await expect(asOwner(() => service.complete(plan.id), other)).rejects.toMatchObject(hidden);
    await expect(
      asOwner(
        () => service.modifyInstallments(plan.id, { installments: [{ amount: 150_000, due_date: '2027-03-15' }] }),
        other,
      ),
    ).rejects.toMatchObject(hidden);
    expect(await db.layaway_payments.count({ where: { layaway_plan_id: plan.id } })).toBe(1);
    expect(await db.layaway_installments.count({ where: { layaway_plan_id: plan.id } })).toBe(2);
  });

  it('reintentar el mismo separado devuelve el que ya se guardó; con otros datos avisa', async () => {
    const [first, second] = await asOwner(() => Promise.all([create({}, 'k-1'), create({}, 'k-1')]));
    const later = await asOwner(() => create({}, 'k-1'));
    expect([second.id, later.id]).toEqual([first.id, first.id]);
    expect(await db.layaway_plans.count({ where: { store_id } })).toBe(1);
    expect(await balance(CASH)).toBe(50_000);

    await expect(
      asOwner(() => create({ notes: 'otro' }, 'k-1')),
    ).rejects.toMatchObject({ errorCode: 'LAY_REQUEST_CHANGED_001' });
    // Otra venta igual, con su propia clave, sí es otro separado.
    expect((await asOwner(() => create({}, 'k-2'))).id).not.toBe(first.id);
  });

  it('reintentar un abono parcial no lo recibe dos veces, y un intento fallido no gasta la clave', async () => {
    const plan = await asOwner(() => create());
    const pay = (store_payment_method_id: number) =>
      service.makePayment(plan.id, { amount: 20_000, store_payment_method_id }, 'k-1');
    await expect(asOwner(() => pay(wallet))).rejects.toBeDefined();
    const [first, second] = await asOwner(() => Promise.all([pay(cash), pay(cash)]));
    const later = await asOwner(() => pay(cash));
    expect([second.id, later.id]).toEqual([first.id, first.id]);
    expect(await balance(CASH)).toBe(70_000);
    const saved = await db.layaway_plans.findUniqueOrThrow({ where: { id: plan.id } });
    expect(Number(saved.paid_amount)).toBe(70_000);
  });

  it('con la caja abierta, el efectivo de la cuota inicial suma al arqueo y la transferencia no', async () => {
    await db.store_settings.create({
      data: { store_id, settings: { pos: { cash_register: { enabled: true } } } },
    });
    const register = await db.cash_registers.create({ data: { store_id, name: 'Caja', code: 'C1' } });
    const session = await db.cash_register_sessions.create({
      data: { cash_register_id: register.id, store_id, opened_by: user_id, opening_amount: 0 },
    });
    await asOwner(() => create());
    await asOwner(() => create({ down_payment_method_id: transfer }));

    const rows = await db.cash_register_movements.findMany({ where: { session_id: session.id } });
    expect(rows.map((row) => [row.type, Number(row.amount), row.source_type])).toEqual([
      ['cash_in', 50_000, 'layaway_payment'],
    ]);
  });

  it('la revisión de solo lectura lista el separado viejo y no el nuevo', async () => {
    const good = await asOwner(() => create());
    const old = await db.layaway_plans.create({
      data: {
        store_id, customer_id: user_id, plan_number: 'LAY-90000', total_amount: 200_000,
        down_payment_amount: 50_000, paid_amount: 50_000, remaining_amount: 150_000, num_installments: 1,
        layaway_payments: { create: [{ amount: 50_000, state: 'succeeded', paid_at: new Date() }] },
      },
    });
    const script = readFileSync(
      join(__dirname, '../../../../scripts/detect-layaways-missing-accounting.sql'),
      'utf8',
    );
    const query = script.split('BEGIN TRANSACTION READ ONLY;')[1].split('ROLLBACK;')[0];
    const rows = (await db.$queryRawUnsafe<any[]>(query)).filter((row) => row.tienda_id === store_id);

    expect(rows.map((row) => row.separado_id)).toEqual([old.id]);
    expect(rows.map((row) => row.separado_id)).not.toContain(good.id);
    expect(Number(rows[0].cuota_inicial_sin_asiento)).toBe(50_000);
    expect(Number(rows[0].abonos_sin_asiento)).toBe(0);
    expect(Number(rows[0].sin_medio_de_pago)).toBe(50_000);
  });
});
