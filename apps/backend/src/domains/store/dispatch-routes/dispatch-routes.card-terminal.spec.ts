import { RequestContextService } from '@common/context/request-context.service';
import { DispatchRoutesService } from './dispatch-routes.service';

/** Release #1900, P1-1 — the planilla detail must not read a pending datáfono as paid. */
describe('DispatchRoutesService.findOne — por cobrar con datáfono', () => {
  const read = async (payment_state: string) => {
    const prisma = {
      dispatch_routes: {
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          stops: [
            {
              id: 1,
              status: 'pending',
              dispatch_note: {
                id: 9,
                grand_total: 120000,
                customer_name: 'Ana',
                order: {
                  state: 'shipped',
                  grand_total: 120000,
                  remaining_balance: 0,
                  payments: [
                    {
                      state: payment_state,
                      amount: 120000,
                      store_payment_method: { system_payment_method: { type: 'voucher' } },
                    },
                  ],
                },
              },
            },
          ],
        }),
      },
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 10, user_id: 5 } as any);
    const service = new (DispatchRoutesService as any)(prisma) as DispatchRoutesService;
    const route: any = await service.findOne(7);
    return route.stops[0];
  };

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['pending', 120000],
    ['succeeded', 0],
  ])('pago %s → card_due_amount %d, sin cambiar el recaudo de la ruta', async (state, due) => {
    expect(await read(state)).toMatchObject({
      is_prepaid: true,
      pending_amount: 0,
      card_due_amount: due,
    });
  });
});
