import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { CreatePosPaymentDto } from '../payments/dto/create-pos-payment.dto';
import {
  PAYMENT_COLLECTOR_INCLUDE,
  SELLER_ID_SQL,
  collectedByWhere,
  collectorLabel,
  orderPeopleJoins,
  orderSeller,
  paymentCollector,
  staffCreatorWhere,
} from './order-people.util';
import { currentCollectorUserId } from './payment-collector.util';
import {
  chargeSavedOrderWithSeller,
  readSellerCodePolicy,
  resolvePosSellerUserId,
} from './pos-seller.util';
import {
  assertSellerCodeFree,
  findActiveSellerByCode,
  saveSellerCode,
} from './seller-code.util';

const ana = { id: 2, first_name: 'Ana', last_name: 'Ruiz', state: 'active' };
const juan = { id: 3, first_name: 'Juan', last_name: 'Paz', state: 'active' };
const withRoles = <T extends object>(person: T, ...names: string[]) => ({
  ...person,
  user_roles: names.map((name) => ({ store_id: null, roles: { name } })),
});
/** Reservó en la tienda en línea: quedó como creadora de la orden. */
const carla = withRoles({ id: 9, first_name: 'Carla', last_name: 'Mora' }, 'customer');
const creatorJuan = withRoles(juan, 'cashier');

/** `store_users` en memoria: respeta tienda, código y exclusión de persona. */
function membershipDb(
  rows: Array<{ id: number; store_id: number; seller_code: string | null; user: any }>,
) {
  return {
    store_users: {
      findFirst: jest.fn(async ({ where }: any) =>
        rows.find(
          (row) =>
            row.store_id === where.store_id &&
            row.seller_code === where.seller_code &&
            (where.user_id?.not === undefined || row.user.id !== where.user_id.not),
        ) ?? null,
      ),
      update: jest.fn(async () => ({})),
    },
  } as any;
}

describe('código de vendedor', () => {
  const db = () =>
    membershipDb([
      { id: 1, store_id: 1, seller_code: 'A1', user: ana },
      { id: 2, store_id: 1, seller_code: 'J1', user: { ...juan, state: 'inactive' } },
      { id: 3, store_id: 2, seller_code: 'Z9', user: juan },
    ]);

  it('encuentra al dueño sin importar espacios ni mayúsculas, y solo devuelve su nombre', async () => {
    await expect(findActiveSellerByCode(db(), 1, ' a1 ')).resolves.toEqual({
      id: 2,
      first_name: 'Ana',
      last_name: 'Ruiz',
    });
  });

  it('distingue el código inexistente del de una persona inactiva', async () => {
    await expect(findActiveSellerByCode(db(), 1, 'NO')).rejects.toMatchObject({
      errorCode: 'SELLER_CODE_NOT_FOUND_001',
    });
    await expect(findActiveSellerByCode(db(), 1, 'J1')).rejects.toMatchObject({
      errorCode: 'SELLER_CODE_INACTIVE_001',
    });
  });

  it('el código de otra tienda no existe en esta', async () => {
    await expect(findActiveSellerByCode(db(), 1, 'Z9')).rejects.toMatchObject({
      errorCode: 'SELLER_CODE_NOT_FOUND_001',
    });
  });

  it('un código repetido en la tienda dice a quién pertenece; el mismo en otra tienda vale', async () => {
    await expect(assertSellerCodeFree(db(), 1, 3, 'A1')).rejects.toMatchObject({
      errorCode: 'SELLER_CODE_TAKEN_001',
      message: expect.stringContaining('Ana Ruiz'),
    });
    await expect(assertSellerCodeFree(db(), 2, 3, 'A1')).resolves.toBeUndefined();
    await expect(assertSellerCodeFree(db(), 1, 2, 'A1')).resolves.toBeUndefined();
  });

  it('dos guardados a la vez: el índice decide y sale el mismo aviso', async () => {
    const race = membershipDb([]);
    race.store_users.update.mockRejectedValue({
      code: 'P2002',
      meta: { target: 'store_users_store_id_seller_code_key' },
    });
    await expect(saveSellerCode(race, 1, 3, 'A1')).rejects.toMatchObject({
      errorCode: 'SELLER_CODE_TAKEN_001',
    });
  });

  it('el DTO del cobro normaliza el código y rechaza caracteres raros', () => {
    const of = (seller_code: unknown) =>
      plainToInstance(CreatePosPaymentDto, { seller_code });
    expect(of(' a1 ').seller_code).toBe('A1');
    expect(of('  ').seller_code).toBeNull();
    const codeErrors = (value: unknown) =>
      validateSync(of(value)).filter((e) => e.property === 'seller_code');
    expect(codeErrors('a1')).toHaveLength(0);
    expect(codeErrors('a 1; x')).toHaveLength(1);
  });
});

