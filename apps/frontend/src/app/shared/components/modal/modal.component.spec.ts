import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ModalComponent } from './modal.component';

@Component({
  standalone: true,
  imports: [ModalComponent],
  template: `
    <app-modal [(isOpen)]="parentOpen" [dialog]="true" title="Checkout">
      <button id="checkout-action" type="button">Cobrar</button>
    </app-modal>
    <app-modal [(isOpen)]="childOpen" [dialog]="true" title="Cliente">
      <button id="customer-action" type="button">Buscar cliente</button>
    </app-modal>
  `,
})
class NestedModalsHost {
  readonly parentOpen = signal(true);
  readonly childOpen = signal(true);
}

describe('ModalComponent nested keyboard ownership', () => {
  let fixture: ComponentFixture<NestedModalsHost>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [NestedModalsHost] }).compileComponents();
    fixture = TestBed.createComponent(NestedModalsHost);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  afterEach(() => fixture.destroy());

  it('Escape closes only the topmost customer modal and preserves checkout', async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    expect(fixture.componentInstance.childOpen()).toBeFalse();
    expect(fixture.componentInstance.parentOpen()).toBeTrue();
    expect(document.body.style.overflow).toBe('hidden');
    const remainingWrapper = document.querySelector('[data-vendix-modal-wrapper]');
    expect(remainingWrapper?.contains(document.activeElement)).toBeTrue();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.parentOpen()).toBeFalse();
    expect(document.body.style.overflow).toBe('');
  });

  it('focus and Tab stay inside the topmost dialog', async () => {
    const wrappers = document.querySelectorAll('[data-vendix-modal-wrapper]');
    const customerWrapper = wrappers[wrappers.length - 1];
    expect(customerWrapper.contains(document.activeElement)).toBeTrue();

    (document.getElementById('checkout-action') as HTMLButtonElement).focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(customerWrapper.contains(document.activeElement)).toBeTrue();
  });
});

@Component({
  standalone: true,
  imports: [ModalComponent],
  template: `
    <app-modal [(isOpen)]="open" title="Producto">
      <input id="product-name" type="text" />
    </app-modal>
  `,
})
class DefaultModalHost {
  readonly open = signal(true);
}

describe('ModalComponent default dialog (QUI-746)', () => {
  let fixture: ComponentFixture<DefaultModalHost>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [DefaultModalHost] }).compileComponents();
    fixture = TestBed.createComponent(DefaultModalHost);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  afterEach(() => fixture.destroy());

  it('exposes role="dialog" without opting in and focuses the container, not the first input', () => {
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(dialog);
    expect(document.activeElement?.id).not.toBe('product-name');
  });
});

@Component({
  standalone: true,
  imports: [ModalComponent],
  template: `
    <app-modal [(isOpen)]="open" [dialog]="true" title="Mesa" [escapeSuspended]="suspended()">
      <button type="button">Agregar</button>
    </app-modal>
  `,
})
class SuspendEscapeHost {
  readonly open = signal(true);
  readonly suspended = signal(false);
}

@Component({
  standalone: true,
  imports: [ModalComponent],
  template: `
    <app-modal [(isOpen)]="open" [dialog]="true" title="Remisiones" [closeOnEscape]="false">
      <button type="button">Generar</button>
    </app-modal>
  `,
})
class FixedNoEscapeHost {
  readonly open = signal(true);
}

const pressEscape = async (fixture: ComponentFixture<unknown>): Promise<void> => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  fixture.detectChanges();
  await fixture.whenStable();
};

describe('ModalComponent escapeSuspended (solo quien lo enciende)', () => {
  let fixture: ComponentFixture<SuspendEscapeHost>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [SuspendEscapeHost] }).compileComponents();
    fixture = TestBed.createComponent(SuspendEscapeHost);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  afterEach(() => fixture.destroy());

  it('se lee al pulsar: no cierra mientras el padre tiene algo encima, y vuelve a cerrar después', async () => {
    fixture.componentInstance.suspended.set(true);
    fixture.detectChanges();
    await pressEscape(fixture);
    expect(fixture.componentInstance.open()).toBeTrue();

    fixture.componentInstance.suspended.set(false);
    fixture.detectChanges();
    await pressEscape(fixture);
    expect(fixture.componentInstance.open()).toBeFalse();
  });
});

describe('ModalComponent Escape en los demás modales (sin cambios)', () => {
  it('un modal por defecto sigue cerrándose con Escape', async () => {
    await TestBed.configureTestingModule({ imports: [DefaultModalHost] }).compileComponents();
    const fixture = TestBed.createComponent(DefaultModalHost);
    fixture.detectChanges();
    await fixture.whenStable();
    await pressEscape(fixture);
    expect(fixture.componentInstance.open()).toBeFalse();
    fixture.destroy();
  });

  it('[closeOnEscape]="false" fijo se comporta como antes de este cambio (se lee al construir)', async () => {
    // Comportamiento heredado, fuera del alcance de la mesa: el input se lee
    // en el constructor, cuando aún vale su default. Este caso fija que el
    // arreglo de la mesa no lo altera.
    await TestBed.configureTestingModule({ imports: [FixedNoEscapeHost] }).compileComponents();
    const fixture = TestBed.createComponent(FixedNoEscapeHost);
    fixture.detectChanges();
    await fixture.whenStable();
    await pressEscape(fixture);
    expect(fixture.componentInstance.open()).toBeFalse();
    fixture.destroy();
  });
});
