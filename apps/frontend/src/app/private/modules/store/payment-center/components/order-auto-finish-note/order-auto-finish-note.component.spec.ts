import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { PaymentCenterService } from '../../services/payment-center.service';
import { OrderAutoFinishNoteComponent } from './order-auto-finish-note.component';

const transfer = { store_payment_method: { system_payment_method: { type: 'bank_transfer' } } };
const cash = { store_payment_method: { system_payment_method: { type: 'cash' } } };

describe('OrderAutoFinishNoteComponent (QUI-1489)', () => {
  let read: jasmine.Spy;

  beforeEach(() => {
    read = jasmine.createSpy('orderAutoFinish').and.returnValue(of({ status: 'waiting', message: 'Pago validado · Falta entregar' }));
    TestBed.configureTestingModule({
      imports: [OrderAutoFinishNoteComponent],
      providers: [{ provide: PaymentCenterService, useValue: { orderAutoFinish: read } }],
    });
  });

  const render = (order: object): string => {
    const fixture = TestBed.createComponent(OrderAutoFinishNoteComponent);
    fixture.componentRef.setInput('order', { id: 7, state: 'processing', payments: [transfer], ...order });
    fixture.detectChanges();
    TestBed.tick();
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).textContent?.trim() ?? '';
  };

  it('dice por qué sigue abierta y que se finaliza sola', () => {
    const text = render({});
    expect(text).toContain('Pago validado · Falta entregar');
    expect(text).toContain('se finaliza sola');
    expect(read).toHaveBeenCalledOnceWith(7);
  });

  it('si no se pudo finalizar lo dice, sin prometer que se cierra sola', () => {
    read.and.returnValue(of({ status: 'failed', message: 'Pago validado · No se pudo finalizar sola.' }));
    const text = render({});
    expect(text).toContain('No se pudo finalizar sola');
    expect(text).not.toContain('cuando no falte nada');
  });

  it('una orden cerrada o pagada en efectivo no consulta nada', () => {
    expect(render({ state: 'finished' })).toBe('');
    expect(render({ payments: [cash] })).toBe('');
    expect(read).not.toHaveBeenCalled();
  });

  it('con error o sin nada que decir no muestra nada', () => {
    read.and.returnValue(of(null));
    expect(render({})).toBe('');
    read.and.returnValue(throwError(() => new Error('sin conexión')));
    expect(render({})).toBe('');
  });
});
