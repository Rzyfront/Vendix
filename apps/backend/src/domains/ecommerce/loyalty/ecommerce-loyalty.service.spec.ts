import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { newCardToken } from '../../store/loyalty/cards/card-codes';
import { EnrollLoyaltyDto, LoyaltyPreferencesDto, OrderOfferDto } from './dto/loyalty-public.dto';
import { EcommerceLoyaltyService } from './ecommerce-loyalty.service';
import { mentionsGoogle, termsText, termsVersion } from './loyalty-terms';

const SITE = { store_id: 1, organization_id: 10, customer_id: null };
const DTO: EnrollLoyaltyDto = {
  first_name: 'Ana', phone: '3000000001', marketing_opt_in: false, terms_version: '1.5', source: 'store_qr',
};
const ON = { platform_enabled: true, allowed: true, enabled: true, blocked: false };

function build(switches: Partial<typeof ON> = {}, mode = 'allow', google = false) {
  const cards = {
    openProgram: jest.fn().mockResolvedValue({ id: 3, current_version: { id: 5 } }),
    normalizePhone: jest.fn((phone: string) => (phone.length === 10 ? `+57${phone}` : null)),
    enroll: jest.fn().mockResolvedValue({ card_token: 'enlace', status: 'unconfirmed' }),
    findByToken: jest.fn(),
    close: jest.fn(),
    updatePreferences: jest.fn(),
    openLink: jest.fn(),
    canJoinOrder: jest.fn(),
    joinOrder: jest.fn(),
    opensProgram: jest.fn(),
    hasCard: jest.fn(),
    linkRewards: jest.fn(),
    customerRewards: jest.fn(),
  };
  const limits = { checkEnroll: jest.fn() };
  const wallet = { available: async () => google, saveUrl: jest.fn().mockResolvedValue('https://pay.example/x') };
  const rewards = { prepare: jest.fn() };
  const service = new EcommerceLoyaltyService(
    {} as never,
    { switches: async () => ({ ...ON, ...switches }) } as never,
    cards as never,
    limits as never,
    {} as never,
    { canUseModule: async () => ({ mode }) } as never,
    { isEnforce: () => true } as never,
    {} as never,
    wallet as never,
    rewards as never,
  );
  service.enroll_floor_ms = 0;
  return { service, cards, limits, wallet, rewards };
}

describe('EcommerceLoyaltyService (QUI-1492)', () => {
  it.each([
    ['Vendix la tiene apagada', { platform_enabled: false }],
    ['la tienda no está en la lista', { allowed: false }],
    ['Vendix bloqueó la tienda', { blocked: true }],
  ])('%s: no se ofrece, no se activa y no se mira ningún enlace', async (_, off) => {
    const { service, cards, limits, wallet, rewards } = build(off);
    const token = newCardToken();
    const closed = { errorCode: 'LOYALTY_NOT_AVAILABLE' };
    await expect(service.offer(SITE)).resolves.toBeNull();
    await expect(service.orderOffer(SITE, { order_token: 'pedido' })).resolves.toBeNull();
    await expect(service.onlineRewards(SITE, token)).resolves.toBeNull();
    await expect(service.onlineRewards({ ...SITE, customer_id: 9 }, undefined)).resolves.toBeNull();
    await expect(service.enroll(SITE, DTO, { ip: '10.0.0.1' })).rejects.toMatchObject(closed);
    await expect(service.card(SITE, token)).rejects.toMatchObject(closed);
    await expect(service.updatePreferences(SITE, token, { promotions: false })).rejects.toMatchObject(closed);
    await expect(service.close(SITE, token)).rejects.toMatchObject(closed);
    await expect(service.joinOrder(SITE, token, { order_token: 'pedido' })).rejects.toMatchObject(closed);
    await expect(service.saveToGoogle(SITE, token)).rejects.toMatchObject(closed);
    await expect(service.prepareReward(SITE, token, 'premio')).rejects.toMatchObject(closed);
    for (const call of [...Object.values(cards), limits.checkEnroll, wallet.saveUrl, rewards.prepare]) expect(call).not.toHaveBeenCalled();
  });

  it('la tienda la apagó: no recibe clientes nuevos, pero quien ya la tiene se da de baja', async () => {
    const { service, cards } = build({ enabled: false });
    await expect(service.offer(SITE)).resolves.toBeNull();
    await expect(service.orderOffer(SITE, { order_token: 'pedido' })).resolves.toBeNull();
    await expect(service.onlineRewards(SITE, 'enlace')).resolves.toBeNull();
    await expect(service.enroll(SITE, DTO, { ip: '10.0.0.1' })).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
    await expect(service.close(SITE, 'enlace')).resolves.toEqual({ closed: true });
    expect(cards.close).toHaveBeenCalledTimes(1);
  });

  it('tienda con el plan vencido: no se ofrece', async () => {
    await expect(build({}, 'block').service.offer(SITE)).resolves.toBeNull();
  });

  it('los premios al pagar: el saldo a favor no sale, y con sesión manda la cuenta', async () => {
    const { service, cards } = build();
    const reward = (type: string) => ({ id: type, type });
    cards.customerRewards.mockResolvedValue([reward('product'), reward('store_credit')]);
    await expect(service.onlineRewards({ ...SITE, customer_id: 9 }, 'enlace ajeno')).resolves.toEqual({
      can_use: true, rewards: [reward('product')],
    });
    expect(cards.linkRewards).not.toHaveBeenCalled();
    cards.customerRewards.mockResolvedValue([reward('store_credit')]);
    await expect(service.onlineRewards({ ...SITE, customer_id: 9 }, undefined)).resolves.toBeNull();
    // Sin confirmar no trae premios, pero la página tiene que decir cómo confirmarla.
    cards.linkRewards.mockResolvedValue({ can_use: false, rewards: [] });
    await expect(service.onlineRewards(SITE, 'enlace')).resolves.toEqual({ can_use: false, rewards: [] });
  });

  it('activar responde solo el enlace, sin decir si el celular ya existía', async () => {
    const { service } = build();
    await expect(service.enroll(SITE, DTO, { ip: '10.0.0.1' })).resolves.toEqual({ card_token: 'enlace' });
  });

  it.each([
    ['celular inválido', { phone: '123' }, 'SYS_VALIDATION_001'],
    ['condiciones viejas', { terms_version: '1.4' }, 'LOYALTY_TERMS_CHANGED'],
  ])('%s: no crea nada', async (_, change, errorCode) => {
    const { service, cards, limits } = build();
    await expect(service.enroll(SITE, { ...DTO, ...change }, { ip: '10.0.0.1' })).rejects.toMatchObject({ errorCode });
    expect(limits.checkEnroll).not.toHaveBeenCalled();
    expect(cards.enroll).not.toHaveBeenCalled();
  });
});

