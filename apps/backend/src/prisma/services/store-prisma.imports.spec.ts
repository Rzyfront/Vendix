import { Test, TestingModule } from '@nestjs/testing';

import { RequestContextService } from '@common/context/request-context.service';

import { StorePrismaService } from './store-prisma.service';

/**
 * Aislamiento de tenant de las tablas del importador universal (ODD
 * importador-universal T0.1, S12). Las cinco llevan `store_id` propio y están
 * registradas en `store_scoped_models`; sin ese registro un run, un archivo,
 * una fila de staging, el rastro de deshacer o la caché de mapeos de otra
 * tienda serían legibles por id. Se verifica el FILTRO QUE LLEGA A LA
 * CONSULTA, no la presencia del nombre en la lista.
 */
const IMPORT_MODELS = [
  'import_runs',
  'import_sources',
  'import_staging_rows',
  'import_run_items',
  'import_mapping_cache',
] as const;

describe('StorePrismaService · aislamiento de las tablas del importador universal', () => {
  let service: StorePrismaService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [StorePrismaService],
    }).compile();
    service = module.get<StorePrismaService>(StorePrismaService);
  });

  afterEach(() => jest.restoreAllMocks());

  /** Devuelve los args con los que la extensión llamó a la consulta real. */
  async function scopedArgs(model: string, operation: string, args: any) {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 2, store_id: 3 } as any);
    const query = jest.fn().mockResolvedValue(null);
    await (service as any).applyStoreScoping(model, operation, args, query);
    return query.mock.calls[0][0];
  }

  it.each(IMPORT_MODELS)(
    '%s: un `where: { id }` gana el filtro de la tienda del contexto',
    async (model) => {
      await expect(
        scopedArgs(model, 'findFirst', { where: { id: 41 } }),
      ).resolves.toMatchObject({ where: { id: 41, store_id: 3 } });
      await expect(
        scopedArgs(model, 'findMany', { where: {} }),
      ).resolves.toMatchObject({ where: { store_id: 3 } });
    },
  );

  it.each(IMPORT_MODELS)(
    '%s: create toma la tienda del contexto, nunca la del payload',
    async (model) => {
      const args = await scopedArgs(model, 'create', {
        data: { store_id: 99, organization_id: 2 },
      });
      expect(args.data.store_id).toBe(3);
    },
  );

  it.each(IMPORT_MODELS)(
    '%s: sin tienda en contexto no se consulta (rechaza, nunca devuelve todo)',
    async (model) => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 2 } as any);
      const query = jest.fn();
      await expect(
        (service as any).applyStoreScoping(
          model,
          'findFirst',
          { where: { id: 41 } },
          query,
        ),
      ).rejects.toThrow(/store context required/);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each(IMPORT_MODELS)(
    '%s: el servicio expone el delegate con scoping',
    (model) => {
      expect((service as any)[model]).toBeDefined();
    },
  );
});
