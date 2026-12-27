import { ComponentFixture, TestBed } from '@angular/core/testing';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { SerialNumbersService } from '../../../../serial-numbers/services/serial-numbers.service';
import { PopCheckoutShellComponent } from './pop-checkout-shell.component';

/**
 * «Crear + Recibir» pide los números de serie en el paso Recepción, con la
 * misma captura del detalle, antes de crear la orden.
 */
describe('PopCheckoutShellComponent — números de serie antes de confirmar', () => {
  let fixture: ComponentFixture<PopCheckoutShellComponent>;
  let shell: any;
  let root: HTMLElement;
  let confirmed: jasmine.Spy;

  const previewItem = (product_id: number, requires_serial_numbers: boolean) => ({
    product_id,
    product_variant_id: null,
    product_name: `P${product_id}`,
    global_stock: 0,
    global_cost_per_unit: 0,
    new_stock: 3,
    new_cost_per_unit: 10,
    incoming_quantity: 3,
    incoming_cost: 30,
    current_base_price: 20,
    current_profit_margin: 100,
    resulting_margin: 100,
    is_reactivation: false,
    requires_serial_numbers,
  });

  const preview = (...items: unknown[]) => ({ costing_method: 'cpp', items });

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [PopCheckoutShellComponent],
      providers: [
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            currencySymbol: () => '$',
            currencyPosition: () => 'before',
            currentCurrency: () => ({ format_style: 'comma_dot', decimal_places: 0 }),
            format: (n: number) => `$${Number(n ?? 0)}`,
            loadCurrency: () => undefined,
          },
        },
        {
          provide: StoreSettingsFacade,
          useValue: { settings: () => ({ general: { timezone: 'America/Bogota' } }) },
        },
        { provide: SerialNumbersService, useValue: {} },
        { provide: ToastService, useValue: { warning: () => undefined } },
      ],
    });
    fixture = TestBed.createComponent(PopCheckoutShellComponent);
    shell = fixture.componentInstance;
    root = fixture.nativeElement as HTMLElement;
    confirmed = jasmine.createSpy('confirmed');
    shell.confirmed.subscribe(confirmed);
    fixture.componentRef.setInput('actionType', 'create-receive');
    fixture.componentRef.setInput('cartState', {
      items: [
        { id: 'a', product: { id: 7, name: 'Celular' }, quantity: 3, unit_cost: 10, subtotal: 30, tax_amount: 0, total: 30 },
        { id: 'b', product: { id: 8, name: 'Funda' }, quantity: 5, unit_cost: 1, subtotal: 5, tax_amount: 0, total: 5 },
      ],
      summary: { subtotal: 35, tax_amount: 0, total: 35 },
    });
  });

  async function openAtReceive(costPreview: unknown): Promise<void> {
    fixture.componentRef.setInput('costPreview', costPreview);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
    shell.goToStep(1);
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('no deja pasar de Recepción sin los seriales: dice cuántos faltan y abre la captura', async () => {
    await openAtReceive(preview(previewItem(7, true), previewItem(8, false)));

    shell.attemptNextStep();
    await settle();

    expect(shell.currentStepKey()).toBe('recepcion');
    expect(root.querySelector('.serial-error')?.textContent).toContain(
      'Faltan números de serie: 3 de «Celular».',
    );
    const section = root.querySelector('[data-testid="pop-receive-serials"]')?.textContent ?? '';
    expect(section).toContain('0/3 seriales');
    expect(section).not.toContain('Funda');
    expect(root.querySelector('app-serial-bulk-load-modal textarea')).not.toBeNull();
  });

  it('con todos capturados avanza y los entrega al confirmar', async () => {
    const emitted: Map<string, string[]>[] = [];
    shell.receiptSerialsChange?.subscribe((m: Map<string, string[]>) => emitted.push(m));
    await openAtReceive(preview(previewItem(7, true), previewItem(8, false)));

    shell.attemptNextStep();
    shell.onSerialsCollected?.(['S1', 'S2', 'S3'].map((serial_number) => ({ serial_number })));
    await settle();
    expect(root.querySelector('.serial-count')?.textContent).toContain('3/3 seriales');
    expect(root.querySelector('app-serial-bulk-load-modal')).toBeNull();

    shell.attemptNextStep();
    await settle();
    expect(shell.currentStepKey()).toBe('confirmacion');
    shell.onConfirm();
    expect(emitted[0].get('7-0')).toEqual(['S1', 'S2', 'S3']);
    expect(confirmed).toHaveBeenCalledTimes(1);
  });

  it('si la vista previa llega tarde, Confirmar espera y luego vuelve a pedirlos', async () => {
    fixture.componentRef.setInput('loadingCostPreview', true);
    await openAtReceive(null);
    shell.attemptNextStep();
    await settle();
    expect(shell.currentStepKey()).toBe('confirmacion');
    expect(shell.confirmDisabled()).toBeTrue();

    fixture.componentRef.setInput('costPreview', preview(previewItem(7, true)));
    fixture.componentRef.setInput('loadingCostPreview', false);
    await settle();
    shell.onConfirm();

    expect(confirmed).not.toHaveBeenCalled();
    expect(shell.currentStepKey()).toBe('recepcion');
  });

  it('sin productos con serial no aparece nada y avanza igual que antes', async () => {
    await openAtReceive(preview(previewItem(7, false), previewItem(8, false)));
    expect(root.querySelector('[data-testid="pop-receive-serials"]')).toBeNull();
    shell.attemptNextStep();
    await settle();
    expect(shell.currentStepKey()).toBe('confirmacion');
    shell.onConfirm();
    expect(confirmed).toHaveBeenCalledTimes(1);
  });

  it('crear sin recibir no pide seriales', async () => {
    await openAtReceive(preview(previewItem(7, true)));
    (root.querySelector('.recv-checkbox') as HTMLInputElement).click();
    await settle();
    shell.attemptNextStep();
    expect(shell.currentStepKey()).toBe('confirmacion');
  });
});
