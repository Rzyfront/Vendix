import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { LayawayConfigModalComponent, LayawayConfigResult } from './layaway-config-modal.component';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';

/** QUI-1498: con abono inicial, el medio de pago es obligatorio y se dice qué falta. */
describe('LayawayConfigModalComponent — medio de pago del abono inicial', () => {
  let fixture: ComponentFixture<LayawayConfigModalComponent>;
  let component: LayawayConfigModalComponent;
  let saved: LayawayConfigResult[];

  const row = (id: number, type: string, state = 'enabled') => ({
    id, state, display_name: null, system_payment_method: { type, display_name: type },
  });

  async function build(response = of([
    row(1, 'cash'), row(2, 'bank_transfer'), row(3, 'card', 'disabled'), row(4, 'wallet'),
  ] as unknown)) {
    await TestBed.configureTestingModule({
      imports: [LayawayConfigModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PaymentMethodsService, useValue: { getStorePaymentMethods: () => response } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(LayawayConfigModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('cartItems', []);
    fixture.componentRef.setInput('cartTotal', 200000);
    fixture.componentRef.setInput('customer', { name: 'Ana Prueba' });
    saved = [];
    component.save.subscribe((config) => saved.push(config));
    await fixture.whenStable();
  }

  const hint = () => document.querySelector('[data-testid="down-payment-method-hint"]')?.textContent?.trim();
  const methods = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.lw-method'));

  it('sin medio no guarda y dice qué falta; al elegirlo, guarda con él', async () => {
    await build();
    expect(hint()).toBeUndefined();

    component.down_payment_amount.set(50000);
    await fixture.whenStable();
    expect(hint()).toBe('Falta el medio de pago: elige cómo entró el dinero.');
    // Ni los apagados ni los que no se reciben en el mostrador.
    expect(methods().map((b) => b.textContent!.trim())).toEqual(['cash', 'bank_transfer']);
    component.onSave();
    expect(saved).toEqual([]);

    methods()[1].click();
    await fixture.whenStable();
    expect(hint()).toBeUndefined();
    component.onSave();
    expect(saved[0]).toEqual(
      jasmine.objectContaining({ down_payment_amount: 50000, down_payment_method_id: 2 }),
    );
  });

  it('mientras se crea no se puede cerrar: el separado se guarda igual', async () => {
    await build();
    const closed = jasmine.createSpy('close');
    component.close.subscribe(closed);
    const press = () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Cerrar modal"]')!.click();

    fixture.componentRef.setInput('isSaving', true);
    await fixture.whenStable();
    press();
    expect(closed).not.toHaveBeenCalled();

    fixture.componentRef.setInput('isSaving', false);
    await fixture.whenStable();
    press();
    expect(closed).toHaveBeenCalled();
  });

  it('sin abono inicial no pide medio de pago', async () => {
    await build();
    component.onSave();
    expect(saved[0].down_payment_amount).toBe(0);
    expect(saved[0].down_payment_method_id).toBeUndefined();
  });

  it('si los medios no cargan, lo dice', async () => {
    await build(throwError(() => new Error('sin red')));
    component.down_payment_amount.set(50000);
    await fixture.whenStable();
    expect(hint()).toContain('No pudimos cargar los medios de pago');
    expect(component.isValid()).toBeFalse();
  });
});
