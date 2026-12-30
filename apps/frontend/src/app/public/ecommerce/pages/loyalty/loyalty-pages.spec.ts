import { HttpErrorResponse } from '@angular/common/http';
import { Component, provideZonelessChangeDetection, signal, Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Meta } from '@angular/platform-browser';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../core/store';
import { ColorUtils } from '../../../../core/utils/color.utils';
import { TableContextService } from '../../../../private/modules/ecommerce/services/table-context.service';
import { NotFoundRedirectComponent } from '../../../../shared/components/not-found-redirect/not-found-redirect.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { LegalService } from '../../services/legal.service';
import { LoyaltyCardFaceComponent } from './loyalty-card-face.component';
import { LoyaltyCardComponent } from './loyalty-card.component';
import { LoyaltyEnrollComponent } from './loyalty-enroll.component';
import { closeOffer, isOfferClosed, isOrderUsed, markOrderUsed, rememberCard, rememberedCard } from './loyalty-phone.util';
import { isAppleMobile } from './private-page.util';
import { LoyaltyCardView, LoyaltyOffer, LoyaltyPublicService } from './loyalty-public.service';

const TOKEN = 'a'.repeat(43);
const PROGRAM = {
  store_name: 'Tienda Prueba',
  title: 'Club de prueba',
  logo_url: null,
  colors: { background: '#1E1B4B', text: '#FFFFFF', accent: '#F59E0B' },
  stamps_required: 8,
  welcome_stamps: 1,
  earn: { mode: 'purchase' as const, min_purchase: 15000, amount_per_stamp: null, max_stamps_per_sale: 1, cooldown_minutes: 240 },
  reward: { type: 'product' as const, name: 'Hamburguesa', value: null, max_discount: null, claim_days: 30 },
  inactivity_months: null,
  program_terms: null,
  many_stores: false,
  starts_on: '2027-07-01',
  ends_on: null,
  ended: false,
};
const OFFER: LoyaltyOffer = { ...PROGRAM, terms: { version: '1.5', text: ['Autorizas a Tienda Prueba.'] }, on_store_qr: true };
const CARD: LoyaltyCardView = {
  ...PROGRAM,
  signup_store_name: 'Sede Centro',
  holder_name: 'Ana',
  scan_code: 'VXF0123456789ABCDEF',
  verified: false,
  paused: false,
  stamps: 5,
  can_redeem: false,
  rewards: [],
  benefits: [],
  movements: [],
  wallets: { google: false },
  preferences: { promotions: false, notices: true },
  terms: { version: '1.5', text: ['Autorizas a Tienda Prueba.'], accepted_at: '2027-07-05T17:00:00Z' },
};
const failure = (error_code: string, status = 409) =>
  throwError(() => new HttpErrorResponse({ status, error: { error_code, message: '' } }));

/** La 404 real mira la sesión y redirige; aquí basta saber que se muestra. */
@Component({ selector: 'app-not-found-redirect', template: '404' })
class NotFoundStub {}
const SWAP_404 = { remove: { imports: [NotFoundRedirectComponent] }, add: { imports: [NotFoundStub] } };

async function render<T>(page: Type<T>, api: object, options: { table?: string; pedido?: string; query?: Record<string, string>; signedIn?: boolean; legal?: () => Observable<unknown> } = {}) {
  await TestBed.configureTestingModule({
    imports: [page],
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: LoyaltyPublicService, useValue: api },
      { provide: LegalService, useValue: { getPendingDocumentsForCustomer: options.legal ?? (() => of([])) } },
      { provide: TableContextService, useValue: { tableToken: signal(options.table ?? null) } },
      { provide: AuthFacade, useValue: { isAuthenticated: signal(options.signedIn ?? false) } },
      { provide: CurrencyFormatService, useValue: { format: (value: number) => `$${value}` } },
      {
        provide: ActivatedRoute,
        useValue: {
          snapshot: {
            paramMap: convertToParamMap({ token: TOKEN }),
            queryParamMap: convertToParamMap({ ...options.query, ...(options.pedido && { pedido: options.pedido }) }),
          },
        },
      },
    ],
  })
    .overrideComponent(LoyaltyEnrollComponent, SWAP_404)
    .overrideComponent(LoyaltyCardComponent, SWAP_404)
    .compileComponents();
  const fixture = TestBed.createComponent(page);
  await fixture.whenStable();
  return { fixture, page: fixture.componentInstance, el: fixture.nativeElement as HTMLElement };
}

