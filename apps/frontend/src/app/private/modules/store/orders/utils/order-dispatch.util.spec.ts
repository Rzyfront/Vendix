import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type { Order } from '../interfaces/order.interface';
import {
  canSendOrder,
  enabledDispatchMethods,
  generatedNoteMessage,
  injectOrderDispatchMethods,
  isMissingShippingAddress,
  noDispatchMethodMessage,
  presetDispatchMethod,
} from './order-dispatch.util';

describe('order-dispatch.util (QUI-1460)', () => {
  const order = (over: Partial<Order> = {}): Order =>
    ({ id: 1, state: 'processing', delivery_type: 'home_delivery', ...over }) as Order;

  it('sin configuración guardada ofrece las tres formas; apagadas no salen', () => {
    expect(enabledDispatchMethods(null)).toEqual(['with-note', 'direct', 'to-dispatch']);
    expect(
      enabledDispatchMethods({ enable_dispatch_direct_delivery: false, enable_dispatch_to_pool: false }),
    ).toEqual(['with-note']);
  });

  it('sin formas de despacho dice si faltan en la tienda o es el permiso', () => {
    expect(noDispatchMethodMessage(null)).toContain('No tienes permiso');
    expect(
      noDispatchMethodMessage({
        enable_dispatch_with_remision: false,
        enable_dispatch_direct_delivery: false,
        enable_dispatch_to_pool: false,
      }),
    ).toContain('Configuración → Industria → Despachos');
  });

  it('el método predeterminado se salta la pregunta solo si sigue activo', () => {
    const all = enabledDispatchMethods(null);
    expect(presetDispatchMethod(all, null)).toBeNull();
    expect(presetDispatchMethod(all, { default_method: 'ask' })).toBeNull();
    expect(presetDispatchMethod(all, { default_method: 'direct' })).toBe('direct');
    expect(presetDispatchMethod(['with-note', 'to-dispatch'], { default_method: 'direct' })).toBeNull();
    expect(presetDispatchMethod([], { default_method: 'direct' })).toBeNull();
  });

  it('salta la pregunta con un solo método en la tienda, no por tener permiso para uno', () => {
    const onlyNote = { enable_dispatch_direct_delivery: false, enable_dispatch_to_pool: false };
    expect(presetDispatchMethod(['with-note'], onlyNote)).toBe('with-note');
    expect(presetDispatchMethod([], onlyNote)).toBeNull();
    const two = { enable_dispatch_direct_delivery: false, default_method: 'ask' as const };
    expect(presetDispatchMethod(['to-dispatch'], two)).toBeNull();
  });

  it('en la fila manda `can_send`, y el estado en vivo la apaga', () => {
    expect(canSendOrder(order({ can_send: true }))).toBeTrue();
    expect(canSendOrder(order({ can_send: true, state: 'pending_payment' }))).toBeTrue();
    expect(canSendOrder(order({ can_send: false }))).toBeFalse();
    expect(canSendOrder(order({ can_send: true, state: 'delivered' }))).toBeFalse();
  });

  it('en la orden completa manda la acción del servidor, si queda algo por enviar', () => {
    const available_actions = [{ code: 'dispatch_order', label_key: 'x', enabled: true }];
    expect(canSendOrder(order({ available_actions }))).toBeTrue();
    expect(canSendOrder(order({ available_actions, dispatch_fulfillment: 'partial' }))).toBeTrue();
    expect(canSendOrder(order({ available_actions, dispatch_fulfillment: 'full' }))).toBeFalse();
    expect(
      canSendOrder(order({ available_actions: [{ ...available_actions[0], enabled: false }] })),
    ).toBeFalse();
    expect(canSendOrder(order())).toBeFalse();
  });

  it('solo un domicilio sin ninguna dirección la pide', () => {
    expect(isMissingShippingAddress(order())).toBeTrue();
    expect(isMissingShippingAddress(order({ shipping_address_id: 4 }))).toBeFalse();
    expect(isMissingShippingAddress(order({ shipping_address_snapshot: { address_line1: 'Calle 1' } }))).toBeFalse();
    expect(isMissingShippingAddress(order({ delivery_type: 'pickup' }))).toBeFalse();
  });

  it('una dirección guardada sin la calle también se pide, como en el servidor', () => {
    const saved = (address_line1: string) =>
      ({ shipping_address_id: 4, addresses_orders_shipping_address_idToaddresses: { address_line1 } }) as Partial<Order>;
    expect(isMissingShippingAddress(order(saved(' ')))).toBeTrue();
    expect(isMissingShippingAddress(order(saved('Calle 1')))).toBeFalse();
    expect(isMissingShippingAddress(order({ shipping_address_snapshot: { city: 'Cali' } }))).toBeTrue();
  });

  it('sin permiso no hay formas de despacho; sin permiso de entregar no sale la entrega', () => {
    const granted = signal<string[]>([]);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { hasPermission: (p: string) => granted().includes(p) } },
        { provide: StoreSettingsFacade, useValue: { dispatch: signal(null) } },
      ],
    });
    const methods = TestBed.runInInjectionContext(() => injectOrderDispatchMethods());
    expect(methods()).toEqual([]);
    granted.set(['store:dispatch_notes:create']);
    expect(methods()).toEqual(['with-note', 'to-dispatch']);
    granted.set(['store:dispatch_notes:create', 'store:dispatch_notes:deliver']);
    expect(methods()).toEqual(['with-note', 'direct', 'to-dispatch']);
  });

  it('con todo remitido y sin salir todas las remisiones, no dice que falta despachar el resto', () => {
    expect(generatedNoteMessage(order({ dispatch_fulfillment: 'full' }))).toBe(
      'Remisión generada. La orden queda enviada cuando salgan todas sus remisiones.',
    );
    expect(generatedNoteMessage(order({ dispatch_fulfillment: 'partial' }))).toBe(
      'Remisión generada. La orden sigue en preparación: falta despachar el resto.',
    );
    expect(generatedNoteMessage(order({ state: 'shipped', dispatch_fulfillment: 'full' }))).toBe(
      'Orden despachada y marcada como enviada',
    );
  });
});
