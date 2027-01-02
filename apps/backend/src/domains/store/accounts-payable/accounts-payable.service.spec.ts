import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AccountsPayableService } from './accounts-payable.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(true),
}));

/**
 * FQ1 · TQ1.4 (K-07) — en una organización con fiscal_scope STORE y dos
 * tiendas, la tienda A (70) no lista ni paga cuentas por pagar de la B (71).
 *
 * El servicio corre sobre el scoping REAL de `StorePrismaService`
 * (`applyStoreScoping`); solo la tabla está en memoria.
 */
type ApRow = {
  id: number;
  organization_id: number;
  store_id: number | null;
  status: string;
  balance: number;
  ap_payment_schedules: never[];
};

const ROWS: ApRow[] = [
  { id: 1, organization_id: 1, store_id: 70, status: 'open', balance: 100, ap_payment_schedules: [] },
  { id: 2, organization_id: 1, store_id: 71, status: 'open', balance: 200, ap_payment_schedules: [] },
  { id: 3, organization_id: 1, store_id: null, status: 'open', balance: 300, ap_payment_schedules: [] },
  { id: 4, organization_id: 2, store_id: 80, status: 'open', balance: 400, ap_payment_schedules: [] },
];

/** Evalúa el subconjunto de `where` que producen el servicio y el scoping. */
function matches(row: ApRow, where: Record<string, any> = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return (value as any[]).some((w) => matches(row, w));
    if (key === 'AND') return (value as any[]).every((w) => matches(row, w));
    return (row as any)[key] === value;
  });
}

describe.each(['STORE', 'ORGANIZATION'] as const)(
  'AccountsPayableService — cuentas por pagar por tienda (FQ1 TQ1.4, F1-R6) con fiscal_scope %s',
  (fiscal_scope) => {
    let service: AccountsPayableService;

    beforeEach(async () => {
      const module = await Test.createTestingModule({
        providers: [StorePrismaService],
      }).compile();
      const store_prisma = module.get(StorePrismaService) as any;
      store_prisma.baseClient = {
        organizations: {
          findUnique: jest.fn().mockResolvedValue({ fiscal_scope }),
        },
      };
      const scoped =
        (operation: string, run: (where: any) => unknown) => (args: any) =>
          store_prisma.applyStoreScoping(
            'accounts_payable',
            operation,
            args,
            (a: any) => Promise.resolve(run(a.where)),
          );
      const prisma = {
        accounts_payable: {
          findMany: jest.fn(
            scoped('findMany', (w) => ROWS.filter((r) => matches(r, w))),
          ),
          count: jest.fn(
            scoped('count', (w) => ROWS.filter((r) => matches(r, w)).length),
          ),
          findFirst: jest.fn(
            scoped('findFirst', (w) => ROWS.find((r) => matches(r, w)) ?? null),
          ),
        },
        // El detalle también lee las cuotas; estas cuentas no tienen.
        ap_payment_schedules: { findMany: jest.fn().mockResolvedValue([]) },
        $transaction: jest.fn(() => {
          throw new Error('no debería llegar a registrar el pago');
        }),
      };
      service = new AccountsPayableService(
        prisma as any,
        { emit: jest.fn() } as any,
      );
    });

    const asStoreA = <T>(fn: () => Promise<T>) =>
      RequestContextService.run(
        {
          organization_id: 1,
          store_id: 70,
          user_id: 5,
          is_super_admin: false,
          is_owner: false,
        },
        fn,
      );

    it('la lista de la tienda A trae las suyas y las de la organización, no las de B ni de otra organización', async () => {
      const result = await asStoreA(() => service.findAll({} as any));
      expect(result.data.map((r: ApRow) => r.id)).toEqual([1, 3]);
      expect(result.meta.total).toBe(2);
    });

    it('el detalle de una cuenta de la tienda B → no encontrada', async () => {
      await expect(asStoreA(() => service.findOne(2))).rejects.toThrow(
        new NotFoundException('Cuenta por pagar #2 no encontrada'),
      );
    });

    it('pagar una cuenta de la tienda B → no encontrada, sin registrar el pago', async () => {
      await expect(
        asStoreA(() => service.registerPayment(2, { amount: 10 } as any, 5)),
      ).rejects.toThrow(
        new NotFoundException('Cuenta por pagar #2 no encontrada'),
      );
    });

    it('pagar una cuenta de otra organización → no encontrada', async () => {
      await expect(
        asStoreA(() => service.registerPayment(4, { amount: 10 } as any, 5)),
      ).rejects.toThrow(NotFoundException);
    });

    it('la cuenta propia y la de la organización siguen visibles en el detalle', async () => {
      await expect(asStoreA(() => service.findOne(1))).resolves.toMatchObject({
        id: 1,
      });
      await expect(asStoreA(() => service.findOne(3))).resolves.toMatchObject({
        id: 3,
      });
    });
  },
);

