import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { OrderPaymentSeal } from '../../interfaces/payment-center.interface';
import { PaymentCenterService } from '../../services/payment-center.service';
import { OrderPaymentSealComponent, OrderPaymentSealsReader } from './order-payment-seal.component';

const pay = (type: string) => ({ store_payment_method: { system_payment_method: { type } } });
const validated: OrderPaymentSeal = {
  order_id: 7, status: 'validated', payment_ref: 'p-70', score: 96, alert: null, validated_at: '2026-12-29T15:43:00.000Z',
};
const fraud: OrderPaymentSeal = { ...validated, status: 'possible_fraud', payment_ref: 'p-71', score: 12, alert: 'altered', validated_at: null };

describe('Sello de pago de la orden (QUI-1520)', () => {
  let read: jasmine.Spy;
  let canView: boolean;

  beforeEach(() => {
    canView = true;
    read = jasmine.createSpy('orderSeals').and.returnValue(of([validated]));
    TestBed.configureTestingModule({
      imports: [OrderPaymentSealComponent],
      providers: [
        provideRouter([]),
        { provide: PaymentCenterService, useValue: { orderSeals: read } },
        { provide: AuthFacade, useValue: { hasPermission: () => canView } },
      ],
    });
  });

  const render = (seal: OrderPaymentSeal, appearance?: 'default' | 'danger' | 'on-danger'): HTMLElement => {
    const fixture = TestBed.createComponent(OrderPaymentSealComponent);
    fixture.componentRef.setInput('seal', seal);
    if (appearance) fixture.componentRef.setInput('appearance', appearance);
    fixture.detectChanges();
    return fixture.nativeElement.querySelector('[data-testid="order-payment-seal"]');
  };
  const text = (el: HTMLElement) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

  it('validado: verde, sin puntaje, y abre el pago con su análisis', () => {
    const el = render(validated);
    expect(text(el)).toBe('Pagado y validado por Vendix');
    expect(el.className).toContain('bg-success/15');
    expect(el.getAttribute('href')).toBe('/admin/payments/detail/p-70');
  });

  it('posible estafa: ámbar por defecto y rojo en danger / on-danger (QUI-1551)', () => {
    const el = render(fraud);
    expect(text(el)).toBe('Posible estafa · Validar pago · Puntaje 12/100');
    expect(el.className).toContain('bg-warning/15');
    expect(el.className).not.toContain('success');
    expect(el.getAttribute('href')).toBe('/admin/payments/detail/p-71');

    const danger = render(fraud, 'danger');
    expect(danger.className).toContain('bg-error/15');
    expect(danger.className).toContain('text-red-700');

    const onDanger = render(fraud, 'on-danger');
    expect(onDanger.className).toContain('bg-red-50');
    expect(onDanger.className).toContain('text-red-700');
  });

  it('un puntaje de cero se muestra; sin puntaje no se inventa: dice el motivo', () => {
    expect(text(render({ ...fraud, score: 0 }))).toContain('Puntaje 0/100');
    expect(text(render({ ...fraud, score: null }))).toBe('Posible estafa · Validar pago · Comprobante sospechoso');
  });

  it('comprobante repetido o transferencia programada: dice el motivo, nunca un puntaje alto', () => {
    const reused = render({ ...fraud, alert: 'reused', score: 100 });
    expect(text(reused)).toBe('Posible estafa · Validar pago · Comprobante repetido');
    expect(reused.getAttribute('aria-label')).toContain('Comprobante repetido');
    expect(text(render({ ...fraud, alert: 'scheduled', score: null }))).toBe('Posible estafa · Validar pago · Transferencia programada');
  });

  it('sin permiso de Pagos informa pero no enlaza', () => {
    canView = false;
    const el = render(validated);
    expect(text(el)).toBe('Pagado y validado por Vendix');
    expect(el.tagName).toBe('SPAN');
  });

  it('tocar el sello no dispara el clic de la fila', () => {
    const el = render(validated);
    const row = jasmine.createSpy('row');
    el.parentElement!.addEventListener('click', row);
    el.addEventListener('click', (event) => event.preventDefault());
    el.click();
    expect(row).not.toHaveBeenCalled();
  });

  describe('lectura', () => {
    const seals = (orders: object[]): ReadonlyMap<number, OrderPaymentSeal> => {
      let result: ReadonlyMap<number, OrderPaymentSeal> = new Map();
      TestBed.inject(OrderPaymentSealsReader).read(orders as never).subscribe((value) => (result = value));
      return result;
    };

    it('solo pregunta por las órdenes con transferencia', () => {
      const result = seals([
        { id: '7', payments: [pay('bank_transfer')] },
        { id: 8, payments: [pay('cash')] },
        { id: 9, payments: [] },
      ]);
      expect(read).toHaveBeenCalledOnceWith([7]);
      expect(result.get(7)).toEqual(validated);
    });

    it('las filas del listado no traen sus pagos: se preguntan todas', () => {
      seals([{ id: 7 }, { id: 9 }]);
      expect(read).toHaveBeenCalledOnceWith([7, 9]);
    });

    it('sin transferencias no consulta, y un error deja la pantalla como siempre', () => {
      expect(seals([{ id: 8, payments: [pay('cash')] }]).size).toBe(0);
      expect(read).not.toHaveBeenCalled();
      read.and.returnValue(throwError(() => new Error('sin conexión')));
      expect(seals([{ id: 7, payments: [pay('bank_transfer')] }]).size).toBe(0);
    });
  });
});