describe('lo que se dice de Google Wallet', () => {
  it('solo donde se puede guardar, y con su propia versión del texto', async () => {
    expect(termsText('Prueba').join(' ')).not.toMatch(/Google|Apple/);
    expect(termsText('Prueba', true).join(' ')).toMatch(/Google recibe .* Nunca tu celular/);
    expect([termsVersion(5), termsVersion(5, true)]).toEqual(['1.5', '1g.5']);
    expect(['1.5', '1g.5', null].map(mentionsGoogle)).toEqual([false, true, false]);
  });

  it('si se encendió con la página abierta, la persona vuelve a leer', async () => {
    const { service, cards } = build({}, 'allow', true);
    const from = { ip: '10.0.0.1' };
    await expect(service.enroll(SITE, DTO, from)).rejects.toMatchObject({ errorCode: 'LOYALTY_TERMS_CHANGED' });
    await service.enroll(SITE, { ...DTO, terms_version: '1g.5' }, from);
    expect(cards.enroll).toHaveBeenCalledTimes(1);
  });
});

describe('lo que llega del formulario', () => {
  const options = { enableImplicitConversion: true };
  const errors = (body: object) =>
    validateSync(plainToInstance(EnrollLoyaltyDto, { ...DTO, ...body }, options)).map((error) => error.property);

  it('la casilla puede ir sin marcar', () => expect(errors({})).toEqual([]));
  it.each(['false', undefined, 1])('una casilla que no es sí o no se rechaza: %p', (marketing_opt_in) => {
    expect(errors({ marketing_opt_in })).toEqual(['marketing_opt_in']);
  });
  it('el pedido llega como número, también en la dirección', () => {
    expect(plainToInstance(OrderOfferDto, { order_id: '7' }, options).order_id).toBe(7);
    for (const order_id of ['x', 0, 1.5, 2 ** 31]) expect(errors({ order_id })).toEqual(['order_id']);
  });
  it('el nombre es obligatorio y el origen es de la lista', () => {
    expect(errors({ first_name: '   ' })).toEqual(['first_name']);
    expect(errors({ source: 'counter' })).toEqual(['source']);
  });
  it('«Mis datos» no convierte "false" en un sí', () => {
    const dto = plainToInstance(LoyaltyPreferencesDto, { promotions: 'false' }, options);
    expect(validateSync(dto).map((error) => error.property)).toEqual(['promotions']);
  });
});
