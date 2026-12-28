import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { STORE_TIMEZONE } from '../../../../../../shared/services/store-timezone.token';
import type { VexPaymentCheck, VexUiBlock } from '../../models/vex.models';
import { VexApiService } from '../../services/vex-api.service';
import { VexPaymentCheckCardComponent } from './vex-payment-check-card.component';

const MESA = { payment_ref: 'order_payment:5', order_label: 'Mesa 12', amount: 45000, registered_at: '2027-01-05T20:40:00Z' };
const BARRA = { ...MESA, payment_ref: 'order_payment:6', order_label: 'Barra' };

function answer(over: Partial<Extract<VexPaymentCheck, { outcome: 'answered' }>> = {}): VexPaymentCheck {
  return {
    outcome: 'answered',
    check_id: 9,
    status: 'confirmed',
    message: '✅ Confirmado',
    sale_options: [MESA],
    can_apply: true,
    follow_up_until: null,
    applied_to: null,
    ...over,
  };
}

describe('VexPaymentCheckCardComponent', () => {
  let fixture: ComponentFixture<VexPaymentCheckCardComponent>;
  let api: jasmine.SpyObj<VexApiService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(() => {
    jasmine.clock().install();
    api = jasmine.createSpyObj<VexApiService>('VexApiService', [
      'getPaymentCheck',
      'getPaymentCheckQuietly',
      'applyPaymentCheck',
      'pickPaymentCheck',
    ]);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'warning']);
    TestBed.configureTestingModule({
      imports: [VexPaymentCheckCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: VexApiService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: STORE_TIMEZONE, useValue: () => 'Asia/Tokyo' },
      ],
    });
  });

  afterEach(() => {
    fixture.destroy();
    jasmine.clock().uninstall();
  });

  function render(first: VexPaymentCheck): HTMLElement {
    api.getPaymentCheck.and.returnValue(of(first));
    fixture = TestBed.createComponent(VexPaymentCheckCardComponent);
    fixture.componentRef.setInput('block', {
      block_id: 'b1',
      kind: 'payment_check',
      spec: {},
      data: { check_id: 9 },
      version: 1,
    } as unknown as VexUiBlock);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function tap(el: HTMLElement, text: string): void {
    const button = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
    expect(button).withContext(text).toBeDefined();
    button?.click();
    fixture.detectChanges();
  }

  it('pide confirmar antes de aplicar y muestra dónde quedó', () => {
    const el = render(answer());
    tap(el, 'Mesa 12');
    expect(api.applyPaymentCheck).not.toHaveBeenCalled();
    api.applyPaymentCheck.and.returnValue(
      of(answer({ message: 'Ya quedó aplicado a la Mesa 12.', sale_options: [], can_apply: false, applied_to: MESA })),
    );
    tap(el, 'Aplicar');
    expect(api.applyPaymentCheck).toHaveBeenCalledOnceWith(9, 'order_payment:5');
    expect(el.textContent).toContain('Ya quedó aplicado');
    expect(el.querySelector('a')?.getAttribute('href')).toContain('/admin/payments/detail/');
  });

  it('con varias ventas deja elegir; sin permiso no ofrece ninguna', () => {
    const el = render(answer({ sale_options: [MESA, BARRA] }));
    expect(el.textContent).toContain('Mesa 12');
    expect(el.textContent).toContain('Barra');
    fixture.destroy();
    expect(render(answer({ sale_options: [], can_apply: false })).querySelector('button')).toBeNull();
  });

  it('mientras espera vuelve a preguntar y se detiene al llegar', () => {
    const waiting = answer({ status: 'pending', message: '⏳ Todavía no', sale_options: [], can_apply: false, follow_up_until: '2099-01-01T00:00:00Z' });
    api.getPaymentCheckQuietly.and.returnValues(of(null), of(answer()));
    const el = render(waiting);
    jasmine.clock().tick(5000);
    fixture.detectChanges();
    expect(el.textContent).toContain('Todavía no');
    jasmine.clock().tick(5000);
    fixture.detectChanges();
    expect(el.textContent).toContain('Confirmado');
    jasmine.clock().tick(30000);
    expect(api.getPaymentCheckQuietly).toHaveBeenCalledTimes(2);
  });

  it('si llegan dos pagos iguales, deja elegir cuál es y sigue con la misma consulta', () => {
    const at = '2027-01-05T20:42:00.000Z';
    const el = render({
      outcome: 'needs_input',
      reason: 'several_matches',
      message: 'Llegaron 2 pagos. ¿Cuál es?',
      asked_amount: 45000,
      matches: [
        { notice_id: 3, occurred_at: at, payer_name: 'Ana', bank: 'Nequi', used: true },
        { notice_id: 4, occurred_at: at, payer_name: null, bank: 'Bancolombia', used: false },
      ],
    });
    expect(el.textContent).toContain('Ana · Ya se usó');
    // 20:42 UTC en la hora de la tienda, no en la del equipo.
    expect(el.textContent).toContain('1. 05:42');
    api.pickPaymentCheck.and.returnValue(of(answer()));
    tap(el, 'Bancolombia');
    expect(api.pickPaymentCheck).toHaveBeenCalledOnceWith(9, 4);
    tap(el, 'Mesa 12');
    api.applyPaymentCheck.and.returnValue(of(answer({ sale_options: [], can_apply: false, applied_to: MESA, warning: true })));
    tap(el, 'Aplicar');
    expect(api.applyPaymentCheck).toHaveBeenCalledOnceWith(9, 'order_payment:5');
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('si otra persona lo usó, dice por qué y muestra cómo quedó', () => {
    const el = render(answer());
    tap(el, 'Mesa 12');
    api.applyPaymentCheck.and.returnValue(throwError(() => ({ error: { error_code: 'PAYVAL_CHECK_NOT_CONFIRMED' } })));
    api.getPaymentCheck.and.returnValue(of(answer({ status: 'already_used', message: '🔁 Ya se usó', sale_options: [], can_apply: false })));
    tap(el, 'Aplicar');
    expect(el.querySelector('[role="alert"]')?.textContent?.trim()).toBeTruthy();
    expect(el.textContent).toContain('Ya se usó');
    expect(el.querySelector('button')).toBeNull();
  });
});
