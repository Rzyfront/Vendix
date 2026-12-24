import { Component, forwardRef, input, output, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { By } from '@angular/platform-browser';

import {
  AccountMappingsFormComponent,
  MappingKeyDef,
  MappingRowNote,
} from './account-mappings-form.component';
import { AccountSelectComponent } from '../../account-select/account-select.component';
import { ButtonComponent } from '../../button/button.component';
import { IconComponent } from '../../icon/icon.component';

@Component({
  selector: 'app-account-select',
  standalone: true,
  template: '',
  providers: [
    { provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => AccountSelectStub), multi: true },
  ],
})
class AccountSelectStub implements ControlValueAccessor {
  readonly scope = input('store');
  readonly storeId = input<number | null>(null);
  readonly allowedPrefixes = input<readonly string[]>([]);
  readonly clearable = input(true);
  readonly placeholder = input('');
  isDisabled = false;
  writeValue(): void {}
  registerOnChange(): void {}
  registerOnTouched(): void {}
  setDisabledState(d: boolean): void {
    this.isDisabled = d;
  }
}

@Component({ selector: 'app-button', standalone: true, template: '<ng-content></ng-content>' })
class ButtonStub {
  readonly variant = input('primary');
  readonly size = input('md');
  readonly disabled = input(false);
  readonly clicked = output<void>();
}

@Component({ selector: 'app-icon', standalone: true, template: '' })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
}

