import { Test } from '@nestjs/testing';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';

/**
 * F1 · T1.4 (F1-R6) — `accounts_receivable` ya es de alcance tienda: una
 * petición de la tienda A (70) solo ve sus filas, con cualquier fiscal_scope.
 * Usa el scoping REAL de `StorePrismaService`; la tabla va en memoria.
 */
describe.each(['STORE', 'ORGANIZATION'] as const)(
  'accounts_receivable filtra por tienda (fiscal_scope %s)',
  (fiscal_scope) => {
    it('la lectura de la tienda A agrega store_id = 70 al where', async () => {
      const module = await Test.createTestingModule({
        providers: [StorePrismaService],
      }).compile();
      const store_prisma = module.get(StorePrismaService) as any;
      store_prisma.baseClient = {
        organizations: {
          findUnique: jest.fn().mockResolvedValue({ fiscal_scope }),
        },
      };
      const { RequestContextService } =
        await import('../../../common/context/request-context.service');

      let seen: any;
      await RequestContextService.run(
        {
          organization_id: 1,
          store_id: 70,
          user_id: 5,
          is_super_admin: false,
          is_owner: false,
        },
        () =>
          store_prisma.applyStoreScoping(
            'accounts_receivable',
            'findMany',
            { where: { status: 'open' } },
            (a: any) => {
              seen = a.where;
              return Promise.resolve([]);
            },
          ),
      );

      expect(JSON.stringify(seen)).toContain('"store_id":70');
      expect(JSON.stringify(seen)).not.toContain('"store_id":null');
    });
  },
);
