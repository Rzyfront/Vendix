import { BadRequestException } from '@nestjs/common';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { OrgAccountsPayableController } from './org-accounts-payable.controller';
import { OrgAccountsPayableService } from './org-accounts-payable.service';

/** QUI-1422 — «Registrar Pago» de la organización lee el aviso de la tienda que paga. */
describe('OrgAccountsPayableService · aviso de retención', () => {
  let pinned: number | null;
  const seen: Array<[string, number, number | null]> = [];
  const resolveEffectiveFiscalScope = jest.fn();
  const service = new OrgAccountsPayableService(
    {
      resolveEffectiveFiscalScope,
      runWithStoreContext: async (store_id: number, fn: () => Promise<unknown>) => {
        pinned = store_id;
        try {
          return await fn();
        } finally {
          pinned = null;
        }
      },
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {
      getPurchaseNotice: async (id: number) => seen.push(['purchase', id, pinned]),
      getSupportDocumentNotice: async (id: number) => seen.push(['document', id, pinned]),
    } as any,
  );

  beforeEach(() => {
    pinned = null;
    seen.length = 0;
    resolveEffectiveFiscalScope
      .mockReset()
      .mockImplementation(async ({ store_id_filter }) => ({ store_id: store_id_filter }));
  });

  it('consulta en el contexto de la tienda escogida', async () => {
    await service.getPurchaseNotice(3, 20);
    await service.getSupportDocumentNotice(9, 20);
    expect(seen).toEqual([
      ['purchase', 3, 20],
      ['document', 9, 20],
    ]);
  });

  it('sin tienda se rechaza, igual que el pago', async () => {
    await expect(service.getPurchaseNotice(3)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getSupportDocumentNotice(9)).rejects.toBeInstanceOf(BadRequestException);
    expect(seen).toEqual([]);
  });

  it('lo lee quien puede registrar el pago', () => {
    const permissions = (method: keyof OrgAccountsPayableController) =>
      Reflect.getMetadata(PERMISSIONS_KEY, OrgAccountsPayableController.prototype[method]);
    expect(permissions('getPurchaseNotice')).toEqual(permissions('registerPayment'));
    expect(permissions('getSupportDocumentNotice')).toEqual(permissions('registerPayment'));
  });
});