beforeEach(() => localStorage.clear());
afterAll(() => localStorage.clear());

describe('/fidelidad: activar la tarjeta (QUI-1492)', () => {
  it('dice la promoción y la casilla de promociones sale sin marcar', async () => {
    const { el } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER) });
    expect(el.textContent).toContain('Completa 8 sellos y recibe Hamburguesa gratis');
    expect(el.textContent).toContain('Cada compra desde $15000 te da un sello.');
    expect(el.textContent).toContain('Empiezas con un sello de regalo.');
    expect(el.textContent).not.toMatch(/Apple|Google/);
    expect(el.textContent).not.toContain('Si ya tenías tarjeta');
    expect(el.textContent).not.toContain('Si la mesa está');
    expect(el.querySelector<HTMLInputElement>('[data-testid="promotions"]')?.checked).toBeFalse();
  });

  it('dice hasta cuándo se suman sellos; sin fecha de fin no dice nada', async () => {
    const { el } = await render(LoyaltyEnrollComponent, { offer: () => of({ ...OFFER, ends_on: '2027-07-31' }) });
    expect(el.querySelector('[data-testid="end"]')?.textContent).toContain('Termina el 31/07/2027');
    expect(el.textContent).toContain('Vigente desde el 01/07/2027.');
    TestBed.resetTestingModule();
    const open = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER) });
    expect(open.el.querySelector('[data-testid="end"]')).toBeNull();
  });

  it('un premio en saldo a favor entra solo: no pone días para usarlo', async () => {
    const reward = { ...PROGRAM.reward, type: 'store_credit' as const, name: null, value: 10000 };
    const { el } = await render(LoyaltyEnrollComponent, { offer: () => of({ ...OFFER, reward }) });
    expect(el.textContent).toContain('tu premio entra a tu saldo a favor en la tienda y no vence.');
    expect(el.textContent).not.toContain('para usar tu premio');
  });

  it('enlaza la política de datos de la tienda y la abre', async () => {
    const legal = () =>
      of([
        { document_type: 'TERMS_OF_SERVICE', title: 'Términos', version: '1', content: 'Otra cosa' },
        { document_type: 'PRIVACY_POLICY', title: 'Política de datos', version: '2', content: 'Cuidamos tus datos.' },
      ]);
    const { fixture, page, el } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER) }, { legal });
    el.querySelector<HTMLButtonElement>('[data-testid="policy"]')!.click();
    await fixture.whenStable();
    expect(page.policyOpen()).toBeTrue();
    expect(document.body.textContent).toContain('Cuidamos tus datos.');
  });

  it('si la política no carga, no muestra un enlace vacío y se puede activar', async () => {
    const { el } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER) }, { legal: () => failure('SYS_001', 500) });
    expect(el.querySelector('[data-testid="policy"]')).toBeNull();
    expect(el.textContent).toContain('Aceptar y activar mi tarjeta');
  });

  it('se activa sin marcarla y abre la tarjeta', async () => {
    const enroll = jasmine.createSpy().and.returnValue(of({ card_token: TOKEN }));
    const { page } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER), enroll });
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    page.name.set(' Ana ');
    page.phone.set('300 000 0001');
    page.submit();
    expect(enroll).toHaveBeenCalledOnceWith({
      first_name: 'Ana', phone: '300 000 0001', marketing_opt_in: false, terms_version: '1.5', source: 'own_qr',
    });
    expect(navigate).toHaveBeenCalledOnceWith(['/fidelidad', TOKEN], { replaceUrl: true });
  });

  it('desde la mesa o un pedido lleva su enlace', async () => {
    const enroll = jasmine.createSpy().and.returnValue(of({ card_token: TOKEN }));
    const { page, el } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER), enroll }, { table: 'mesa-1', pedido: 'pedido-1' });
    expect(el.textContent).toContain('Si ya tenías tarjeta, una compra que pagaste sin tus datos no suma sellos después.');
    expect(el.textContent).toContain('Si la mesa está a nombre de otra persona, esta compra no suma en tu tarjeta.');
    spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    page.name.set('Ana');
    page.phone.set('3000000001');
    page.promotions.set(true);
    page.submit();
    expect(enroll.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ source: 'table_qr', table_token: 'mesa-1', order_token: 'pedido-1', marketing_opt_in: true }),
    );
  });

  it('desde la franja o un pedido de la cuenta dice de dónde viene', async () => {
    const cases: Array<[Record<string, string>, object]> = [
      [{ origen: 'tienda' }, { source: 'store_qr' }],
      [{ orden: '7' }, { source: 'checkout', order_id: 7 }],
    ];
    for (const [query, sent] of cases) {
      const enroll = jasmine.createSpy().and.returnValue(of({ card_token: TOKEN }));
      const { page } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER), enroll }, { query });
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      page.name.set('Ana');
      page.phone.set('3000000001');
      page.submit();
      expect(enroll.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining(sent));
      TestBed.resetTestingModule();
    }
  });

  it('al activarla, el teléfono la recuerda y no la vuelve a ofrecer; con su cuenta no guarda el enlace', async () => {
    for (const signedIn of [false, true]) {
      localStorage.clear();
      const { page } = await render(
        LoyaltyEnrollComponent,
        { offer: () => of(OFFER), enroll: () => of({ card_token: TOKEN }) },
        { pedido: 'pedido-1', signedIn },
      );
      spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      page.name.set('Ana');
      page.phone.set('3000000001');
      page.submit();
      expect(rememberedCard()).toBe(signedIn ? null : TOKEN);
      expect(isOfferClosed()).toBeTrue();
      expect(isOrderUsed('pedido-1')).toBeTrue();
      TestBed.resetTestingModule();
    }
  });

  it('si el teléfono ya guarda una tarjeta lo dice y la abre; con su cuenta, no', async () => {
    for (const signedIn of [false, true]) {
      rememberCard(TOKEN);
      const { el } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER) }, { signedIn });
      const link = el.querySelector('[data-testid="saved"] a')?.getAttribute('href') ?? null;
      expect(link).toBe(signedIn ? null : `/fidelidad/${TOKEN}`);
      TestBed.resetTestingModule();
    }
  });

  it('activar otra no le quita al teléfono una tarjeta que abre: no baja lo que se ve', async () => {
    const old = 'c'.repeat(43);
    const cases: Array<[string, () => Observable<unknown>, string]> = [
      ['confirmada', () => of({ ...CARD, verified: true }), old],
      ['sin conexión', () => failure('SYS_001', 500), old],
      ['sin confirmar', () => of(CARD), old],
      ['terminada, con premio', () => of({ ...CARD, ended: true, rewards: [{}] }), old],
      ['terminada', () => of({ ...CARD, ended: true }), TOKEN],
      ['ya no abre', () => failure('LOYALTY_CARD_NOT_FOUND', 404), TOKEN],
      ['la sede la dejó', () => failure('LOYALTY_CARD_STORE_LEFT'), TOKEN],
    ];
    for (const [name, answer, kept] of cases) {
      localStorage.clear();
      rememberCard(old);
      const card = jasmine.createSpy().and.callFake(answer);
      const { page } = await render(
        LoyaltyEnrollComponent,
        { offer: () => of(OFFER), enroll: () => of({ card_token: TOKEN }), card },
        { pedido: 'pedido-1' },
      );
      const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      page.name.set('Ana');
      page.phone.set('3000000001');
      page.submit();
      expect(card).withContext(name).toHaveBeenCalledOnceWith(old);
      expect(rememberedCard()).withContext(name).toBe(kept);
      expect(isOrderUsed('pedido-1')).withContext(name).toBeTrue();
      expect(navigate).withContext(name).toHaveBeenCalledOnceWith(['/fidelidad', TOKEN], { replaceUrl: true });
      TestBed.resetTestingModule();
    }
  });

  it('sin nombre o con un celular incompleto lo dice y no envía', async () => {
    const enroll = jasmine.createSpy();
    const { fixture, page, el } = await render(LoyaltyEnrollComponent, { offer: () => of(OFFER), enroll });
    page.phone.set('300');
    page.submit();
    await fixture.whenStable();
    expect(enroll).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Escribe tu nombre.');
    expect(el.textContent).toContain('Escribe un número de celular válido.');
  });

  it('si cambiaron las condiciones, las vuelve a mostrar antes de aceptar', async () => {
    const offer = jasmine.createSpy().and.returnValue(of(OFFER));
    const { page } = await render(LoyaltyEnrollComponent, { offer, enroll: () => failure('LOYALTY_TERMS_CHANGED') });
    page.name.set('Ana');
    page.phone.set('3000000001');
    page.submit();
    expect(offer).toHaveBeenCalledTimes(2);
    expect(page.sending()).toBeFalse();
    expect(page.message()).not.toBe('');
  });

  it('apagada: la misma página 404 de siempre', async () => {
    const { page, el } = await render(LoyaltyEnrollComponent, { offer: () => of(null) });
    expect(page.state()).toBe('closed');
    expect(el.querySelector('app-not-found-redirect')).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
  });
});

