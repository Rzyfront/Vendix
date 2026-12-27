import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';

import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import type { DianItemResult, PayrollItem } from '../../../interfaces/payroll.interface';
import * as selectors from '../../../state/selectors/payroll.selectors';
import { PayrollItemDetailComponent } from './payroll-item-detail.component';

const DECEMBER = 12;
const NOVEMBER = 11;

const result = (month: string, over: Partial<DianItemResult> = {}): DianItemResult => ({
  employee_document: '111',
  success: true,
  dian_status: 'accepted',
  cune: `cune-${month}`,
  document_number: `NEVS-${month}`,
  generation_date: '2026-11-30',
  ...over,
});

const item = (id: number, provider_response: DianItemResult | null): PayrollItem =>
  ({
    id,
    employee: { first_name: 'Ana', last_name: 'Ruiz', document_number: '111' },
    provider_response,
  }) as unknown as PayrollItem;

/** En la sesión se acaba de enviar diciembre; Ana también está en noviembre. */
describe('PayrollItemDetailComponent · nota de ajuste', () => {
  let fixture: ComponentFixture<PayrollItemDetailComponent>;

  async function open(runId: number, row: PayrollItem): Promise<void> {
    fixture.componentRef.setInput('runId', runId);
    fixture.componentRef.setInput('item', row);
    await fixture.whenStable();
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [PayrollItemDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({
          selectors: [
            {
              selector: selectors.selectDianSendResult,
              value: {
                payroll_run: { id: DECEMBER },
                dian_summary: { item_results: [result('december')] },
              },
            },
            { selector: selectors.selectAdjustmentLoadingByItem, value: {} },
            { selector: selectors.selectAdjustmentResultByItem, value: {} },
          ],
        }),
        {
          provide: CurrencyFormatService,
          useValue: { format: (value: number) => String(value) },
        },
      ],
    });
    fixture = TestBed.createComponent(PayrollItemDetailComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('runStatus', 'paid');
  });

  it('usa el documento de la nómina abierta, no el del último envío', async () => {
    await open(NOVEMBER, item(1, result('november')));
    const component = fixture.componentInstance;
    expect(component.itemCune()).toBe('cune-november');
    component.openAdjustForm();
    expect(component.adjPredecessorCune()).toBe('cune-november');
    expect(component.adjPredecessorDoc()).toBe('NEVS-november');

    // Otro pago no conserva el formulario del anterior.
    await open(DECEMBER, item(2, null));
    expect(component.showAdjustForm()).toBeFalse();
    expect(component.itemCune()).toBe('cune-december');
  });

  it('solo ofrece la nota si la DIAN aceptó el documento de ese pago', async () => {
    const component = fixture.componentInstance;
    await open(NOVEMBER, item(1, null));
    expect(component.canAdjust()).toBeFalse();
    await open(NOVEMBER, item(1, result('november', { success: false, dian_status: 'rejected' })));
    expect(component.canAdjust()).toBeFalse();
    await open(NOVEMBER, item(1, result('november')));
    expect(component.canAdjust()).toBeTrue();
  });
});
