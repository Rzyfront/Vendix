import { Location } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection, signal, Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { AuthFacade } from '../../../../core/store';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { LoyaltyOfferBannerComponent } from './loyalty-offer-banner.component';
import { LoyaltyOrderInviteComponent } from './loyalty-order-invite.component';
import { isOrderUsed, markOrderUsed, rememberCard, rememberedCard } from './loyalty-phone.util';
import { LoyaltyPublicService } from './loyalty-public.service';
import { LoyaltyRewardPickerComponent } from './loyalty-reward-picker.component';

const TOKEN = 'a'.repeat(43);
const OFFER = {
  stamps_required: 8,
  welcome_stamps: 1,
  earn: { mode: 'purchase', min_purchase: 15000, amount_per_stamp: null, max_stamps_per_sale: 1, cooldown_minutes: 240 },
  reward: { type: 'product', name: 'Hamburguesa', value: null, max_discount: null, claim_days: 30 },
  on_store_qr: true,
};
const failure = (error_code: string, status = 409) =>
  throwError(() => new HttpErrorResponse({ status, error: { error_code, message: '' } }));

async function render<T>(component: Type<T>, api: object, inputs: Record<string, unknown>, opened = '/', session = signal(false)) {
  TestBed.configureTestingModule({
    imports: [component],
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: LoyaltyPublicService, useValue: api },
      { provide: AuthFacade, useValue: { isAuthenticated: session } },
      { provide: CurrencyFormatService, useValue: { format: (value: number) => `$${value}` } },
    ],
  });
  spyOn(TestBed.inject(Location), 'path').and.returnValue(opened);
  const fixture = TestBed.createComponent(component);
  const set = async (values: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(values)) fixture.componentRef.setInput(name, value);
    await fixture.whenStable();
  };
  await set(inputs);
  return { fixture, page: fixture.componentInstance, el: fixture.nativeElement as HTMLElement, set };
}

