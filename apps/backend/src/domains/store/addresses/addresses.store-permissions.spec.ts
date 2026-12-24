import { RequestContextService } from '@common/context/request-context.service';
import { AccessValidationService } from '@common/services/access-validation.service';
import { seedPermissionsAndRoles } from '../../../../prisma/seeds/permissions-roles.seed';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { fakeSeedClient } from '../../../testing/fake-seed-client';
import {
  AddressesService,
  STORE_ADDRESS_ADMIN_PERMISSION,
} from './addresses.service';
import { AddressType, CreateAddressDto, UpdateAddressDto } from './dto';

/**
 * Como dueño de la tienda, quiero que cajeros y meseros guarden direcciones de
 * clientes pero no puedan cambiar las de la propia tienda (local, bodega,
 * emisor DIAN), para que nadie altere por error el retiro o la facturación.
 *
 * Los permisos de cada rol salen del seed REAL.
 */
interface Row {
  id: number;
  store_id: number;
  user_id: number | null;
  organization_id: number | null;
  type: string;
  is_primary: boolean;
  /** Relaciones que la consulta de entregas sin ficha filtra. */
  in_order?: boolean;
  in_location?: boolean;
  in_supplier?: boolean;
  address_line1?: string;
}

const row = (id: number, extra: Partial<Row>): Row => ({
  id,
  store_id: 10,
  user_id: null,
  organization_id: null,
  type: 'shipping',
  is_primary: false,
  ...extra,
});

const CUSTOMER_SHIPPING = 1;
const CUSTOMER_BILLING = 2;
const ALIAS_DELIVERY = 3;
const CUSTOMER_AS_STORE = 4;

/** Direcciones de la tienda que nadie sin administración puede tocar. */
const STORE_ROWS: Array<[string, Row]> = [
  ['local físico', row(20, { type: 'store_physical', organization_id: 7, is_primary: true })],
  ['emisor DIAN (billing)', row(21, { type: 'billing' })],
  ['bodega', row(22, { type: 'warehouse' })],
  ['legal', row(23, { type: 'legal' })],
  ['shipping sin orden', row(24, {})],
  ['local puesto como entrega de una orden', row(25, { type: 'store_physical', in_order: true })],
  ['emisor DIAN puesto como entrega de una orden', row(26, { type: 'billing', in_order: true })],
  ['ubicación de inventario con tipo por defecto', row(27, { in_order: true, in_location: true })],
  ['proveedor con tipo por defecto', row(28, { in_order: true, in_supplier: true })],
  ['fila de la organización', row(29, { in_order: true, organization_id: 7 })],
  ['principal de la tienda', row(30, { in_order: true, is_primary: true })],
];

const DENIED = { errorCode: 'ADDR_STORE_MANAGED_001', status: 403 };

