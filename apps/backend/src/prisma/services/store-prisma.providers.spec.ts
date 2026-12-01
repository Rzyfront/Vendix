import { Test, TestingModule } from '@nestjs/testing';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from './store-prisma.service';

/**
 * QUI-1038: tenant isolation for provider child tables in StorePrismaService.
 * `provider_schedules`, `provider_exceptions`, and `provider_services` carry no
 * `store_id` column of their own; registering them in `all_scoped_models` and
 * `relational_scopes` ensures every read/update/delete is relationally anchored
 * to `provider.store_id` as defense in depth.
 */
describe('StorePrismaService · provider child tables isolation (QUI-1038)', () => {
  let service: StorePrismaService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [StorePrismaService],
    }).compile();
    service = module.get<StorePrismaService>(StorePrismaService);
  });

  afterEach(() => jest.restoreAllMocks());

  async function scopedWhere(
    model: string,
    operation: string,
    args: any,
    context: { organization_id?: number; store_id?: number } = {
      organization_id: 1,
      store_id: 70,
    },
  ) {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue(context as any);
    const query = jest.fn().mockResolvedValue(null);
    await (service as any).applyStoreScoping(model, operation, args, query);
    return query.mock.calls[0][0].where;
  }

  it.each([
    'provider_schedules',
    'provider_exceptions',
    'provider_services',
  ])('registers %s in the query extensions', (model) => {
    const extensions = (service as any).createStoreQueryExtensions();
    expect(extensions[model]).toBeDefined();
    expect(typeof extensions[model].findMany).toBe('function');
    expect(typeof extensions[model].findFirst).toBe('function');
    expect(typeof extensions[model].deleteMany).toBe('function');
  });

  it('scopes provider_schedules reads by provider.store_id', async () => {
    await expect(
      scopedWhere('provider_schedules', 'findMany', { where: { provider_id: 3 } }),
    ).resolves.toEqual({
      provider_id: 3,
      provider: { store_id: 70 },
    });
  });

  it('scopes provider_exceptions reads and deletes by provider.store_id', async () => {
    await expect(
      scopedWhere('provider_exceptions', 'findMany', { where: { provider_id: 3 } }),
    ).resolves.toEqual({
      provider_id: 3,
      provider: { store_id: 70 },
    });

    await expect(
      scopedWhere('provider_exceptions', 'deleteMany', { where: { id: 41 } }),
    ).resolves.toEqual({
      id: 41,
      provider: { store_id: 70 },
    });
  });

  it('scopes provider_services reads by provider.store_id', async () => {
    await expect(
      scopedWhere('provider_services', 'findFirst', {
        where: { provider_id: 3, product_id: 10 },
      }),
    ).resolves.toEqual({
      provider_id: 3,
      product_id: 10,
      provider: { store_id: 70 },
    });
  });
});
