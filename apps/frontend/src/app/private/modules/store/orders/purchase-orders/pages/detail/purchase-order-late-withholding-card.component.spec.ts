import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { PurchaseOrderLateWithholdingCardComponent } from './purchase-order-late-withholding-card.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../../shared/components/index';
import { WithholdingTaxService } from '../../../../withholding-tax/services/withholding-tax.service';
import type { LateWithholding } from '../../../../withholding-tax/interfaces/withholding.interface';

/** R9 · DT-76 — tarjeta «Retención pendiente» del detalle de la compra. */
describe('PurchaseOrderLateWithholdingCardComponent (R9 · DT-76)', () => {
  let fixture: ComponentFixture<PurchaseOrderLateWithholdingCardComponent>;
  let service: jasmine.SpyObj<WithholdingTaxService>;
  let toast: jasmine.SpyObj<ToastService>;

  const late = (overrides: Partial<LateWithholding> = {}): LateWithholding => ({
    id: 1,
    purchase_order_id: 100,
    purchase_order_number: 'OC-100',
    supplier_name: 'Proveedor SAS',
    year: 2027,
    base_amount: 1000000,
    reason: 'uvt_missing',
    status: 'pending',
    estimated_amount: 25000,
    purchase_balance: 0,
    actions_available: ['defer', 'absorb', 'not_applicable'],
    withholding_amount: null,
    resolution_note: null,
    resolved_at: null,
    created_at: '2027-02-04T00:00:00.000Z',
    ...overrides,
  });

  const render = async (rows: LateWithholding[]) => {
    service.getLateWithholdings.and.returnValue(of(rows));
    fixture.componentRef.setInput('purchaseOrderId', 100);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  const click = (el: HTMLElement, testId: string) => {
    const host = el.querySelector(`[data-testid="${testId}"]`) as HTMLElement;
    (host.querySelector('button') ?? host).click();
  };

  beforeEach(() => {
    service = jasmine.createSpyObj('WithholdingTaxService', [
      'getLateWithholdings',
      'resolveLateWithholding',
    ]);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [PurchaseOrderLateWithholdingCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: WithholdingTaxService, useValue: service },
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    fixture = TestBed.createComponent(PurchaseOrderLateWithholdingCardComponent);
  });

  it('no se muestra si la compra no tiene retención tardía o no hay permiso', async () => {
    const el = await render([]);
    expect(el.textContent).not.toContain('Retención pendiente');

    service.getLateWithholdings.and.returnValue(throwError(() => new Error('403')));
    fixture.componentRef.setInput('version', {});
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('[data-testid="po-late-withholding"]')).toBeNull();
  });

  it('compra ya pagada: muestra el monto y las tres salidas del contador, sin ids', async () => {
    const el = await render([late()]);

    expect(service.getLateWithholdings).toHaveBeenCalledWith(100);
    expect(el.textContent).toContain('Retención pendiente');
    expect(el.querySelector('[data-testid="po-late-withholding-amount"]')?.textContent).toContain('$25000');
    expect(el.textContent).toContain('La compra ya está pagada. Elige qué hacer con esta retención.');
    expect(el.textContent).toContain('Descontar del próximo pago');
    expect(el.textContent).toContain('Asumirla como gasto');
    expect(el.textContent).toContain('Marcar «no aplica»');
    expect(el.textContent).not.toContain('uvt_missing');
  });

  it('con saldo: avisa que se descuenta sola y no ofrece acciones', async () => {
    const el = await render([late({ purchase_balance: 500000, actions_available: [] })]);

    expect(el.textContent).toContain('se descontará sola en el próximo pago');
    expect(el.querySelector('[data-testid="po-late-withholding-absorb"]')).toBeNull();
  });

  it('«no aplica» pide el motivo antes de guardar y lo envía', async () => {
    const el = await render([late()]);
    service.resolveLateWithholding.and.returnValue(
      of(late({ status: 'not_applicable', actions_available: [], resolution_note: 'Autorretenedor' })),
    );

    click(el, 'po-late-withholding-not_applicable');
    fixture.detectChanges();
    const textarea = el.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(service.resolveLateWithholding).not.toHaveBeenCalled();

    textarea.value = 'Autorretenedor';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const save = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Guardar «no aplica»'),
    ) as HTMLButtonElement;
    save.click();
    fixture.detectChanges();

    expect(service.resolveLateWithholding).toHaveBeenCalledWith(1, 'not_applicable', 'Autorretenedor');
    expect(el.textContent).toContain('No aplica');
    expect(el.textContent).toContain('Motivo: Autorretenedor');
    expect(el.querySelector('[data-testid="po-late-withholding-absorb"]')).toBeNull();
  });

  it('«asumirla como gasto» guarda sin motivo y muestra el nuevo estado', async () => {
    const el = await render([late()]);
    service.resolveLateWithholding.and.returnValue(
      of(late({ status: 'absorbed', actions_available: [], withholding_amount: 25000 })),
    );

    click(el, 'po-late-withholding-absorb');
    fixture.detectChanges();

    expect(service.resolveLateWithholding).toHaveBeenCalledWith(1, 'absorb', undefined);
    expect(el.textContent).toContain('Asumida como gasto');
    expect(toast.success).toHaveBeenCalled();
  });
});