describe('/fidelidad/:token: la tarjeta (QUI-1492)', () => {
  it('sin confirmar: sellos, nombre escrito y el aviso de la caja, sin movimientos', async () => {
    const { el } = await render(LoyaltyCardComponent, { card: () => of(CARD) });
    expect(el.querySelector('[data-testid="stamps"]')?.textContent).toContain('5 de 8');
    expect(el.querySelectorAll('[data-testid="stamp"] app-icon').length).toBe(5);
    expect(el.textContent).toContain('Ana');
    expect(el.textContent).toContain('Muestra esta tarjeta en la caja una vez para ver todos tus sellos.');
    expect(el.querySelector('[data-testid="movements"]')).toBeNull();
    expect(el.textContent).not.toMatch(/Apple|Google/);
  });

  it('confirmada: movimientos y premio listo', async () => {
    const card: LoyaltyCardView = {
      ...CARD,
      verified: true,
      can_redeem: true,
      rewards: [{ id: 'r', type: 'product', name: 'Hamburguesa', value: null, max_discount: null, expires_at: '2027-08-05T17:00:00Z', reserved: false }],
      movements: [{ kind: 'purchase', stamps: 1, at: '2027-07-05T17:00:00Z', store_name: 'Sede Norte', timezone: 'America/Bogota' }],
    };
    const { el } = await render(LoyaltyCardComponent, { card: () => of(card) });
    expect(el.querySelector('[data-testid="movements"]')?.textContent).toContain('05/07/2027 · Sede Norte');
    expect(el.querySelector('[data-testid="reward"]')?.textContent).toContain('Vence el 05/08/2027');
    expect(el.textContent).not.toContain('una vez para ver todos');
  });

  it('muestra el beneficio de una campaña, su código y dónde vale', async () => {
    const benefit = { message: 'Vuelve pronto', ends_at: '2027-07-06T02:00:00Z', store_name: 'Sede Norte', timezone: 'America/Bogota' };
    const { el } = await render(LoyaltyCardComponent, {
      card: () => of({
        ...CARD,
        benefits: [{ ...benefit, kind: 'double_stamp', coupon_code: null }, { ...benefit, kind: 'coupon', coupon_code: 'VUELVE', ends_at: null }],
      }),
    });
    const [stamp, coupon] = Array.from(el.querySelectorAll('[data-testid="benefit"]')).map((node) => node.textContent ?? '');
    expect(stamp).toContain('Doble sello');
    expect(stamp).toMatch(/Vale en Sede Norte hasta el 05\/07\/2027/);
    expect(coupon).toContain('Código: VUELVE');
  });

  it('dice que la promoción ya terminó y hasta cuándo valen los premios', async () => {
    const { el } = await render(LoyaltyCardComponent, { card: () => of({ ...CARD, ends_on: '2027-07-31', ended: true }) });
    expect(el.querySelector('[data-testid="end"]')?.textContent).toContain('Terminó el 31/07/2027. Ya no se suman sellos');
  });

  it('con Google Wallet: el botón oficial abre el enlace de Google', async () => {
    const saveToGoogle = jasmine.createSpy().and.returnValue(of({ url: 'https://pay.google.com/gp/v/save/x' }));
    const { page, el } = await render(LoyaltyCardComponent, {
      card: () => of({ ...CARD, wallets: { google: true } }),
      saveToGoogle,
    });
    const open = spyOn(page, 'open');
    const button = el.querySelector<HTMLButtonElement>('[data-testid="google-wallet"]')!;
    expect(button.querySelector('img')?.alt).toBe('Agregar a la Billetera de Google');
    button.click();
    expect(saveToGoogle).toHaveBeenCalledOnceWith(TOKEN);
    expect(open).toHaveBeenCalledOnceWith('https://pay.google.com/gp/v/save/x');
    expect(page.opening()).toBeFalse();
    expect(el.textContent).not.toContain('Apple');
  });

  it('si Google no responde lo dice y la tarjeta sigue en pantalla', async () => {
    const { fixture, page, el } = await render(LoyaltyCardComponent, {
      card: () => of({ ...CARD, wallets: { google: true } }),
      saveToGoogle: () => failure('LOYALTY_WALLET_FAILED', 503),
    });
    const open = spyOn(page, 'open');
    page.saveToGoogle();
    await fixture.whenStable();
    expect(open).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Tu tarjeta sigue en este enlace');
    expect(el.querySelector('[data-testid="stamps"]')).not.toBeNull();
  });

  it('en iPhone y iPad se usa el enlace; en Android y computador, Google Wallet', () => {
    const device = (userAgent: string, maxTouchPoints = 0) => isAppleMobile({ userAgent, maxTouchPoints });
    expect(device('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5)).toBeTrue();
    expect(device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBeTrue();
    expect(device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBeFalse();
    expect(device('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 5)).toBeFalse();
  });

  it('el enlace no sale a otros sitios ni a buscadores, y al salir todo vuelve', async () => {
    const { fixture } = await render(LoyaltyCardComponent, { card: () => of(CARD) });
    const meta = TestBed.inject(Meta);
    expect(meta.getTag('name="referrer"')?.content).toBe('no-referrer');
    expect(meta.getTag('name="robots"')?.content).toBe('noindex, nofollow');
    fixture.destroy();
    expect(meta.getTag('name="referrer"')).toBeNull();
  });

  it('con su cuenta recibe un enlace nuevo: queda en la dirección y es el que se usa', async () => {
    const own = 'b'.repeat(43);
    const view = {
      ...CARD, verified: true, wallets: { google: true }, terms: { ...CARD.terms, version: null, accepted_at: null },
    };
    const saveToGoogle = jasmine.createSpy().and.returnValue(of({ url: 'https://pay.google.com/gp/v/save/x' }));
    const updatePreferences = jasmine.createSpy().and.returnValue(of(view));
    const card = jasmine.createSpy().and.returnValues(of({ ...view, card_token: own }), of(view));
    const navigate = spyOn(Router.prototype, 'navigate').and.resolveTo(true);
    const { fixture, page, el } = await render(LoyaltyCardComponent, { card, updatePreferences, saveToGoogle });
    expect(navigate).toHaveBeenCalledOnceWith(['/fidelidad', own], { replaceUrl: true });
    expect(el.textContent).toContain('te dimos un enlace nuevo');
    expect(el.textContent).not.toContain('Aceptaste el');
    spyOn(page, 'open');
    el.querySelector<HTMLButtonElement>('[data-testid="google-wallet"]')!.click();
    expect(saveToGoogle).toHaveBeenCalledOnceWith(own);
    page.load();
    expect(card.calls.mostRecent().args).toEqual([own]);
    el.querySelector<HTMLInputElement>('[data-testid="promotions"]')!.click();
    await fixture.whenStable();
    expect(updatePreferences).toHaveBeenCalledOnceWith(own, { promotions: true });
  });

  it('las promociones son de la sede donde se activó, y al eliminar avisa que siguen', async () => {
    const { page, el } = await render(LoyaltyCardComponent, { card: () => of(CARD) });
    expect(el.textContent).toContain('Quiero recibir promociones de Sede Centro');
    expect(page.removal()).toContain('vuelve tu avance');
    expect(page.removal()).toContain('no cambia tu permiso de promociones de Sede Centro');
  });

  it('un cambio que falla deja la casilla como estaba', async () => {
    const { fixture, page, el } = await render(LoyaltyCardComponent, {
      card: () => of(CARD),
      updatePreferences: () => failure('SYS_INTERNAL_001', 500),
    });
    const box = el.querySelector<HTMLInputElement>('[data-testid="promotions"]')!;
    box.click();
    await fixture.whenStable();
    expect(box.checked).toBeFalse();
    expect(page.message()).not.toBe('');
  });

  it('abrir la tarjeta la recuerda en el teléfono, sin reemplazar otra ni la de una cuenta', async () => {
    const open = async (signedIn: boolean) => {
      await render(LoyaltyCardComponent, { card: () => of(CARD) }, { signedIn });
      TestBed.resetTestingModule();
      return rememberedCard();
    };
    expect(await open(true)).toBeNull();
    expect(await open(false)).toBe(TOKEN);
    localStorage.clear();
    rememberCard('c'.repeat(43));
    expect(await open(false)).toBe('c'.repeat(43));
  });

  it('si la que recordaba ya no abre, recuerda la que se abrió', async () => {
    rememberCard('c'.repeat(43));
    const card = (token: string) => (token === TOKEN ? of({ ...CARD, verified: true }) : failure('LOYALTY_CARD_NOT_FOUND', 404));
    await render(LoyaltyCardComponent, { card });
    expect(rememberedCard()).toBe(TOKEN);
  });

  it('eliminar pide confirmar y después el enlace ya no abre', async () => {
    const close = jasmine.createSpy().and.returnValue(of({ closed: true }));
    const { fixture, page, el } = await render(LoyaltyCardComponent, { card: () => of(CARD), close });
    el.querySelector<HTMLButtonElement>('[data-testid="delete"]')!.click();
    expect(page.asking()).toBeTrue();
    expect(close).not.toHaveBeenCalled();
    page.remove();
    await fixture.whenStable();
    expect(close).toHaveBeenCalledOnceWith(TOKEN);
    expect(el.textContent).toContain('Eliminamos tu tarjeta');
    expect(rememberedCard()).toBeNull();
    expect(el.textContent).not.toContain('Ana');
  });

  it('la tienda dejó la tarjeta: dice dónde se reclaman los premios y no ofrece activar otra', async () => {
    const left = (details?: unknown) => () =>
      throwError(() => new HttpErrorResponse({ status: 404, error: { error_code: 'LOYALTY_CARD_STORE_LEFT', message: '', details } }));
    const { el } = await render(LoyaltyCardComponent, { card: left({ stores: ['Sede Centro', 'Sede Norte'] }) });
    const text = el.querySelector('[data-testid="left"]')?.textContent;
    expect(text).toContain('Esta tienda ya no tiene esta tarjeta');
    expect(text).toContain('Sede Centro');
    expect(text).toContain('Sede Norte');
    expect(el.textContent).not.toContain('no está disponible');
    expect(el.querySelector('a')).toBeNull();
    TestBed.resetTestingModule();
    const unnamed = await render(LoyaltyCardComponent, { card: left() });
    expect(unnamed.el.textContent).toContain('en las otras sedes de la promoción');
  });

  it('enlace de otra tienda o anulado: no disponible; apagada: 404', async () => {
    const missing = await render(LoyaltyCardComponent, { card: () => failure('LOYALTY_CARD_NOT_FOUND', 404) });
    expect(missing.el.textContent).toContain('Esta tarjeta no está disponible');
    TestBed.resetTestingModule();
    const off = await render(LoyaltyCardComponent, { card: () => failure('LOYALTY_NOT_AVAILABLE', 403) });
    expect(off.el.querySelector('app-not-found-redirect')).not.toBeNull();
  });
});

describe('lo que recuerda el teléfono', () => {
  it('la franja descansa 30 días desde que se cierra', () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    expect(isOfferClosed(now)).toBeFalse();
    closeOffer(now);
    expect(isOfferClosed(now + 29 * day)).toBeTrue();
    expect(isOfferClosed(now + 30 * day)).toBeFalse();
  });

  it('guarda los últimos 20 pedidos y, sin almacenamiento, no se daña', () => {
    for (let id = 1; id <= 21; id++) markOrderUsed(String(id));
    expect(isOrderUsed('1')).toBeFalse();
    expect(isOrderUsed('21')).toBeTrue();
    spyOn(Storage.prototype, 'getItem').and.throwError('bloqueado');
    spyOn(Storage.prototype, 'setItem').and.throwError('bloqueado');
    expect(() => rememberCard(TOKEN)).not.toThrow();
    expect(rememberedCard()).toBeNull();
  });
});

describe('colores de la tarjeta', () => {
  const paint = (colors: LoyaltyCardView['colors'], stamps_required = 8) => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(LoyaltyCardFaceComponent);
    fixture.componentRef.setInput('program', { ...PROGRAM, colors, stamps_required });
    fixture.componentRef.setInput('stamps', 3);
    return fixture.componentInstance;
  };

  for (const [background, text, accent] of [
    ['#FFFFFF', '#FFFFFF', '#FFFFFF'],
    ['#FDE68A', '#FFFFFF', '#FEF3C7'],
    ['#808080', '#777777', null],
  ] as const) {
    it(`${background}: la letra se lee aunque la tienda elija mal`, () => {
      const face = paint({ background, text, accent }).paint();
      expect(ColorUtils.contrastRatio(face.background, face.text)).toBeGreaterThanOrEqual(4.5);
      expect(ColorUtils.contrastRatio(face.background, face.stamp)).toBeGreaterThanOrEqual(3);
    });
  }

  it('más de diez sellos van en dos filas', () => {
    expect(paint(PROGRAM.colors, 10).columns()).toContain('repeat(10,');
    TestBed.resetTestingModule();
    expect(paint(PROGRAM.colors, 15).columns()).toContain('repeat(8,');
  });
});
