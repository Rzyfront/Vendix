import { PosComponent } from './pos.component';

describe('POS Enter abre el cobro (R7 · Enter 1)', () => {
  /** Private surface the shortcut touches, exercised on the real prototype. */
  type ShortcutHost = {
    handleCheckoutShortcut(event: KeyboardEvent): void;
    onCheckout: jasmine.Spy;
  };
  const harness = (opts: { items?: number; modal?: boolean } = {}): ShortcutHost => {
    const component = Object.create(PosComponent.prototype) as ShortcutHost;
    const items = Array.from({ length: opts.items ?? 1 }, () => ({}));
    Object.assign(component, {
      cartState: () => ({ items }),
      hasAnyModalOpen: () => opts.modal ?? false,
      onCheckout: jasmine.createSpy('onCheckout'),
    });
    return component;
  };
  const enter = (init: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...init });
    Object.defineProperty(event, 'target', { value: target });
    return event;
  };

  it('con productos y sin modales, Enter abre el cobro una vez y consume la tecla', () => {
    const component = harness();
    const event = enter();
    component.handleCheckoutShortcut(event);
    expect(component.onCheckout).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBeTrue();
  });

  it('no abre con el carrito vacío, un modal abierto, la tecla sostenida o con modificadores', () => {
    for (const [component, event] of [
      [harness({ items: 0 }), enter()],
      [harness({ modal: true }), enter()],
      [harness(), enter({ repeat: true })],
      [harness(), enter({ ctrlKey: true })],
    ] as const) {
      component.handleCheckoutShortcut(event);
      expect(component.onCheckout).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBeFalse();
    }
  });

  it('un botón enfocado conserva su Enter', () => {
    const component = harness();
    const button = document.createElement('button');
    component.handleCheckoutShortcut(enter({}, button));
    expect(component.onCheckout).not.toHaveBeenCalled();
  });
});
