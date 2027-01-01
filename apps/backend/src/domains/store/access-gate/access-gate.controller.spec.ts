import { ResponseService } from '../../../common/responses/response.service';
import { StoreAccessGateController } from './access-gate.controller';

/** QUI-1492: con la fidelidad apagada la respuesta es la de siempre. */
describe('Compuerta de la tienda · tarjeta de fidelidad', () => {
  const OPEN = { platform_enabled: true, allowed: true, enabled: false, blocked: false };
  const stateWith = async (switches: jest.Mock, store_id: number | undefined = 7) => {
    const controller = new StoreAccessGateController(
      { getStoreState: async () => ({ mode: 'audit' }) } as never,
      new ResponseService(),
      { storeState: async () => null } as never,
      { switches } as never,
    );
    return (await controller.getState({ user: { store_id } })).data;
  };

  it.each([
    ['apagada en Vendix', { ...OPEN, platform_enabled: false }],
    ['sin permitir en la tienda', { ...OPEN, allowed: false }],
    ['bloqueada en la tienda', { ...OPEN, blocked: true }],
  ])('%s: no la nombra', async (_, switches) => {
    expect(await stateWith(jest.fn().mockResolvedValue(switches))).toEqual({ mode: 'audit', plan: null });
  });

  it('si no se puede saber, no la ofrece y el resto responde igual', async () => {
    expect(await stateWith(jest.fn().mockRejectedValue(new Error('base')))).toEqual({ mode: 'audit', plan: null });
  });

  it('ofrecida a la tienda, lo dice aunque el dueño no la haya encendido', async () => {
    expect(await stateWith(jest.fn().mockResolvedValue(OPEN))).toEqual({ mode: 'audit', plan: null, loyalty: true });
  });
});
