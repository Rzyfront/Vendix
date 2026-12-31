import { WritableSignal, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { PosComponent } from './pos.component';
import { PosProductSelectionComponent } from './components/pos-product-selection.component';
import { ConsumedSearch, trackConsumedSearch } from './utils/pos-consumed-search.util';

/**
 * R7 · Enter 1 — the real ways a cashier adds products (search + Enter, card
 * click, barcode scan) must leave the POS in a state where the next Enter opens
 * the charge panel instead of adding another unit. The scenario wires the real
 * consumed-search tracker, the real `onSearchEnter` / `onProductCardClick` of
 * the product selection and the real POS window shortcut over a DOM search box.
 */
describe('POS Enter abre el cobro (R7 · Enter 1)', () => {
  type ShortcutHost = {
    handleCheckoutShortcut(event: KeyboardEvent): void;
    onCheckout: jasmine.Spy;
  };
  type SelectionHost = {
    onSearchEnter(): void;
    onProductCardClick(product: unknown): void;
    onAddToCart: jasmine.Spy;
    focusSearch: jasmine.Spy;
  };

  let host: HTMLElement;
  let input: HTMLInputElement;
  let cartQty: WritableSignal<number>;
  let query: WritableSignal<string>;
  let consumed: ConsumedSearch;
  let pos: ShortcutHost;
  let selection: SelectionHost;
  let modes: { quotation: boolean; layaway: boolean; charging: boolean; modal: boolean };

  const PRODUCT = { id: 7, name: 'Coca Cola 400 ml' };

  beforeEach(() => {
    // Same DOM path the POS renders: the catalog search lives in app-inputsearch.
    host = document.createElement('app-pos-product-selection');
    host.innerHTML = '<app-inputsearch><input type="text" /></app-inputsearch>';
    document.body.appendChild(host);
    input = host.querySelector('input')!;

    cartQty = signal(0);
    query = signal('');
    consumed = TestBed.runInInjectionContext(() =>
      trackConsumedSearch(cartQty, query),
    );
    TestBed.tick();

    modes = { quotation: false, layaway: false, charging: false, modal: false };

    selection = Object.create(PosProductSelectionComponent.prototype) as SelectionHost;
    Object.assign(selection, {
      searchQuery: query,
      consumedQuery: consumed,
      lastLoadedQuery: '',
      loading: () => false,
      searching: () => false,
      filteredProducts: () => [PRODUCT],
      sortBy: () => 'price_asc',
      hasMoreResults: () => false,
      isProductCardUnavailable: () => false,
      searchSubject$: { next: jasmine.createSpy('searchNext') },
      toastService: { info: jasmine.createSpy('info') },
      focusSearch: jasmine.createSpy('focusSearch').and.callFake(() => input.focus()),
      // Adding = the cart quantity goes up (what every real add path ends with).
      onAddToCart: jasmine.createSpy('onAddToCart').and.callFake(() => {
        cartQty.update((q) => q + 1);
        return Promise.resolve();
      }),
    });

    pos = Object.create(PosComponent.prototype) as ShortcutHost;
    Object.assign(pos, {
      cartState: () => ({ items: Array.from({ length: cartQty() }, () => ({})) }),
      hasAnyModalOpen: () => modes.modal,
      isQuotationMode: () => modes.quotation,
      isLayawayMode: () => modes.layaway,
      isCharging: () => modes.charging,
      tableLayout: () => false,
      visibleProductSelection: () => selection,
      onCheckout: jasmine.createSpy('onCheckout'),
    });
  });

  afterEach(() => host.remove());

  /** Cashier types in the search box (DOM + the component's model). */
  const type = (text: string): void => {
    input.value = text;
    query.set(text);
    input.focus();
  };
  /** A real Enter keydown dispatched on `target`, as the window listener sees it. */
  const pressEnter = (target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...init });
    Object.defineProperty(event, 'target', { value: target });
    pos.handleCheckoutShortcut(event);
    return event;
  };

  describe('caminos reales de alta', () => {
    it('texto + Enter agrega el primer resultado; el Enter siguiente abre el cobro y no agrega otra unidad', () => {
      type('coca');
      (selection as unknown as { lastLoadedQuery: string }).lastLoadedQuery = 'coca';

      // Enter #1 on new text: it is the search fast path, not the shortcut.
      const first = pressEnter(input);
      expect(pos.onCheckout).not.toHaveBeenCalled();
      expect(first.defaultPrevented).toBeFalse();
      selection.onSearchEnter(); // keyup.enter of the search box
      TestBed.tick();
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);

      // Enter #2 on the same text opens the charge panel…
      const second = pressEnter(input);
      expect(pos.onCheckout).toHaveBeenCalledTimes(1);
      expect(second.defaultPrevented).toBeTrue();
      // …and its keyup does not add the rank-1 again.
      selection.onSearchEnter();
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);
    });

    it('un Enter que llega mientras el alta sigue en curso no agrega otra unidad ni abre el cobro', async () => {
      let finishAdd: () => void = () => undefined;
      selection.onAddToCart.and.callFake(
        () =>
          new Promise<void>((resolve) => {
            finishAdd = () => {
              cartQty.update((q) => q + 1);
              resolve();
            };
          }),
      );
      type('coca');
      (selection as unknown as { lastLoadedQuery: string }).lastLoadedQuery = 'coca';
      selection.onSearchEnter();

      // Enter #2 before the quantity went up (the add awaits the add-ons lookup).
      expect(pressEnter(input).defaultPrevented).toBeFalse();
      selection.onSearchEnter();
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);
      expect(pos.onCheckout).not.toHaveBeenCalled();

      finishAdd();
      await Promise.resolve();
      TestBed.tick();
      // Once the add landed, the same text is consumed: Enter opens the charge.
      pressEnter(input);
      expect(pos.onCheckout).toHaveBeenCalledTimes(1);
      selection.onSearchEnter();
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);
    });

    it('clic en tarjeta: el foco vuelve al buscador y Enter abre el cobro (no suma otra unidad)', () => {
      spyOn(window, 'matchMedia').and.returnValue({ matches: true } as MediaQueryList);

      selection.onProductCardClick(PRODUCT);
      TestBed.tick();

      expect(selection.focusSearch).toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      pressEnter(document.activeElement!);
      expect(pos.onCheckout).toHaveBeenCalledTimes(1);
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);
    });

    it('clic en tarjeta tras filtrar por texto: ese texto queda consumido y Enter abre el cobro', () => {
      spyOn(window, 'matchMedia').and.returnValue({ matches: true } as MediaQueryList);
      type('co');

      selection.onProductCardClick(PRODUCT);
      TestBed.tick();

      pressEnter(input);
      expect(pos.onCheckout).toHaveBeenCalledTimes(1);
    });

    it('en tablet táctil el clic no enfoca el buscador (no abre el teclado virtual)', () => {
      spyOn(window, 'matchMedia').and.returnValue({ matches: false } as MediaQueryList);
      selection.onProductCardClick(PRODUCT);
      expect(selection.focusSearch).not.toHaveBeenCalled();
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);
    });

    it('escaneo: con el nombre del producto en el buscador, Enter abre el cobro y no lo vuelve a agregar', () => {
      // showScannedProduct leaves the product name in the box, then the add lands.
      type(PRODUCT.name);
      cartQty.set(1);
      TestBed.tick();

      pressEnter(input);
      expect(pos.onCheckout).toHaveBeenCalledTimes(1);
      selection.onSearchEnter();
      expect(selection.onAddToCart).not.toHaveBeenCalled();
    });

    it('texto nuevo tras agregar: Enter vuelve a ser la búsqueda (agrega), no el cobro', () => {
      type('coca');
      cartQty.set(1);
      TestBed.tick();

      type('pan');
      const event = pressEnter(input);
      expect(pos.onCheckout).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBeFalse();
    });

    it('tras cerrar la venta (carrito en 0), un Enter de más con el mismo texto no agrega ni abre el cobro', async () => {
      type('coca');
      (selection as unknown as { lastLoadedQuery: string }).lastLoadedQuery = 'coca';
      selection.onSearchEnter(); // agrega
      await Promise.resolve();
      TestBed.tick();
      expect(pressEnter(input).defaultPrevented).toBeTrue(); // Enter 1: abre el cobro
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);

      // Enter 2 y 3 cobran en el modal: la venta cierra y el carrito queda vacío.
      cartQty.set(0);
      TestBed.tick();

      // El buscador conserva «coca» con el foco: el Enter de más no hace nada.
      input.focus();
      const extra = pressEnter(input);
      selection.onSearchEnter();
      expect(extra.defaultPrevented).toBeFalse();
      expect(pos.onCheckout).toHaveBeenCalledTimes(1);
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);
    });

    it('tras vaciar el carrito, escribir otro texto vuelve a agregar con Enter', () => {
      type('coca');
      cartQty.set(1);
      TestBed.tick();
      cartQty.set(0);
      TestBed.tick();
      expect(consumed.blocks('coca')).toBeTrue();

      type('pan');
      (selection as unknown as { lastLoadedQuery: string }).lastLoadedQuery = 'pan';
      selection.onSearchEnter();
      expect(selection.onAddToCart).toHaveBeenCalledTimes(1);
    });
  });

  describe('compuertas', () => {
    it('con productos y nada enfocado, Enter abre el cobro una vez y consume la tecla', () => {
      cartQty.set(1);
      const event = pressEnter(document.body);
      expect(pos.onCheckout).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBeTrue();
    });

    it('no abre con el carrito vacío, un modal abierto, la tecla sostenida o con modificadores', () => {
      const cases: Array<[() => void, KeyboardEventInit]> = [
        [() => cartQty.set(0), {}],
        [() => { cartQty.set(1); modes.modal = true; }, {}],
        [() => { cartQty.set(1); modes.modal = false; }, { repeat: true }],
        [() => cartQty.set(1), { ctrlKey: true }],
      ];
      for (const [arrange, init] of cases) {
        arrange();
        const event = pressEnter(document.body, init);
        expect(event.defaultPrevented).toBeFalse();
      }
      expect(pos.onCheckout).not.toHaveBeenCalled();
    });

    it('en modo Cotización no abre el cobro (el carrito solo ofrece «Crear Cotización»)', () => {
      cartQty.set(1);
      modes.quotation = true;
      const event = pressEnter(document.body);
      expect(pos.onCheckout).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBeFalse();
    });

    it('en modo Plan Separé no abre el cobro (el carrito solo ofrece «Crear Plan Separé»)', () => {
      cartQty.set(1);
      modes.layaway = true;
      pressEnter(document.body);
      expect(pos.onCheckout).not.toHaveBeenCalled();
    });

    it('mientras se está cobrando no vuelve a abrir el cobro', () => {
      cartQty.set(1);
      modes.charging = true;
      pressEnter(document.body);
      expect(pos.onCheckout).not.toHaveBeenCalled();
    });

    it('un botón o una tarjeta enfocada conserva su Enter', () => {
      cartQty.set(1);
      const button = document.createElement('button');
      const card = document.createElement('article');
      card.tabIndex = 0;
      document.body.append(button, card);
      pressEnter(button);
      pressEnter(card);
      button.remove();
      card.remove();
      expect(pos.onCheckout).not.toHaveBeenCalled();
    });
  });
});