describe('AccountsPayableService — castigo con el saldo vigente (QUI-1382)', () => {
  const setup = (current: { balance: number; status: string; notes: string | null }) => {
    const emit = jest.fn();
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([
        { original_amount: 1_000_000, paid_amount: 0, ...current },
      ]),
      accounts_payable: { update: jest.fn().mockResolvedValue({ id: 1 }) },
    };
    const service = new AccountsPayableService(
      {
        // Lo que se leyó antes de que entrara la nota de ajuste.
        accounts_payable: {
          findFirst: jest.fn().mockResolvedValue({
            id: 1, organization_id: 1, store_id: 70, status: 'open', balance: 1_000_000, notes: null,
          }),
        },
        $transaction: (run: (client: unknown) => unknown) => run(tx),
      } as any,
      { emit } as any,
    );
    return { service, tx, emit };
  };

  it('castiga lo que queda tras la nota y conserva su anotación', async () => {
    const { service, tx, emit } = setup({
      balance: 800_000, status: 'open', notes: 'Nota de ajuste NA1: -200000.00',
    });
    await service.writeOff(1, 5);
    expect(tx.$queryRaw.mock.calls[0][0].join('?')).toContain('FOR NO KEY UPDATE');
    expect(emit).toHaveBeenCalledWith(
      'ap.written_off',
      expect.objectContaining({ amount: 800_000 }),
    );
    expect(tx.accounts_payable.update.mock.calls[0][0].data.notes).toContain('Nota de ajuste NA1');
  });

  it('castigar una cancelada da 409 (u3-12)', async () => {
    const { service, emit } = setup({ balance: 0, status: 'cancelled', notes: null });
    await expect(service.writeOff(1, 5)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('cuenta cancelada') });
    expect(emit).not.toHaveBeenCalled();
  });

  it.each(['paid', 'written_off', 'cancelled'])('si entretanto quedó «%s» no la castiga', async (status) => {
    const { service, tx, emit } = setup({ balance: 0, status, notes: null });
    await expect(service.writeOff(1, 5)).rejects.toThrow();
    expect(tx.accounts_payable.update).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  /** La cuenta de una compra de 1.000.000 con 400.000 ya pagados. */
  const setupPurchase = (status: string) => {
    const emit = jest.fn();
    let saved = status;
    const steps: string[] = [];
    const tx = {
      $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
        if (sql.join('?').includes('FROM purchase_orders')) {
          steps.push('bloquea la compra');
          return [{ payment_due_date: null }];
        }
        steps.push('bloquea la cuenta');
        return [{ original_amount: 1_000_000, paid_amount: 400_000, balance: 600_000, status: saved, notes: null }];
      }),
      accounts_payable: {
        update: jest.fn(async ({ data }: any) => {
          saved = data.status;
          steps.push('castiga');
          return { id: 1, status: saved };
        }),
        aggregate: jest.fn(async () => ({ _sum: { balance: saved === 'written_off' ? 600_000 : null } })),
      },
      purchase_order_payments: { aggregate: jest.fn(async () => ({ _sum: { amount: 400_000 } })) },
      purchase_orders: {
        findUnique: jest.fn(async () => ({ total_amount: 1_000_000 })),
        update: jest.fn(async () => {
          steps.push('recalcula la compra');
        }),
      },
    };
    const service = new AccountsPayableService(
      {
        accounts_payable: {
          findFirst: jest.fn().mockResolvedValue({
            id: 1, organization_id: 1, store_id: 70, status: 'open', balance: 600_000, notes: null,
            source_type: 'purchase_order', source_id: 9,
          }),
        },
        $transaction: (run: (client: unknown) => unknown) => run(tx),
      } as any,
      { emit } as any,
    );
    return { service, tx, emit, steps };
  };

  it('la de una compra: la castiga y después recalcula la compra, que ya no debe nada', async () => {
    const { service, tx, emit, steps } = setupPurchase('partial');
    await expect(service.writeOff(1, 5)).resolves.toMatchObject({ status: 'written_off' });
    expect(steps).toEqual(['bloquea la compra', 'bloquea la cuenta', 'castiga', 'recalcula la compra']);
    expect(tx.purchase_orders.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { payment_status: 'paid' } });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('ap.written_off', expect.objectContaining({ amount: 600_000 }));
  });

  it('la de una compra, cancelada: 409, sin recalcular la compra ni avisar a contabilidad (u3-12)', async () => {
    const { service, tx, emit, steps } = setupPurchase('cancelled');
    await expect(service.writeOff(1, 5)).rejects.toMatchObject({ status: 409 });
    expect(steps).toEqual(['bloquea la compra', 'bloquea la cuenta']);
    expect(tx.accounts_payable.update).not.toHaveBeenCalled();
    expect(tx.purchase_orders.update).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

/**
 * u3-12 — una CxP que el Importador deshizo queda «Cancelada»: ni se paga ni se
 * castiga. Y el documento puede traer su propia fecha.
 */
describe('AccountsPayableService — cuentas canceladas y fecha del documento (u3-12)', () => {
  const cancelled = { id: 1, organization_id: 1, store_id: 70, status: 'cancelled', balance: 0 };

  it('un pago sobre una cancelada se rechaza por su estado, sin abrir transacción ni avisar a contabilidad', async () => {
    const emit = jest.fn();
    const $transaction = jest.fn();
    const service = new AccountsPayableService(
      { accounts_payable: { findFirst: jest.fn().mockResolvedValue(cancelled) }, $transaction } as any,
      { emit } as any,
    );
    await expect(service.registerPayment(1, { amount: 10 } as any, 5)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('cuenta cancelada'),
    });
    expect($transaction).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  const data = { supplier_id: 3, source_type: 'x', original_amount: 100, organization_id: 1, store_id: 70 };

  it('`createFromEvent` sin fecha ni transacción escribe como siempre, con la fecha de hoy', async () => {
    const create = jest.fn().mockResolvedValue({ id: 1 });
    await new AccountsPayableService({ accounts_payable: { create } } as any, { emit: jest.fn() } as any).createFromEvent(data);
    const written = create.mock.calls[0][0].data;
    expect(Math.abs(written.issue_date.getTime() - Date.now())).toBeLessThan(5_000);
    expect(written).toMatchObject({ original_amount: 100, balance: 100, paid_amount: 0, status: 'open' });
  });

  it('con fecha y transacción usa las dos', async () => {
    const own = jest.fn();
    const create = jest.fn().mockResolvedValue({ id: 1 });
    const issue_date = new Date('2026-10-01');
    await new AccountsPayableService({ accounts_payable: { create: own } } as any, { emit: jest.fn() } as any).createFromEvent(
      { ...data, issue_date },
      { accounts_payable: { create } } as any,
    );
    expect(own).not.toHaveBeenCalled();
    expect(create.mock.calls[0][0].data.issue_date).toBe(issue_date);
  });
});
