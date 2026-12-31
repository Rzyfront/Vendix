import { signal } from '@angular/core';
import { of, Subject } from 'rxjs';
import { CheckoutComponent } from './checkout.component';

/**
 * QUI-1138 — «¿Se te olvidó algo?» antes de pagar.
 *
 * Carrito con comida (paso 1 Entrega, paso 2 Pago) y la categoría Bebidas
 * configurada. Se ejercita el flujo real del componente sobre un host mínimo.
 */
describe('CheckoutComponent — venta cruzada antes de pagar (QUI-1138)', () => {
  const DRINKS = 10;
  const FOOD = 30;
  const burger = { id: 4, categories: [{ id: FOOD }], is_available: true };
  const cola = { id: 1, categories: [{ id: DRINKS }], is_available: true };
  const water = { id: 2, categories: [{ id: DRINKS }], is_available: true };

  function buildHost(options: {
    crossSell?: unknown;
    cartProductIds: number[];
    catalog: Record<string, unknown[]>;
  }) {
    const getProducts = jasmine
      .createSpy('getProducts')
      .and.callFake((query: { ids?: string; category_ids?: string }) => {
        if (query.category_ids)
          return of({
            data:
              options.catalog['category:' + query.category_ids] ??
              options.catalog['category'],
          });
        return of({ data: options.catalog['ids:' + query.ids] ?? [] });
      });
    const host = Object.create(CheckoutComponent.prototype);
    Object.defineProperty(host, 'paymentStep', {
      get: () => host.__paymentStep,
    });
    Object.assign(host, {
      __paymentStep: 2,
      step: signal(1),
      cart: signal({
        items: options.cartProductIds.map((product_id) => ({ product_id })),
      }),
      is_submitting: signal(false),
      keyboard: () => undefined,
      host: { nativeElement: document.createElement('div') },
      crossSellOpen: signal(false),
      crossSellTitle: signal(''),
      crossSellProducts: signal([]),
      crossSellAddedIds: signal([]),
      crossSellAddingId: signal(null),
      crossSellOffered: false,
      crossSellChecking: signal(false),
      crossSellContinuing: signal(false),
      crossSellPaymentStepAtOpen: null,
      shipping_quote_failed: signal(false),
      catalogService: { getProducts },
      tenant_facade: {
        getCurrentDomainConfig: () => ({
          customConfig: { ecommerce: { checkout: { cross_sell: options.crossSell } } },
        }),
      },
    });
    return { host, getProducts };
  }

  const advance = async (host: any) => {
    host.advanceStep();
    // offerCrossSell espera el catálogo (observables síncronos) antes de decidir.
    await new Promise((resolve) => setTimeout(resolve));
  };

  beforeEach(() => spyOn(window, 'scrollTo'));

  it('con la opción apagada el checkout no cambia: va directo al pago', async () => {
    const { host, getProducts } = buildHost({
      crossSell: { enabled: false, category_ids: [DRINKS] },
      cartProductIds: [burger.id],
      catalog: {},
    });
    await advance(host);
    expect(host.step()).toBe(2);
    expect(host.crossSellOpen()).toBe(false);
    expect(getProducts).not.toHaveBeenCalled();
  });

  it('un pedido solo de comida muestra las bebidas antes de pagar; «No, gracias» lleva al pago', async () => {
    const { host } = buildHost({
      crossSell: { enabled: true, category_ids: [DRINKS] },
      cartProductIds: [burger.id],
      catalog: { category: [cola, water], ['ids:' + burger.id]: [burger] },
    });
    await advance(host);
    expect(host.step()).toBe(1);
    expect(host.crossSellOpen()).toBe(true);
    expect(host.crossSellTitle()).toBe('¿Se te olvidó algo?');
    expect(host.crossSellProducts().map((p: { id: number }) => p.id)).toEqual([1, 2]);

    host.onCrossSellContinue();
    expect(host.crossSellOpen()).toBe(false);
    expect(host.step()).toBe(2);
  });

  it('un pedido que ya tiene bebida no las vuelve a ofrecer: el paso se salta solo', async () => {
    const { host } = buildHost({
      crossSell: { enabled: true, category_ids: [DRINKS] },
      cartProductIds: [burger.id, cola.id],
      catalog: {
        category: [cola, water],
        [`ids:${burger.id},${cola.id}`]: [burger, cola],
      },
    });
    await advance(host);
    expect(host.crossSellOpen()).toBe(false);
    expect(host.step()).toBe(2);
  });

  it('se ofrece una sola vez: al volver y continuar de nuevo va directo al pago', async () => {
    const { host } = buildHost({
      crossSell: { enabled: true, category_ids: [DRINKS] },
      cartProductIds: [burger.id],
      catalog: { category: [cola], ['ids:' + burger.id]: [burger] },
    });
    await advance(host);
    host.onCrossSellContinue();
    host.step.set(1);
    await advance(host);
    expect(host.crossSellOpen()).toBe(false);
    expect(host.step()).toBe(2);
  });

  it('si lo agregado cambió los pasos, vuelve al primero para completar la entrega', async () => {
    const { host } = buildHost({
      crossSell: { enabled: true, category_ids: [DRINKS] },
      cartProductIds: [burger.id],
      catalog: { category: [cola], ['ids:' + burger.id]: [burger] },
    });
    await advance(host);
    host.__paymentStep = 3;
    host.onCrossSellContinue();
    expect(host.step()).toBe(1);
  });

  describe('envío a domicilio tras agregar desde el panel', () => {
    async function openWithAdded(shippable: unknown[]) {
      const { host } = buildHost({
        crossSell: { enabled: true, category_ids: [DRINKS] },
        cartProductIds: [burger.id],
        catalog: { category: [cola], ['ids:' + burger.id]: [burger] },
      });
      const refreshShippingQuote = jasmine
        .createSpy('refreshShippingQuote')
        .and.callFake(() => {
          // Mientras se recotiza el pago no se muestra todavía.
          expect(host.step()).toBe(1);
          expect(host.crossSellContinuing()).toBe(true);
          return Promise.resolve();
        });
      Object.assign(host, {
        currentAddressKey: () => 'saved:7@4.6,-74.1',
        refreshShippingQuote,
        shippableOptions: signal(shippable),
        error_message: signal(''),
      });
      await advance(host);
      host.crossSellAddedIds.set([cola.id]);
      return { host, refreshShippingQuote };
    }

    it('recotiza el envío antes de mostrar el pago, para que el total visto sea el cobrado', async () => {
      const { host, refreshShippingQuote } = await openWithAdded([{ id: 1 }]);
      await host.onCrossSellContinue();
      expect(refreshShippingQuote).toHaveBeenCalledOnceWith('saved:7@4.6,-74.1');
      expect(host.crossSellContinuing()).toBe(false);
      expect(host.crossSellOpen()).toBe(false);
      expect(host.step()).toBe(2);
    });

    it('si la nueva cotización deja sin envío, se queda en la entrega con el aviso', async () => {
      const { host } = await openWithAdded([]);
      await host.onCrossSellContinue();
      expect(host.crossSellOpen()).toBe(false);
      expect(host.step()).toBe(1);
      expect(host.error_message()).toContain('No hay envío a domicilio');
    });

    it('si la recotización falla, se queda en la entrega con el aviso y no avanza con la tarifa vieja', async () => {
      const { host, refreshShippingQuote } = await openWithAdded([{ id: 1 }]);
      refreshShippingQuote.and.callFake(() => {
        host.shipping_quote_failed.set(true);
        return Promise.resolve();
      });
      await host.onCrossSellContinue();
      expect(refreshShippingQuote).toHaveBeenCalledOnceWith('saved:7@4.6,-74.1');
      expect(host.crossSellOpen()).toBe(false);
      expect(host.step()).toBe(1);
      expect(host.error_message()).toContain('No pudimos calcular el envío');
    });

        it('sin agregar nada no recotiza', async () => {
      const { host, refreshShippingQuote } = await openWithAdded([{ id: 1 }]);
      host.crossSellAddedIds.set([]);
      await host.onCrossSellContinue();
      expect(refreshShippingQuote).not.toHaveBeenCalled();
      expect(host.step()).toBe(2);
    });
  });

  describe('«Agregar» desde el panel', () => {
    async function openPanel(addProduct: jasmine.Spy) {
      const { host } = buildHost({
        crossSell: { enabled: true, category_ids: [DRINKS] },
        cartProductIds: [burger.id],
        catalog: { category: [cola, water], ['ids:' + burger.id]: [burger] },
      });
      const refreshShippingQuote = jasmine
        .createSpy('refreshShippingQuote')
        .and.returnValue(Promise.resolve());
      Object.assign(host, {
        // El carrito del servicio NO cambia en el acto: el de invitado se
        // recarga del catálogo por HTTP y llega después.
        product_options: { hasOptions: (id: number) => id === water.id },
        cart_service: { addProduct, cart: signal({ items: [{ product_id: burger.id }] }) },
        destroyRef: { onDestroy: () => () => undefined },
        toast: jasmine.createSpyObj('toast', ['error']),
        currentAddressKey: () => 'saved:7@4.6,-74.1',
        refreshShippingQuote,
        shippableOptions: signal([{ id: 1 }]),
        error_message: signal(''),
      });
      await advance(host);
      expect(host.crossSellOpen()).toBe(true);
      return { host, refreshShippingQuote };
    }

    it('invitado: el botón pasa a «Agregado» al instante, un segundo toque no suma otra unidad y el envío se recotiza', async () => {
      const addProduct = jasmine.createSpy('addProduct').and.returnValue(undefined);
      const { host, refreshShippingQuote } = await openPanel(addProduct);

      host.onCrossSellAdd(cola);
      expect(addProduct).toHaveBeenCalledOnceWith(cola.id, 1);
      expect(host.crossSellAddedIds()).toEqual([cola.id]);
      expect(host.crossSellAddingId()).toBeNull();

      host.onCrossSellAdd(cola);
      expect(addProduct).toHaveBeenCalledTimes(1);

      await host.onCrossSellContinue();
      expect(refreshShippingQuote).toHaveBeenCalledOnceWith('saved:7@4.6,-74.1');
      expect(host.step()).toBe(2);
    });

    it('con adiciones abre el selector en vez de agregarlo sin preguntar (QUI-1277)', async () => {
      const addProduct = jasmine.createSpy('addProduct');
      const { host } = await openPanel(addProduct);
      const onQuickView = jasmine.createSpy('onQuickView');
      Object.assign(host, { onQuickView });
      host.onCrossSellAdd(water);
      expect(onQuickView).toHaveBeenCalledOnceWith(water);
      expect(addProduct).not.toHaveBeenCalled();
    });

    it('con sesión: muestra «Agregando» mientras responde, luego «Agregado» y no repite la adición', async () => {
      const response = new Subject<unknown>();
      const addProduct = jasmine.createSpy('addProduct').and.returnValue(response);
      const { host } = await openPanel(addProduct);

      host.onCrossSellAdd(cola);
      expect(host.crossSellAddingId()).toBe(cola.id);
      host.onCrossSellAdd(cola);
      expect(addProduct).toHaveBeenCalledTimes(1);

      response.next({ success: true });
      response.complete();
      expect(host.crossSellAddingId()).toBeNull();
      expect(host.crossSellAddedIds()).toEqual([cola.id]);
      host.onCrossSellAdd(cola);
      expect(addProduct).toHaveBeenCalledTimes(1);
    });

    it('con sesión: si falla, avisa y el botón sigue en «Agregar»', async () => {
      const response = new Subject<unknown>();
      const addProduct = jasmine.createSpy('addProduct').and.returnValue(response);
      const { host } = await openPanel(addProduct);

      host.onCrossSellAdd(cola);
      response.error(new Error('500'));
      expect(host.crossSellAddingId()).toBeNull();
      expect(host.crossSellAddedIds()).toEqual([]);
      expect(host.toast.error).toHaveBeenCalled();
    });

    it('el selector de variantes que ya agregó marca el producto aunque el carrito no se haya recargado', async () => {
      const { host } = await openPanel(jasmine.createSpy('addProduct'));
      host.onQuickViewAddedToCart({ id: water.id });
      expect(host.crossSellAddedIds()).toEqual([water.id]);
    });
  });

  it('solo pide al catálogo las categorías que el carrito todavía no tiene', async () => {
    const DESSERTS = 20;
    const cake = { id: 5, categories: [{ id: DESSERTS }], is_available: true };
    const { host, getProducts } = buildHost({
      crossSell: { enabled: true, category_ids: [DRINKS, DESSERTS] },
      cartProductIds: [burger.id, cola.id],
      catalog: {
        ['category:' + DESSERTS]: [cake],
        [`ids:${burger.id},${cola.id}`]: [burger, cola],
      },
    });
    await advance(host);
    const categoryQueries = getProducts.calls
      .allArgs()
      .map((args) => (args[0] as { category_ids?: string }).category_ids)
      .filter(Boolean);
    expect(categoryQueries).toEqual([String(DESSERTS)]);
    expect(host.crossSellProducts().map((p: { id: number }) => p.id)).toEqual([cake.id]);
  });

  it('si el carrito ya cubre todas las categorías no las consulta y el paso se salta', async () => {
    const { host, getProducts } = buildHost({
      crossSell: { enabled: true, category_ids: [DRINKS] },
      cartProductIds: [burger.id, cola.id],
      catalog: { [`ids:${burger.id},${cola.id}`]: [burger, cola] },
    });
    await advance(host);
    const categoryQueries = getProducts.calls
      .allArgs()
      .filter((args) => (args[0] as { category_ids?: string }).category_ids);
    expect(categoryQueries).toEqual([]);
    expect(host.step()).toBe(2);
  });
});