describe('Direcciones de la propia tienda: quién puede cambiarlas', () => {
  let seed: ReturnType<typeof fakeSeedClient>;
  let rows: Row[];
  let prisma: any;
  let service: AddressesService;

  const as = (role: string) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 10,
      organization_id: 7,
      is_super_admin: false,
      is_owner: false,
      roles: [role],
      permissions: seed.permissionNamesOf(role),
    });
  const dto = (extra: Partial<CreateAddressDto> = {}): CreateAddressDto => ({
    address_line_1: 'Calle 1',
    city: 'Bogotá',
    state: 'Bogotá',
    country: 'CO',
    ...extra,
  });

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    seed = fakeSeedClient();
    await seedPermissionsAndRoles(seed.client as never);
  });

  beforeEach(() => {
    rows = [
      row(CUSTOMER_SHIPPING, { user_id: 101 }),
      row(CUSTOMER_BILLING, { user_id: 101, type: 'billing' }),
      row(ALIAS_DELIVERY, { in_order: true }),
      row(CUSTOMER_AS_STORE, { user_id: 101, type: 'store_physical' }),
      ...STORE_ROWS.map(([, r]) => ({ ...r })),
    ];
    prisma = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn(async (cb) => cb(prisma)),
      users: {
        findFirst: jest.fn(async ({ where }) =>
          where.id === 101 ? { id: 101 } : null,
        ),
      },
      orders: { count: jest.fn().mockResolvedValue(0) },
      sales_orders: { count: jest.fn().mockResolvedValue(0) },
      bookings: { count: jest.fn().mockResolvedValue(0) },
      addresses: {
        findFirst: jest.fn(async ({ where }) => {
          const found = rows.find((r) => r.id === where.id);
          if (!found) return null;
          const columns = ['user_id', 'organization_id', 'type', 'is_primary'] as const;
          if (columns.some((c) => where[c] !== undefined && found[c] !== where[c])) {
            return null;
          }
          if (where.orders_orders_shipping_address_idToaddresses?.some && !found.in_order) return null;
          if (where.inventory_locations?.none && found.in_location) return null;
          if (where.suppliers?.none && found.in_supplier) return null;
          return found;
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn(async ({ data }) => ({ id: 99, ...data })),
        update: jest.fn(async ({ where, data }) =>
          Object.assign(rows.find((r) => r.id === where.id)!, data),
        ),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    service = new AddressesService(
      prisma as StorePrismaService,
      {} as AccessValidationService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('en el seed, el permiso de administración lo tienen dueño, administrador y gerente, y ningún otro rol de tienda', () => {
    const holders = seed.roles
      .filter((r) => (r.organization_id ?? null) === null)
      .map((r) => r.name as string)
      .filter((name) =>
        seed.permissionNamesOf(name).includes(STORE_ADDRESS_ADMIN_PERMISSION),
      );
    expect(holders.sort()).toEqual(['admin', 'manager', 'owner', 'super_admin']);
  });

  describe.each(['cashier', 'waiter'])('%s', (role) => {
    beforeEach(() => as(role));

    it.each(STORE_ROWS)('no puede editar: %s', async (_name, { id }) => {
      await expect(
        service.update(id, { address_line_1: 'Otra' }, {}),
      ).rejects.toMatchObject(DENIED);
      expect(prisma.addresses.update).not.toHaveBeenCalled();
    });

    it('no puede vaciar el municipio del emisor DIAN', async () => {
      await expect(
        service.update(21, { municipality_code: null } as unknown as UpdateAddressDto, {}),
      ).rejects.toMatchObject(DENIED);
      expect(prisma.addresses.update).not.toHaveBeenCalled();
    });

    it.each([
      AddressType.BILLING,
      AddressType.STORE_PHYSICAL,
      AddressType.HEADQUARTERS,
      AddressType.BRANCH_OFFICE,
      AddressType.WAREHOUSE,
      AddressType.LEGAL,
    ])('no puede crear una dirección de la tienda de tipo %s', async (type) => {
      await expect(service.create(dto({ type }), {})).rejects.toMatchObject(DENIED);
      expect(prisma.addresses.create).not.toHaveBeenCalled();
    });

    it('no puede crear ni convertir la dirección de un cliente en una de la tienda', async () => {
      const type = AddressType.STORE_PHYSICAL;
      await expect(
        service.create(dto({ customer_id: 101, type }), {}),
      ).rejects.toMatchObject(DENIED);
      await expect(
        service.update(CUSTOMER_SHIPPING, { type }, {}),
      ).rejects.toMatchObject(DENIED);
      await expect(
        service.update(ALIAS_DELIVERY, { type: AddressType.BILLING }, {}),
      ).rejects.toMatchObject(DENIED);
      await expect(
        service.update(CUSTOMER_AS_STORE, { address_line_1: 'Otra' }, {}),
      ).rejects.toMatchObject(DENIED);
      expect(prisma.addresses.create).not.toHaveBeenCalled();
      expect(prisma.addresses.update).not.toHaveBeenCalled();
    });

    it.each([AddressType.SHIPPING, AddressType.BILLING, undefined])(
      'sigue guardando la dirección del cliente desde el POS (tipo %s)',
      async (type) => {
        await service.create(dto({ customer_id: 101, type, is_primary: true }), {});
        expect(prisma.addresses.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ user_id: 101, store_id: 10 }),
          }),
        );
      },
    );

    it('sigue editando las direcciones de envío y facturación del cliente', async () => {
      // El POS reenvía `type` y `customer_id` en cada edición.
      await service.update(
        CUSTOMER_SHIPPING,
        { address_line_1: 'Nueva', type: AddressType.SHIPPING, customer_id: 101 },
        {},
      );
      await service.update(
        CUSTOMER_BILLING,
        { address_line_1: 'Nueva', type: AddressType.BILLING, customer_id: 101 },
        {},
      );
      expect(prisma.addresses.update).toHaveBeenCalledTimes(2);
    });

    it('sigue creando y editando la entrega de una venta sin ficha de cliente', async () => {
      await service.create(dto({ type: AddressType.SHIPPING }), {});
      expect(prisma.addresses.create).toHaveBeenCalledTimes(1);
      await service.update(ALIAS_DELIVERY, { address_line_1: 'Nueva' }, {});
      expect(prisma.addresses.update).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(['owner', 'admin', 'manager'])('%s', (role) => {
    beforeEach(() => as(role));

    it.each(STORE_ROWS)('puede editar: %s', async (_name, { id }) => {
      await service.update(id, { address_line_1: 'Otra' }, {});
      expect(prisma.addresses.update).toHaveBeenCalledTimes(1);
    });

    it('puede crear y borrar direcciones de la tienda', async () => {
      await service.create(dto({ type: AddressType.STORE_PHYSICAL }), {});
      expect(prisma.addresses.create).toHaveBeenCalledTimes(1);
      await service.remove(22, {});
      expect(prisma.addresses.delete).toHaveBeenCalledTimes(1);
    });
  });

  it('un rol propio con permiso de borrar direcciones no puede borrar las de la tienda', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 10,
      is_super_admin: false,
      is_owner: false,
      permissions: ['store:addresses:delete'],
    });
    await expect(service.remove(20, {})).rejects.toMatchObject(DENIED);
    expect(prisma.addresses.delete).not.toHaveBeenCalled();
    await service.remove(CUSTOMER_SHIPPING, {});
    expect(prisma.addresses.delete).toHaveBeenCalledTimes(1);
  });
});
