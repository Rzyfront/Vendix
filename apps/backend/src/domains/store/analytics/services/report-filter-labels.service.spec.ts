import { RequestContextService } from '@common/context/request-context.service';
import { ReportFilterLabelsService } from './report-filter-labels.service';

/** QUI-1354 — «Filtros aplicados» shows names, never a failed download. */
describe('ReportFilterLabelsService', () => {
  const TZ = 'America/Bogota';
  const found = (rows: unknown[]) => ({ findMany: jest.fn().mockResolvedValue(rows) });

  const prisma = {
    categories: found([{ id: 4, name: 'Bebidas' }]),
    suppliers: found([{ id: 2, name: 'Proveedor Uno' }]),
    brands: found([{ id: 2, name: 'Marca Dos' }]),
    cash_registers: found([{ id: 3, name: 'Caja principal' }]),
    cash_register_sessions: found([
      { id: 10, cash_register_id: 3, opened_at: new Date('2026-12-10T13:30:00Z') },
    ]),
    users: found([{ id: 7, first_name: 'Ana', last_name: 'Ruiz', username: 'ana' }]),
    products: { findMany: jest.fn().mockRejectedValue(new Error('boom')) },
  };
  const service = new ReportFilterLabelsService(prisma as never);

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 9, is_super_admin: false, is_owner: false });
  });

  afterEach(() => jest.restoreAllMocks());

  it('resolves ids, enum values and free text, in the order asked', async () => {
    const filters = await service.describe(
      { category_id: 4, cash_register_id: '3', cash_session_id: 10, seller_user_id: [7], channel: 'pos', search: 'café' },
      ['cash_register_id', 'cash_session_id', 'seller_user_id', 'category_id', 'channel', 'search'],
      TZ,
    );
    expect(filters).toEqual([
      { label: 'Caja', value: 'Caja principal' },
      { label: 'Sesión de caja', value: 'Caja principal, abierta 10/12/2026 08:30 (#10)' },
      { label: 'Vendedor', value: 'Ana Ruiz' },
      { label: 'Categoría', value: 'Bebidas' },
      { label: 'Canal', value: 'POS' },
      { label: 'Búsqueda', value: 'café' },
    ]);
    expect(prisma.users.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [7] }, organization_id: 9 } }),
    );
  });

  it('shows #id when the id does not resolve or the lookup fails', async () => {
    const filters = await service.describe(
      { category_id: 99, product_id: 5 },
      ['category_id', 'product_id'],
      TZ,
    );
    expect(filters).toEqual([
      { label: 'Categoría', value: '#99' },
      { label: 'Producto', value: '#5' },
    ]);
  });

  it('skips absent filters and reads «ids» according to the dimension', async () => {
    const filters = await service.describe(
      { dimension: 'brand', ids: [2], search: '' },
      ['dimension', 'ids', 'search', 'category_id'],
      TZ,
    );
    expect(filters).toEqual([
      { label: 'Dimensión', value: 'Marca' },
      { label: 'Seleccionados', value: 'Marca Dos' },
    ]);
  });
});