/**
 * QUI-1325 — con el selector de adiciones abierto y el foco en `body`, ni el
 * type-to-search ni el Enter de cobro deben actuar sobre el POS de detrás.
 * Usa el `hasAnyModalOpen` real.
 */
describe('POS con el selector de adiciones abierto (QUI-1325)', () => {
  const SHELL_FLAGS = [
    'showCartModal',
    'customItemModalOpen',
    'showCustomerModal',
    'showCheckoutModal',
    'showOrderConfirmation',
    'showSessionOpenModal',
    'showSessionCloseModal',
    'showAISummaryModal',
    'showCashMovementModal',
    'showSessionDetailModal',
    'showScheduleModal',
    'showReservationModal',
    'showLayawayConfigModal',
    'kitchenConfirmOpen',
    'chargeModalOpen',
    'loading',
    'isQuotationMode',
    'isLayawayMode',
    'isCharging',
  ];

  const setup = () => {
    const optionSelector = signal<unknown>(null);
    const focusSearch = jasmine.createSpy('focusSearch');
    const onCheckout = jasmine.createSpy('onCheckout');
    const catalog = (selector: () => unknown, visible: boolean) => ({
      optionSelector: selector,
      isVisible: () => visible,
      consumedQuery: () => null,
      focusSearch,
    });
    const pos = Object.create(PosComponent.prototype) as {
      hasAnyModalOpen(): boolean;
      onWindowKeydown(event: KeyboardEvent): void;
    };
    Object.assign(pos, {
      ...Object.fromEntries(SHELL_FLAGS.map((flag) => [flag, () => false])),
      cartState: () => ({ items: [{}] }),
      tableLayout: () => false,
      productSelectionList: () => [
        catalog(() => null, false),
        catalog(optionSelector, true),
      ],
      onCheckout,
    });
    const press = (key: string): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key, cancelable: true });
      Object.defineProperty(event, 'target', { value: document.body });
      pos.onWindowKeydown(event);
      return event;
    };
    (document.activeElement as HTMLElement | null)?.blur();
    return { pos, optionSelector, focusSearch, onCheckout, press };
  };

  it('hasAnyModalOpen reconoce el selector abierto y cerrado', () => {
    const { pos, optionSelector } = setup();
    expect(pos.hasAnyModalOpen()).toBeFalse();
    optionSelector.set({ groups: [] });
    expect(pos.hasAnyModalOpen()).toBeTrue();
    optionSelector.set(null);
    expect(pos.hasAnyModalOpen()).toBeFalse();
  });

  it('abierto: escribir no busca en el catálogo y Enter no abre el cobro', () => {
    const { optionSelector, focusSearch, onCheckout, press } = setup();
    optionSelector.set({ groups: [] });
    expect(press('q').defaultPrevented).toBeFalse();
    expect(press('Enter').defaultPrevented).toBeFalse();
    expect(focusSearch).not.toHaveBeenCalled();
    expect(onCheckout).not.toHaveBeenCalled();
  });

  it('cerrado: ambos atajos siguen funcionando', () => {
    const { focusSearch, onCheckout, press } = setup();
    press('q');
    press('Enter');
    expect(focusSearch).toHaveBeenCalledOnceWith('q');
    expect(onCheckout).toHaveBeenCalledTimes(1);
  });

  it('QUI-1224 — en la tabla, F9 llega a la orden mientras se guarda un precio, no con otra carga o ventana', () => {
    const { pos, optionSelector, press } = setup();
    const saving = signal(true);
    const handleShortcut = jasmine.createSpy('handleShortcut').and.returnValue(true);
    Object.assign(pos, {
      tableLayout: () => true,
      loading: () => true,
      cartService: { loading: saving },
      documentView: () => ({ handleShortcut }),
    });
    press('F9');
    expect(handleShortcut).toHaveBeenCalledTimes(1);
    press('F8');
    optionSelector.set({ groups: [] });
    press('F9');
    optionSelector.set(null);
    saving.set(false);
    press('F9');
    expect(handleShortcut).toHaveBeenCalledTimes(1);
  });

  it('QUI-1224 — en la tabla, Enter llega a la orden mientras se guarda una línea, no con otra carga o ventana', () => {
    const { pos, optionSelector, onCheckout, press } = setup();
    const saving = signal(true);
    const proceedToPayment = jasmine.createSpy('proceedToPayment');
    Object.assign(pos, {
      tableLayout: () => true,
      loading: () => true,
      cartService: { loading: saving },
      documentView: () => ({ proceedToPayment }),
    });
    expect(press('Enter').defaultPrevented).toBeTrue();
    expect(proceedToPayment).toHaveBeenCalledTimes(1);
    optionSelector.set({ groups: [] });
    press('Enter');
    optionSelector.set(null);
    saving.set(false);
    press('Enter');
    expect(proceedToPayment).toHaveBeenCalledTimes(1);
    expect(onCheckout).not.toHaveBeenCalled();
  });
});

describe('trackConsumedSearch', () => {
  it('no marca nada con la cantidad inicial del carrito (carrito restaurado)', () => {
    const qty = signal(3);
    const text = signal('coca');
    const consumed = TestBed.runInInjectionContext(() =>
      trackConsumedSearch(qty, text),
    );
    TestBed.tick();
    expect(consumed()).toBeNull();
  });

  it('un alta en curso bloquea su texto; si no agregó nada, lo libera', () => {
    const qty = signal(1);
    const text = signal('coca');
    const consumed = TestBed.runInInjectionContext(() =>
      trackConsumedSearch(qty, text),
    );
    TestBed.tick();

    consumed.beginAdd('coca');
    expect(consumed.blocks('coca')).toBeTrue();
    expect(consumed.blocks('pepsi')).toBeFalse();
    consumed.endAdd(); // the add opened a picker: nothing added yet
    expect(consumed.blocks('coca')).toBeFalse();

    consumed.beginAdd('coca');
    qty.set(2);
    consumed.endAdd();
    expect(consumed.blocks('coca')).toBeTrue();
    TestBed.tick();
    expect(consumed()).toBe('coca');
    expect(consumed.blocks('coca')).toBeTrue();
  });
});
