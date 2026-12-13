import { Test, TestingModule } from '@nestjs/testing';

import { RequestContextService } from '@common/context/request-context.service';

import { StorePrismaService } from './store-prisma.service';

/**
 * QUI-1199 P4 (D9): el historial de versiones de plantillas es de la tienda.
 *
 * Como dueño de una tienda, quiero que el historial de mis plantillas solo lo
 * vea y escriba mi tienda, para que otra tienda de la plataforma nunca lea ni
 * restaure mis versiones.
 */
describe('StorePrismaService · aislamiento de template_versions', () => {
  let service: StorePrismaService;
  const storeA = { organization_id: 1, store_id: 10 };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [StorePrismaService],
    }).compile();
    service = module.get<StorePrismaService>(StorePrismaService);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(storeA as never);
  });

  afterEach(() => jest.restoreAllMocks());

  async function argsReaching(operation: string, args: Record<string, unknown>) {
    const query = jest.fn().mockResolvedValue(null);
    await (service as unknown as {
      applyStoreScoping: (m: string, o: string, a: unknown, q: jest.Mock) => Promise<unknown>;
    }).applyStoreScoping('template_versions', operation, args, query);
    return query.mock.calls[0][0];
  }

  it('está registrado como modelo scopeado y tiene getter', () => {
    expect((service as unknown as { store_scoped_models: string[] }).store_scoped_models).toContain(
      'template_versions',
    );
    const getter = Object.getOwnPropertyDescriptor(StorePrismaService.prototype, 'template_versions');
    expect(getter?.get).toBeInstanceOf(Function);
  });

  it.each(['findFirst', 'findMany', 'count', 'aggregate'])('%s lleva el store_id de la petición', async (op) => {
    const args = await argsReaching(op, { where: { template_ref: 'pos_sale_ticket' } });
    expect(args.where).toEqual({ template_ref: 'pos_sale_ticket', store_id: 10 });
  });

  it('un store_id ajeno en el where se cruza con el de la petición', async () => {
    const args = await argsReaching('findFirst', { where: { id: 5, store_id: 20 } });
    expect(args.where).toEqual({ id: 5, store_id: 20, AND: [{ store_id: 10 }] });
  });

  it('crear una versión la ata a la tienda de la petición', async () => {
    const args = await argsReaching('create', {
      data: { store_id: 20, channel: 'print', template_ref: 'pos_sale_ticket', version: 1 },
    });
    expect(args.data.store_id).toBe(10);
  });
});
