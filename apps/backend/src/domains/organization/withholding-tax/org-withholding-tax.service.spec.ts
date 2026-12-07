import { ForbiddenException } from '@nestjs/common';

import { RequestContextService } from '@common/context/request-context.service';
import { LateWithholdingView } from '../../store/withholding-tax/late-withholding.service';
import { OrgWithholdingTaxService } from './org-withholding-tax.service';

/**
 * QUI-1142 — «Desde la organización se ven todas, con la tienda de cada una.»
 *
 * Desde una tienda, `late_withholdings` solo trae las de esa tienda. La
 * organización recorre cada tienda en su propio contexto hijo: el doble de
 * `LateWithholdingService.list` responde según la tienda fijada en el
 * contexto, así que la prueba falla si el contexto no se fija por tienda.
 */
const ORG = 1;
const STORE_A = 10;
const STORE_B = 20;

const view = (
  id: number,
  store_id: number,
  created_at: string,
): LateWithholdingView => ({
  id,
  store_id,
  purchase_order_id: id * 100,
  purchase_order_number: `OC-${id * 100}`,
  supplier_name: 'Proveedor SAS',
  year: 2027,
  base_amount: 1_000_000,
  reason: 'uvt_missing',
  status: 'pending',
  estimated_amount: 25_000,
  purchase_balance: 0,
  actions_available: ['defer', 'absorb', 'not_applicable'],
  withholding_amount: null,
  resolution_note: null,
  resolved_at: null,
  created_at: new Date(created_at),
});

describe('OrgWithholdingTaxService · retenciones tardías (QUI-1142)', () => {
  const byStore: Record<number, LateWithholdingView[]> = {
    [STORE_A]: [view(1, STORE_A, '2027-01-10T10:00:00Z')],
    [STORE_B]: [
      view(2, STORE_B, '2027-01-12T10:00:00Z'),
      view(3, STORE_B, '2027-01-05T10:00:00Z'),
    ],
  };
  const stores = [
    { id: STORE_A, name: 'Tienda Centro' },
    { id: STORE_B, name: 'Tienda Norte' },
  ];

  let lateWithholding: { list: jest.Mock };
  let orgScope: { assertStoreInOrg: jest.Mock };
  let orgPrisma: { stores: { findMany: jest.Mock } };
  let service: OrgWithholdingTaxService;

  const asOrganization = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { organization_id: ORG, user_id: 5, is_super_admin: false } as any,
      fn,
    );

  beforeEach(() => {
    lateWithholding = {
      list: jest.fn(async () => {
        const store_id = RequestContextService.getStoreId();
        return store_id != null ? (byStore[store_id] ?? []) : [];
      }),
    };
    orgScope = { assertStoreInOrg: jest.fn().mockResolvedValue(undefined) };
    orgPrisma = {
      stores: {
        findMany: jest.fn(async ({ where }: any) =>
          stores.filter((s) => where?.id == null || s.id === where.id),
        ),
      },
    };
    service = new OrgWithholdingTaxService(
      {} as any,
      orgScope as any,
      {} as any,
      lateWithholding as any,
      orgPrisma as any,
    );
  });

  it('desde la organización se ven todas, con la tienda de cada una', async () => {
    const rows = await asOrganization(() =>
      service.listLateWithholdings({ include_resolved: true }),
    );

    expect(rows.map((r) => [r.id, r.store_id, r.store_name])).toEqual([
      [2, STORE_B, 'Tienda Norte'],
      [1, STORE_A, 'Tienda Centro'],
      [3, STORE_B, 'Tienda Norte'],
    ]);
    // Una consulta por tienda, cada una con el mismo filtro del usuario.
    expect(lateWithholding.list).toHaveBeenCalledTimes(2);
    expect(lateWithholding.list).toHaveBeenCalledWith({
      include_resolved: true,
    });
    expect(orgScope.assertStoreInOrg).not.toHaveBeenCalled();
  });

  it('con ?store_id= solo trae las de esa tienda', async () => {
    const rows = await asOrganization(() =>
      service.listLateWithholdings({}, STORE_B),
    );

    expect(orgScope.assertStoreInOrg).toHaveBeenCalledWith(STORE_B);
    expect(rows.map((r) => r.id)).toEqual([2, 3]);
    expect(rows.every((r) => r.store_name === 'Tienda Norte')).toBe(true);
    expect(lateWithholding.list).toHaveBeenCalledTimes(1);
  });

  it('una tienda que no es de la organización se rechaza sin leer nada', async () => {
    orgScope.assertStoreInOrg.mockRejectedValue(
      new ForbiddenException(
        'Store does not belong to the current organization',
      ),
    );

    await expect(
      asOrganization(() => service.listLateWithholdings({}, 99)),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(orgPrisma.stores.findMany).not.toHaveBeenCalled();
    expect(lateWithholding.list).not.toHaveBeenCalled();
  });

  it('consulta las tiendas de a una para no saturar el pool de conexiones', async () => {
    let in_flight = 0;
    let max_in_flight = 0;
    lateWithholding.list.mockImplementation(async () => {
      in_flight += 1;
      max_in_flight = Math.max(max_in_flight, in_flight);
      await new Promise((resolve) => setImmediate(resolve));
      in_flight -= 1;
      const store_id = RequestContextService.getStoreId();
      return store_id != null ? (byStore[store_id] ?? []) : [];
    });

    const rows = await asOrganization(() => service.listLateWithholdings({}));

    expect(max_in_flight).toBe(1);
    expect(rows.map((r) => r.id)).toEqual([2, 1, 3]);
  });

  it('si falla una tienda, falla la consulta entera en vez de ocultar sus pendientes', async () => {
    lateWithholding.list.mockImplementation(async () => {
      if (RequestContextService.getStoreId() === STORE_A) {
        throw new Error('fallo de cálculo en la tienda A');
      }
      return byStore[STORE_B];
    });

    await expect(
      asOrganization(() => service.listLateWithholdings({})),
    ).rejects.toThrow('fallo de cálculo en la tienda A');
  });

  it('la petición de la organización no queda fijada a ninguna tienda', async () => {
    const storeAfter = await asOrganization(async () => {
      await service.listLateWithholdings({});
      return RequestContextService.getStoreId();
    });

    expect(storeAfter).toBeUndefined();
  });
});
