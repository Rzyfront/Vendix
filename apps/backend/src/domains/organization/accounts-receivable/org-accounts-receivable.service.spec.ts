import { NotFoundException } from '@nestjs/common';
import { OrgAccountsReceivableService } from './org-accounts-receivable.service';

/**
 * QUI-1113 · gestiones de cobro desde la organización en modo consolidado: la
 * cuenta se busca tienda por tienda, pero solo un «no encontrada» sigue con la
 * siguiente tienda; cualquier otro error se propaga.
 */
function build(listByStore: Record<number, () => Promise<unknown>>) {
  let currentStore = 0;
  const orgScope = {
    resolveEffectiveFiscalScope: jest
      .fn()
      .mockResolvedValue({ fiscal_scope: 'ORGANIZATION', store_id: null }),
    getStoreIdsForOrg: jest.fn().mockResolvedValue([1, 2]),
    runWithStoreContext: jest.fn(async (sid: number, fn: () => Promise<unknown>) => {
      currentStore = sid;
      return fn();
    }),
  };
  const activityService = {
    list: jest.fn(() => listByStore[currentStore]()),
  };
  const service = new OrgAccountsReceivableService(
    orgScope as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    activityService as any,
  );
  return { service, activityService };
}

describe('OrgAccountsReceivableService.listCollectionActivities (QUI-1113)', () => {
  it('consolidado: si la cuenta no está en una tienda, la busca en la siguiente', async () => {
    const { service } = build({
      1: () => Promise.reject(new NotFoundException('Cuenta por cobrar #9 no encontrada')),
      2: () => Promise.resolve({ activities: ['llamada'] }),
    });

    await expect(service.listCollectionActivities(9)).resolves.toEqual({
      activities: ['llamada'],
    });
  });

  it('consolidado: un error que no es «no encontrada» no se disfraza de 404', async () => {
    const dbError = new Error('connection terminated');
    const { service, activityService } = build({
      1: () => Promise.reject(dbError),
      2: () => Promise.resolve({ activities: [] }),
    });

    await expect(service.listCollectionActivities(9)).rejects.toBe(dbError);
    expect(activityService.list).toHaveBeenCalledTimes(1);
  });

  it('consolidado: si ninguna tienda la tiene, responde «no encontrada»', async () => {
    const { service } = build({
      1: () => Promise.reject(new NotFoundException()),
      2: () => Promise.reject(new NotFoundException()),
    });

    await expect(service.listCollectionActivities(9)).rejects.toBeInstanceOf(NotFoundException);
  });
});
