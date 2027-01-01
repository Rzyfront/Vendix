import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { ClaimSaleTicketDto } from '../dto/claim-sale-ticket.dto';
import { SaleTicketClaimService } from './sale-ticket-claim.service';

describe('SaleTicketClaimService', () => {
  const inStore = (store_id: number | undefined) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id } as never);
  const build = () => {
    const keys = new Set<string>();
    const set = jest.fn(async (key: string, ..._rest: unknown[]) => (keys.has(key) ? null : (keys.add(key), 'OK')));
    return { set, service: new SaleTicketClaimService({ set } as never) };
  };

  afterEach(() => jest.restoreAllMocks());

  it('dos equipos piden el ticket del mismo cobro: solo lo recibe el primero', async () => {
    inStore(1);
    const { service, set } = build();
    expect(await service.claim(7, { payments: '8|' })).toEqual({ claimed: true });
    expect(await service.claim(7, { payments: '8|' })).toEqual({ claimed: false });
    expect(set).toHaveBeenCalledWith(expect.any(String), '1', 'EX', 86400, 'NX');
  });

  it('otro cobro, otra orden, otra cuenta u otra tienda tienen su propio ticket', async () => {
    inStore(1);
    const { service } = build();
    await service.claim(7, { payments: '8|' });
    expect(await service.claim(7, { payments: '9|' })).toEqual({ claimed: true });
    expect(await service.claim(6, { payments: '8|' })).toEqual({ claimed: true });
    expect(await service.claim(7, { payments: '8|', account_id: 3 })).toEqual({ claimed: true });
    inStore(2);
    expect(await service.claim(7, { payments: '8|' })).toEqual({ claimed: true });
  });

  it('si Redis falla, el ticket sale', async () => {
    inStore(1);
    const service = new SaleTicketClaimService({ set: jest.fn().mockRejectedValue(new Error('caído')) } as never);
    expect(await service.claim(7, { payments: '8|' })).toEqual({ claimed: true });
  });

  it('sin tienda en el contexto no entrega nada', async () => {
    inStore(undefined);
    const { service, set } = build();
    await expect(service.claim(7, { payments: '8|' })).rejects.toBeDefined();
    expect(set).not.toHaveBeenCalled();
  });

  it('acepta las claves de la pantalla y rechaza otro texto', () => {
    const errors = (payments: string) => validateSync(plainToInstance(ClaimSaleTicketDto, { payments })).length;
    for (const key of ['8,9|', '|100000.00', '11,12']) expect(errors(key)).toBe(0);
    for (const key of ['', 'a:b', '8 9']) expect(errors(key)).toBe(1);
  });
});