describe('vendedor de una venta del POS', () => {
  const db = membershipDb([{ id: 1, store_id: 1, seller_code: 'A1', user: ana }]);
  const on = { enabled: true, required: false };
  const must = { enabled: true, required: true };

  it('sin ajuste, o con la principal apagada, la función no existe', () => {
    expect(readSellerCodePolicy(null)).toEqual({ enabled: false, required: false });
    expect(
      readSellerCodePolicy({
        pos: { seller_code_enabled: false, seller_code_required: true },
      }),
    ).toEqual({ enabled: false, required: false });
  });

  it('apagada: ignora el código y no exige nada', async () => {
    const off = { enabled: false, required: false };
    await expect(
      resolvePosSellerUserId(db, { storeId: 1, policy: off, sellerCode: 'A1' }),
    ).resolves.toBeNull();
  });

  it('con código: el vendedor es su dueño; sin código: quien registra', async () => {
    await expect(
      resolvePosSellerUserId(db, { storeId: 1, policy: on, sellerCode: 'A1' }),
    ).resolves.toBe(2);
    await expect(
      resolvePosSellerUserId(db, { storeId: 1, policy: on }),
    ).resolves.toBeNull();
  });

  it('exigido: no cobra sin código ni con uno inválido', async () => {
    await expect(
      resolvePosSellerUserId(db, { storeId: 1, policy: must, sellerCode: ' ' }),
    ).rejects.toMatchObject({ errorCode: 'SELLER_CODE_REQUIRED_001' });
    await expect(
      resolvePosSellerUserId(db, { storeId: 1, policy: must, sellerCode: 'X' }),
    ).rejects.toMatchObject({ errorCode: 'SELLER_CODE_NOT_FOUND_001' });
  });

  it('exigido: un borrador se guarda sin código', async () => {
    await expect(
      resolvePosSellerUserId(db, { storeId: 1, policy: must, isDraft: true }),
    ).resolves.toBeNull();
  });

  it('la orden guardada conserva su vendedor y no lo vuelve a pedir', async () => {
    for (const existingOrder of [
      { store_id: 1, users_orders_seller: juan, users_orders_created_by: carla },
      { store_id: 1, users_orders_seller: null, users_orders_created_by: creatorJuan },
    ]) {
      await expect(
        resolvePosSellerUserId(db, {
          storeId: 1,
          policy: must,
          sellerCode: 'A1',
          existingOrder,
        }),
      ).resolves.toBeNull();
    }
  });

  it('una mesa abierta por el comensal no tiene vendedor: sí lo pide', async () => {
    await expect(
      resolvePosSellerUserId(db, {
        storeId: 1,
        policy: must,
        existingOrder: { store_id: 1, users_orders_seller: null, users_orders_created_by: null },
      }),
    ).rejects.toMatchObject({ errorCode: 'SELLER_CODE_REQUIRED_001' });
  });

  describe('orden guardada que creó un cliente en línea', () => {
    const savedOrder = { store_id: 1, users_orders_seller: null, users_orders_created_by: carla };
    const build = () => {
      const orders = {
        findFirst: jest.fn().mockResolvedValue(savedOrder),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      return { orders, db: { ...db, orders } as any };
    };
    const input = (sellerCode: string) => ({ storeId: 1, orderId: 50, policy: must, sellerCode });
    const onSaveError = jest.fn();

    it('el código digitado sí cuenta: la clienta no es la vendedora', async () => {
      await expect(
        resolvePosSellerUserId(db, { storeId: 1, policy: on, sellerCode: 'A1', existingOrder: savedOrder }),
      ).resolves.toBe(2);
    });

    it('al cobrarla guarda al dueño del código, después del cobro y sin pisar a otro vendedor', async () => {
      const { orders, db: saved } = build();
      const charge = jest.fn(async () => {
        expect(orders.updateMany).not.toHaveBeenCalled();
        return 'pagada';
      });
      await expect(
        chargeSavedOrderWithSeller(saved, input('A1'), charge, onSaveError),
      ).resolves.toBe('pagada');
      expect(orders.updateMany).toHaveBeenCalledWith({
        where: { id: 50, store_id: 1, seller_user_id: null },
        data: { seller_user_id: 2 },
      });
    });

    it('un código malo no cobra; un cobro fallido no guarda vendedor', async () => {
      const { orders, db: saved } = build();
      const charge = jest.fn().mockRejectedValue(new Error('rechazado'));
      await expect(
        chargeSavedOrderWithSeller(saved, input('X'), charge, onSaveError),
      ).rejects.toMatchObject({ errorCode: 'SELLER_CODE_NOT_FOUND_001' });
      expect(charge).not.toHaveBeenCalled();
      await expect(
        chargeSavedOrderWithSeller(saved, input('A1'), charge, onSaveError),
      ).rejects.toThrow('rechazado');
      expect(orders.updateMany).not.toHaveBeenCalled();
    });

    it('si ya entró el dinero y falla guardar al vendedor, el cobro sigue siendo exitoso', async () => {
      const { orders, db: saved } = build();
      orders.updateMany.mockRejectedValue(new Error('db'));
      await expect(
        chargeSavedOrderWithSeller(saved, input('A1'), async () => 'pagada', onSaveError),
      ).resolves.toBe('pagada');
      expect(onSaveError).toHaveBeenCalled();
    });
  });
});

describe('quién cobra', () => {
  const as = (context: object) =>
    RequestContextService.runIsolated(context as any, () => currentCollectorUserId());

  it('es la persona autenticada de la petición', () => {
    expect(as({ user_id: 3, roles: ['cashier'] })).toBe(3);
  });

  it('no hay cobrador fuera de una petición, con llave de API ni con un cliente', () => {
    expect(currentCollectorUserId()).toBeNull();
    expect(as({ user_id: 3, auth_source: 'api_key' })).toBeNull();
    expect(as({ user_id: 3, app_type: 'STORE_ECOMMERCE' })).toBeNull();
    expect(as({ user_id: 3, roles: ['customer'] })).toBeNull();
  });
});

describe('vendedor y cobrador de una orden', () => {
  const paid = (extra: object) =>
    paymentCollector({ state: 'succeeded', ...extra }, 'pos');

  it('vendedor: el registrado; si no hay, quien creó la orden', () => {
    expect(
      orderSeller({ store_id: 1, users_orders_seller: ana, users_orders_created_by: creatorJuan }),
    ).toEqual({ user_id: 2, name: 'Ana Ruiz' });
    expect(orderSeller({ store_id: 1, users_orders_created_by: creatorJuan })?.name).toBe('Juan Paz');
    expect(orderSeller({ store_id: 1 })).toBeNull();
  });

  it('un cliente que creó la orden no es el vendedor; un vendedor explícito vale siempre', () => {
    expect(orderSeller({ store_id: 1, users_orders_created_by: carla })).toBeNull();
    expect(
      orderSeller({ store_id: 1, users_orders_seller: ana, users_orders_created_by: carla })?.name,
    ).toBe('Ana Ruiz');
  });

  it('un empleado que también es cliente, o que ya no tiene roles, conserva sus ventas', () => {
    for (const creator of [
      withRoles(juan, 'customer', 'cashier'),
      withRoles(juan, 'cashier', 'customer'),
      withRoles(juan),
    ]) {
      expect(orderSeller({ store_id: 1, users_orders_created_by: creator })?.user_id).toBe(3);
    }
  });

  it('solo cuentan los roles de la tienda de la orden o de toda la organización', () => {
    // Cajera solo en la tienda 2 y clienta en la 1: en la 1 no es vendedora.
    const mixed = {
      ...juan,
      user_roles: [
        { store_id: 2, roles: { name: 'cashier' } },
        { store_id: null, roles: { name: 'customer' } },
      ],
    };
    expect(orderSeller({ store_id: 1, users_orders_created_by: mixed })).toBeNull();
    expect(orderSeller({ store_id: 2, users_orders_created_by: mixed })?.user_id).toBe(3);
    // Un rol de personal para toda la organización vale en cualquier tienda.
    const orgCashier = {
      ...juan,
      user_roles: [
        { store_id: null, roles: { name: 'cashier' } },
        { store_id: 1, roles: { name: 'customer' } },
      ],
    };
    expect(orderSeller({ store_id: 1, users_orders_created_by: orgCashier })?.user_id).toBe(3);
  });

  it('el filtro y el SQL de los reportes aplican la misma regla del creador', () => {
    const inStore = { OR: [{ store_id: null }, { store_id: 1 }] };
    expect(staffCreatorWhere(1).OR).toEqual([
      { user_roles: { none: { ...inStore, roles: { name: 'customer' } } } },
      { user_roles: { some: { ...inStore, roles: { name: { not: 'customer' } } } } },
    ]);
    const sql = SELLER_ID_SQL.sql.replace(/\s+/g, ' ');
    expect(sql).toContain(
      'AND (creator_roles.store_id IS NULL OR creator_roles.store_id = o.store_id)',
    );
    expect(sql).toMatch(/^COALESCE\(o\.seller_user_id, CASE WHEN/);
    expect(sql).toContain("bool_or(creator_role.name <> 'customer')");
    expect(sql).toContain('IS NOT FALSE THEN o.created_by_user_id END)');
    expect(orderPeopleJoins(1).sql).toContain(SELLER_ID_SQL.sql);
  });

  it('cobrador: el del pago; en pagos anteriores, el del movimiento de caja', () => {
    const cash_register_movements = [{ user: ana }];
    expect(paid({ collected_by: juan, cash_register_movements })?.name).toBe('Juan Paz');
    expect(paid({ cash_register_movements })?.name).toBe('Ana Ruiz');
  });

  describe('un reembolso no convierte en cobrador a quien devolvió el dinero', () => {
    const luisa = { id: 4, first_name: 'Luisa', last_name: 'Gil' };
    type Movement = { type: string; user_id: number; user: typeof luisa };
    const sale: Movement = { type: 'sale', user_id: juan.id, user: juan };
    const refund: Movement = { type: 'refund', user_id: luisa.id, user: luisa };

    /** Lo que la base devuelve con el `include` real. */
    const loaded = (movements: Movement[]) => {
      const { where, take } = PAYMENT_COLLECTOR_INCLUDE.cash_register_movements;
      return movements.filter((m) => m.type === where.type).slice(0, take);
    };
    /** ¿El filtro real «Cobrado por» incluye este pago sin cobrador propio? */
    const matches = (movements: Movement[], userId: number) => {
      const byMovement = (collectedByWhere([userId]).OR ?? [])[1];
      const some = byMovement.cash_register_movements?.some as {
        type: string;
        user_id: { in: number[] };
      };
      return movements.some(
        (m) => m.type === some.type && some.user_id.in.includes(m.user_id),
      );
    };

    it('pago en línea con solo un reembolso: sigue «En línea»', () => {
      const payment = {
        cash_register_movements: loaded([refund]),
        store_payment_method: { system_payment_method: { type: 'wompi' } },
      };
      expect(paid(payment)).toMatchObject({ kind: 'online', name: 'En línea' });
      expect(matches([refund], luisa.id)).toBe(false);
    });

    it('pago antiguo cobrado por Juan y reembolsado por Luisa: es de Juan', () => {
      // El reembolso va primero: el orden no decide, decide el tipo.
      const movements = [refund, sale];
      expect(paid({ cash_register_movements: loaded(movements) })?.name).toBe('Juan Paz');
      expect(matches(movements, juan.id)).toBe(true);
      expect(matches(movements, luisa.id)).toBe(false);
    });

    it('el SQL de los reportes usa el mismo tipo de movimiento', () => {
      expect(orderPeopleJoins(1).sql).toContain("AND m.type = 'sale'");
    });
  });

  it('sin persona: «En línea» o «Sin registro»; pendiente: nadie ha cobrado', () => {
    const method = (type: string) => ({
      store_payment_method: { system_payment_method: { type } },
    });
    expect(paid(method('wompi'))?.name).toBe('En línea');
    expect(paid(method('cash'))?.name).toBe('Sin registro');
    expect(paymentCollector({ state: 'pending' }, 'pos')).toBeNull();
    expect(collectorLabel('online', null, null)).toBe('En línea');
  });
});
