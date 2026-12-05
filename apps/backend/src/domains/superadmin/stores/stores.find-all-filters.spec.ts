import { StoresService } from './stores.service';
import { createPrismaMock } from '../../../testing/prisma-mock';

/**
 * QUI-742 — el filtro «Activo»/«Inactivo» de Superadmin → Tiendas llega al
 * `where` (el DTO ya entrega el booleano correcto con `@QueryBoolean()`).
 */
describe('Superadmin StoresService.findAll — filtro is_active', () => {
  const prisma = createPrismaMock({
    stores: ['findMany', 'count'],
  });
  let service: StoresService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.stores.findMany.mockResolvedValue([]);
    prisma.stores.count.mockResolvedValue(0);
    service = new StoresService(
      prisma as never,
      {} as never,
      {} as never,
      { signUrl: jest.fn() } as never,
    );
  });

  const whereOf = () => prisma.stores.findMany.mock.calls[0][0].where;

  it('«Inactivo» (is_active=false) filtra solo tiendas inactivas', async () => {
    await service.findAll({ page: 1, limit: 10, is_active: false } as never);
    expect(whereOf().is_active).toBe(false);
  });

  it('«Activo» (is_active=true) filtra solo tiendas activas', async () => {
    await service.findAll({ page: 1, limit: 10, is_active: true } as never);
    expect(whereOf().is_active).toBe(true);
  });

  it('«Todos» (omitido) no filtra por estado', async () => {
    await service.findAll({ page: 1, limit: 10 } as never);
    expect(whereOf()).not.toHaveProperty('is_active');
  });
});