describe('La tarjeta en la tienda en línea (QUI-1492)', () => {
  let referrer: jasmine.Spy;
  beforeEach(() => {
    localStorage.clear();
    referrer = spyOnProperty(document, 'referrer', 'get').and.returnValue('');
  });
  afterAll(() => localStorage.clear());

  describe('la franja', () => {
    const banner = (el: HTMLElement) => el.querySelector('[data-testid="loyalty-banner"]');

    it('al abrir por el QR de la tienda dice la promoción y lleva a activar la tarjeta', async () => {
      const { el } = await render(LoyaltyOfferBannerComponent, { offer: () => of(OFFER) }, { path: '/' });
      expect(banner(el)?.textContent).toContain('Completa 8 sellos y recibe Hamburguesa gratis. Empiezas con un sello de regalo.');
      expect(el.querySelector('a')?.getAttribute('href')).toBe('/fidelidad?origen=tienda');
    });

    it('se cierra y no vuelve en la siguiente visita', async () => {
      const offer = jasmine.createSpy().and.returnValue(of(OFFER));
      const { fixture, el } = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/' });
      el.querySelector('button')!.click();
      await fixture.whenStable();
      expect(banner(el)).toBeNull();
      TestBed.resetTestingModule();
      const again = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/' });
      expect(banner(again.el)).toBeNull();
      expect(offer).toHaveBeenCalledTimes(1);
    });

    it('no sale al pagar ni en el pedido, y vuelve a la tienda sin preguntar otra vez', async () => {
      const offer = jasmine.createSpy().and.returnValue(of(OFFER));
      const { el, set } = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/' });
      for (const path of ['/cart', '/checkout', '/pedido/abc', '/account/orders/7', '/fidelidad']) {
        await set({ path });
        expect(banner(el)).withContext(path).toBeNull();
      }
      for (const path of ['/catalog', '/products', '/productos']) {
        await set({ path });
        expect(banner(el)).withContext(path).not.toBeNull();
      }
      expect(offer).toHaveBeenCalledTimes(1);
    });

    it('quien llega de otra página o por un producto no la ve; en la mesa, sí', async () => {
      const offer = jasmine.createSpy().and.returnValue(of(OFFER));
      const product = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/' }, '/catalog/cafe');
      expect(banner(product.el)).toBeNull();
      TestBed.resetTestingModule();
      referrer.and.returnValue('https://buscador.example/');
      const { el, set } = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/' });
      expect(banner(el)).toBeNull();
      expect(offer).not.toHaveBeenCalled();
      await set({ atTable: true });
      expect(banner(el)).not.toBeNull();
    });

    it('con la tarjeta activada en el teléfono no pregunta', async () => {
      rememberCard(TOKEN);
      const offer = jasmine.createSpy().and.returnValue(of(OFFER));
      const { el } = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/' });
      expect(banner(el)).toBeNull();
      expect(offer).not.toHaveBeenCalled();
    });

    it('si entra con su cuenta y ya la tiene, la franja se quita', async () => {
      const session = signal(false);
      const offer = () => of({ ...OFFER, on_store_qr: !session() });
      const { fixture, el } = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/' }, '/', session);
      expect(banner(el)).not.toBeNull();
      session.set(true);
      await fixture.whenStable();
      expect(banner(el)).toBeNull();
    });

    it('apagada en la tienda o en Vendix: no aparece nada', async () => {
      for (const offer of [() => of({ ...OFFER, on_store_qr: false }), () => failure('LOYALTY_NOT_AVAILABLE', 404)]) {
        const { el } = await render(LoyaltyOfferBannerComponent, { offer }, { path: '/', atTable: true });
        expect(el.textContent?.trim()).toBe('');
        TestBed.resetTestingModule();
      }
    });
  });

  describe('«Junta esta compra en tu tarjeta»', () => {
    it('en el seguimiento lleva el enlace del pedido; en la cuenta, su número', async () => {
      const orderOffer = jasmine.createSpy().and.returnValue(of(OFFER));
      const guest = await render(LoyaltyOrderInviteComponent, { orderOffer }, { token: 'pedido-1' });
      expect(guest.el.textContent).toContain('Junta esta compra en tu tarjeta');
      expect(guest.el.textContent).toContain('Cada compra desde $15000 te da un sello.');
      expect(guest.el.querySelector('a')?.getAttribute('href')).toBe('/fidelidad?pedido=pedido-1');
      TestBed.resetTestingModule();
      const account = await render(LoyaltyOrderInviteComponent, { orderOffer }, { orderId: 7 });
      expect(account.el.querySelector('a')?.getAttribute('href')).toBe('/fidelidad?orden=7');
      expect(orderOffer.calls.allArgs()).toContain([{ order_token: 'pedido-1' }, null]);
      expect(orderOffer.calls.mostRecent().args).toEqual([{ order_id: 7 }, null]);
    });

    it('si ya se usó ese pedido, no se puede juntar o está apagada: no aparece nada', async () => {
      for (const orderOffer of [() => of(null), () => failure('SYS_001', 500)]) {
        const { el } = await render(LoyaltyOrderInviteComponent, { orderOffer }, { token: 'pedido-1' });
        expect(el.textContent?.trim()).toBe('');
        TestBed.resetTestingModule();
      }
      markOrderUsed('pedido-1');
      const orderOffer = jasmine.createSpy().and.returnValue(of(OFFER));
      await render(LoyaltyOrderInviteComponent, { orderOffer }, { token: 'pedido-1' });
      expect(orderOffer).not.toHaveBeenCalled();
    });
  });

  describe('con una tarjeta que el teléfono ya guarda', () => {
    const HAS_CARD = { ...OFFER, has_card: true };
    const joinButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('[data-testid="join"] button');

    it('junta el pedido a esa y la abre: no activa otra', async () => {
      rememberCard(TOKEN);
      const orderOffer = jasmine.createSpy().and.returnValue(of(HAS_CARD));
      const joinOrder = jasmine.createSpy().and.returnValue(of({ received: true }));
      const { fixture, el } = await render(LoyaltyOrderInviteComponent, { orderOffer, joinOrder }, { token: 'pedido-1' });
      const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      expect(orderOffer).toHaveBeenCalledOnceWith({ order_token: 'pedido-1' }, TOKEN);
      expect(el.querySelector('a')).toBeNull();
      expect(el.textContent).not.toContain('de regalo');
      joinButton(el)!.click();
      await fixture.whenStable();
      expect(joinOrder).toHaveBeenCalledOnceWith({ order_token: 'pedido-1' }, TOKEN);
      expect(navigate).toHaveBeenCalledOnceWith(['/fidelidad', TOKEN]);
      expect(rememberedCard()).toBe(TOKEN);
      expect(isOrderUsed('pedido-1')).toBeTrue();
    });

    it('si falla lo dice y deja reintentar; si ya no abre, ofrece activar', async () => {
      rememberCard(TOKEN);
      let code = 'SYS_001';
      const orderOffer = (_: object, token: string | null) => of({ ...OFFER, has_card: token !== null });
      const { fixture, el } = await render(
        LoyaltyOrderInviteComponent, { orderOffer, joinOrder: () => failure(code) }, { token: 'pedido-1' },
      );
      joinButton(el)!.click();
      await fixture.whenStable();
      expect(el.querySelector('[role="alert"]')).not.toBeNull();
      expect(isOrderUsed('pedido-1')).toBeFalse();
      code = 'LOYALTY_CARD_NOT_FOUND';
      joinButton(el)!.click();
      await fixture.whenStable();
      expect(joinButton(el)).toBeNull();
      expect(el.querySelector('a')?.getAttribute('href')).toBe('/fidelidad?pedido=pedido-1');
      expect(rememberedCard()).toBeNull();
    });

    it('con su cuenta no usa la del teléfono: puede ser de otra persona', async () => {
      rememberCard(TOKEN);
      const orderOffer = jasmine.createSpy().and.returnValue(of(OFFER));
      await render(LoyaltyOrderInviteComponent, { orderOffer }, { orderId: 7 }, '/', signal(true));
      expect(orderOffer).toHaveBeenCalledOnceWith({ order_id: 7 }, null);
    });
  });

  it('la respuesta de un pedido anterior no pisa la del actual', async () => {
    const answers: Record<string, Subject<unknown>> = { a: new Subject(), b: new Subject() };
    const orderOffer = ({ order_token }: { order_token: string }) => answers[order_token];
    const { page, set } = await render(LoyaltyOrderInviteComponent, { orderOffer }, { token: 'a' });
    await set({ token: 'b' });
    answers['b'].next(null);
    answers['a'].next(OFFER);
    expect(page.offer()).toBeNull();
  });

  describe('los premios al pagar', () => {
    const REWARD = { ...OFFER.reward, id: 'premio-1', expires_at: null, reserved: false };
    const found = (value: object = {}) => () => of({ can_use: true, rewards: [REWARD], ...value });
    const prepared = { coupon_code: 'PREMIO1', product_id: 10, variant_id: null };
    const cart = [{ product_id: 10, product_variant_id: null }];
    const useButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('[data-testid="reward"] button')!;

    it('con sesión usa los de la cuenta, aunque el teléfono recuerde otra tarjeta', async () => {
      rememberCard(TOKEN);
      const rewards = jasmine.createSpy().and.callFake(found());
      const prepareReward = jasmine.createSpy().and.returnValue(of(prepared));
      const { fixture, page, el } = await render(
        LoyaltyRewardPickerComponent, { rewards, prepareReward }, { signedIn: true, items: cart },
      );
      expect(rewards).toHaveBeenCalledOnceWith(null);
      useButton(el).click();
      await fixture.whenStable();
      expect(prepareReward).toHaveBeenCalledOnceWith('premio-1', null);
      expect(page.applied()).toEqual({ id: 'premio-1', label: 'Hamburguesa gratis', coupon_code: 'PREMIO1', card_token: null });
      expect(el.textContent).toContain('Un premio y un cupón no se juntan. Quita el premio');
      useButton(el).click();
      await fixture.whenStable();
      expect(page.applied()).toBeNull();
    });

    it('sin sesión usa el enlace confirmado y pide el mismo celular', async () => {
      rememberCard(TOKEN);
      const { fixture, page, el } = await render(
        LoyaltyRewardPickerComponent,
        { rewards: found(), prepareReward: () => of(prepared) },
        { signedIn: false, items: cart },
      );
      useButton(el).click();
      await fixture.whenStable();
      expect(page.applied()?.card_token).toBe(TOKEN);
      expect(el.textContent).toContain('Haz el pedido con el mismo celular de tu tarjeta.');
    });

    it('un enlace sin confirmar no usa premios y dice cómo confirmarlo', async () => {
      rememberCard(TOKEN);
      const { el } = await render(
        LoyaltyRewardPickerComponent, { rewards: found({ can_use: false, rewards: [] }) }, { signedIn: false },
      );
      expect(el.querySelector('[data-testid="confirm-how"]')?.textContent).toContain('entra con tu cuenta, o muéstrala una vez en la caja');
      expect(el.querySelector('button')).toBeNull();
    });

    it('con un cupón escrito no deja usar el premio y dice por qué', async () => {
      const prepareReward = jasmine.createSpy();
      const { page, el } = await render(
        LoyaltyRewardPickerComponent, { rewards: found(), prepareReward }, { signedIn: true, items: cart, couponTyped: true },
      );
      expect(useButton(el).disabled).toBeTrue();
      page.use(REWARD as any);
      expect(prepareReward).not.toHaveBeenCalled();
      expect(el.querySelector('[data-testid="coupon-blocks"]')?.textContent).toContain('Borra el cupón para usar tu premio');
    });

    it('si falta el producto lo dice y no lo agrega; uno apartado no se puede usar', async () => {
      const { fixture, page, el } = await render(
        LoyaltyRewardPickerComponent,
        { rewards: found(), prepareReward: () => of(prepared) },
        { signedIn: true, items: [{ product_id: 99 }] },
      );
      useButton(el).click();
      await fixture.whenStable();
      expect(page.applied()).toBeNull();
      expect(el.textContent).toContain('Agrega Hamburguesa a tu pedido');
      expect(el.querySelector('a')?.getAttribute('href')).toBe('/catalog?search=Hamburguesa');
      TestBed.resetTestingModule();
      const reserved = await render(
        LoyaltyRewardPickerComponent, { rewards: found({ rewards: [{ ...REWARD, reserved: true }] }) }, { signedIn: true },
      );
      expect(useButton(reserved.el).disabled).toBeTrue();
      expect(reserved.el.textContent).toContain('Está apartado en otro pedido tuyo');
    });

    it('un rechazo se explica a quien compra; al salir de la cuenta el premio se quita', async () => {
      const { fixture, page, el, set } = await render(
        LoyaltyRewardPickerComponent,
        { rewards: found(), prepareReward: () => failure('LOYALTY_REWARD_TAKEN') },
        { signedIn: true, items: cart },
      );
      useButton(el).click();
      await fixture.whenStable();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain('ya se usó o está apartado en otro pedido');
      page.applied.set({ id: 'premio-1', label: 'x', coupon_code: 'PREMIO1', card_token: null });
      await set({ signedIn: false });
      expect(page.applied()).toBeNull();
    });

    it('un premio puesto siempre se puede quitar, aunque la lista falle o ya no lo traiga', async () => {
      const other = found({ rewards: [{ ...REWARD, id: 'premio-2' }] });
      for (const rewards of [() => failure('SYS_001', 500), () => of(null), other]) {
        const applied = { id: 'premio-1', label: 'Café gratis', coupon_code: 'PREMIO1', card_token: null };
        const { fixture, page, el } = await render(
          LoyaltyRewardPickerComponent, { rewards }, { signedIn: true, applied },
        );
        const row = el.querySelector('[data-testid="applied-reward"]');
        expect(row?.textContent).toContain('Café gratis');
        row!.querySelector('button')!.click();
        await fixture.whenStable();
        expect(page.applied()).toBeNull();
        expect(el.querySelector('[data-testid="applied-reward"]')).toBeNull();
        TestBed.resetTestingModule();
      }
    });

    it('sin tarjeta ni sesión no pregunta; apagada o con error no aparece nada', async () => {
      const rewards = jasmine.createSpy().and.returnValue(of(null));
      await render(LoyaltyRewardPickerComponent, { rewards }, { signedIn: false });
      expect(rewards).not.toHaveBeenCalled();
      for (const answer of [rewards, () => failure('SYS_001', 500)]) {
        TestBed.resetTestingModule();
        const { el } = await render(LoyaltyRewardPickerComponent, { rewards: answer }, { signedIn: true });
        expect(el.textContent?.trim()).toBe('');
      }
    });
  });
});