describe('AccountMappingsFormComponent — grupos, filtro y solo lectura (r15 H11, r14 H14)', () => {
  let fixture: ComponentFixture<AccountMappingsFormComponent>;

  const keys: MappingKeyDef[] = [
    { key: 'invoice.validated.revenue', label: 'Factura validada · Ingresos' },
    { key: 'invoice.validated.accounts_receivable', label: 'Factura validada · Cuentas por cobrar' },
    { key: 'payment.received.accounts_receivable', label: 'Pago recibido · Cuentas por cobrar' },
    { key: 'unknown.concept.x', label: 'Concepto sin flujo' },
  ];
  const notes: Record<string, MappingRowNote> = {
    'payment.received.accounts_receivable': { tone: 'warning', text: 'Requiere tu elección: falta la cuenta.' },
    'invoice.validated.revenue': { tone: 'success', text: 'Cuenta del sistema' },
  };

  function setup(inputs: { disabled?: boolean; rowNotes?: Record<string, MappingRowNote> } = {}) {
    TestBed.configureTestingModule({
      imports: [AccountMappingsFormComponent],
      providers: [provideZonelessChangeDetection()],
    }).overrideComponent(AccountMappingsFormComponent, {
      remove: { imports: [AccountSelectComponent, ButtonComponent, IconComponent] },
      add: { imports: [AccountSelectStub, ButtonStub, IconStub] },
    });
    fixture = TestBed.createComponent(AccountMappingsFormComponent);
    fixture.componentRef.setInput('mappingKeys', keys);
    fixture.componentRef.setInput('rowNotes', inputs.rowNotes ?? notes);
    fixture.componentRef.setInput('disabled', inputs.disabled ?? false);
    fixture.detectChanges();
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;
  const headers = () =>
    Array.from(el().querySelectorAll('[data-group-header]')).map((h) => h.getAttribute('data-group-header'));
  const rowLabels = () =>
    Array.from(el().querySelectorAll('[data-row-label]')).map((l) => l.textContent?.trim());

  /** Botón del `app-toggle` real (sin stub) del filtro. */
  const filterToggle = () =>
    el().querySelector<HTMLButtonElement>('[data-only-pending] app-toggle button')!;

  it('agrupa los conceptos con MAPPING_GROUP_DEFINITIONS y deja los sin flujo en «Otros»', () => {
    setup();
    expect(headers()).toEqual(['invoicing', 'payments', 'other']);
    expect(el().textContent).toContain('Facturación');
    expect(el().textContent).toContain('Pagos');
    expect(rowLabels().length).toBe(4);
  });

  it('«Solo las que requieren elección» deja solo los conceptos pendientes y oculta los grupos vacíos', () => {
    setup();
    const toggle = filterToggle();
    expect(el().querySelector('input[type="checkbox"]')).toBeNull();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Solo las que requieren elección (1)');
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(rowLabels()).toEqual(['Pago recibido · Cuentas por cobrar']);
    expect(headers()).toEqual(['payments']);
    toggle.click();
    fixture.detectChanges();
    expect(rowLabels().length).toBe(4);
  });

  it('QUI-1240: pulsar el texto del filtro también lo enciende y lo apaga', () => {
    setup();
    const text = el().querySelector<HTMLElement>('[data-only-pending] > span')!;
    text.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.onlyPending()).toBeTrue();
    expect(filterToggle().getAttribute('aria-pressed')).toBe('true');
    text.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.onlyPending()).toBeFalse();
    expect(rowLabels().length).toBe(4);
  });

  it('con el filtro activo y nada pendiente muestra un aviso en vez de una lista vacía', () => {
    setup({ rowNotes: {} });
    filterToggle().click();
    fixture.detectChanges();
    expect(rowLabels()).toEqual([]);
    expect(el().textContent).toContain('Ningún concepto requiere tu elección');
  });

  it('r14 H14: «Quitar» queda oculto (clearable=false) en todas las filas', () => {
    setup();
    const selects = fixture.debugElement.queryAll(By.directive(AccountSelectStub));
    expect(selects.length).toBe(4);
    for (const s of selects) expect((s.componentInstance as AccountSelectStub).clearable()).toBeFalse();
  });

  it('r14 H14: en solo lectura el reinicio y los selectores están deshabilitados; editable, el reinicio está activo', () => {
    setup({ disabled: true });
    const button = fixture.debugElement.query(By.directive(ButtonStub)).componentInstance as ButtonStub;
    expect(button.disabled()).toBeTrue();
    const selects = fixture.debugElement.queryAll(By.directive(AccountSelectStub));
    for (const s of selects) expect((s.componentInstance as AccountSelectStub).isDisabled).toBeTrue();
    TestBed.resetTestingModule();
    setup({ disabled: false });
    const editable = fixture.debugElement.query(By.directive(ButtonStub)).componentInstance as ButtonStub;
    expect(editable.disabled()).toBeFalse();
  });

  /** QUI-1247 — la fila que se está editando no desaparece del filtro. */
  describe('QUI-1247: filas congeladas con el filtro activo', () => {
    const PENDING = 'Pago recibido · Cuentas por cobrar';
    const chosen: Record<string, MappingRowNote> = {
      ...notes,
      'payment.received.accounts_receivable': { tone: 'info', text: 'Cambio sin guardar', pending: true },
    };
    const toggle = () => {
      filterToggle().click();
      fixture.detectChanges();
    };
    const pickAccount = () => {
      fixture.componentRef.setInput('rowNotes', chosen);
      fixture.detectChanges();
    };

    it('al elegir cuenta la fila sigue a la vista y el contador baja', () => {
      setup();
      toggle();
      pickAccount();
      expect(rowLabels()).toEqual([PENDING]);
      expect(el().textContent).toContain('Cambio sin guardar');
      expect(fixture.componentInstance.pendingCount()).toBe(0);
    });

    it('al apagar y volver a encender el filtro se recalcula', () => {
      setup();
      toggle();
      pickAccount();
      toggle();
      expect(rowLabels().length).toBe(4);
      toggle();
      expect(rowLabels()).toEqual([]);
    });

    it('al recargar los datos se recalcula con el filtro encendido', () => {
      setup();
      toggle();
      pickAccount();
      fixture.componentRef.setInput('rowNotes', {
        'invoice.validated.revenue': { tone: 'error', text: 'La cuenta está inactiva.' },
      });
      fixture.componentRef.setInput('initialValue', { mappings: {} });
      fixture.detectChanges();
      expect(rowLabels()).toEqual(['Factura validada · Ingresos']);
    });
  });
});
