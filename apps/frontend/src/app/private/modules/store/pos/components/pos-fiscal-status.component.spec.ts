import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Component, input } from '@angular/core';
import { Observable, Subject, of } from 'rxjs';

import { PosFiscalStatusComponent } from './pos-fiscal-status.component';
import { PosFiscalService, PosFiscalStatus } from '../services/pos-fiscal.service';

@Component({ selector: 'app-icon', standalone: true, template: `` })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
  readonly spin = input(false);
}

const pending: PosFiscalStatus = {
  order_id: 7,
  state: 'pending',
  message: 'Emitiendo el documento electrónico…',
  invoice_id: null,
  invoice_number: null,
  invoice_status: null,
  cufe: null,
  pdf_url: null,
  blockers: [],
  retry: null,
  contingency_deadline: null,
  invoice_data_token: null,
};

/**
 * pos-venta-completada R4 — el indicador fiscal nunca se queda girando sin
 * nadie consultando, y una consulta vieja no pisa la venta nueva.
 */
describe('PosFiscalStatusComponent — salida garantizada (R4)', () => {
  let fixture: ComponentFixture<PosFiscalStatusComponent>;
  let component: PosFiscalStatusComponent;
  let fiscal: { getFiscalStatus: jasmine.Spy; emit: jasmine.Spy };

  beforeEach(async () => {
    fiscal = {
      getFiscalStatus: jasmine.createSpy('getFiscalStatus').and.returnValue(of(pending)),
      emit: jasmine.createSpy('emit').and.returnValue(of(pending)),
    };
    await TestBed.configureTestingModule({
      imports: [PosFiscalStatusComponent],
      providers: [{ provide: PosFiscalService, useValue: fiscal }],
    })
      .overrideComponent(PosFiscalStatusComponent, { set: { imports: [IconStub] } })
      .compileComponents();
    fixture = TestBed.createComponent(PosFiscalStatusComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => fixture.destroy());

  it('deja de girar cuando el sondeo acotado se agota con el documento todavía pending', () => {
    jasmine.clock().install();
    try {
      fixture.componentRef.setInput('orderId', 7);
      fixture.detectChanges();
      expect(component.spinning()).toBe(true);

      // 12 reconsultas (1,5 s · 2,5 s · 4 s y luego 4 s): de sobra en 60 s.
      jasmine.clock().tick(60_000);

      expect(fiscal.getFiscalStatus).toHaveBeenCalledTimes(13);
      expect(component.state()).toBe('pending');
      expect(component.pollExhausted()).toBe(true);
      expect(component.spinning()).toBe(false);
      expect(component.showAction()).toBe(true);
      expect(component.actionLabel()).toBe('Consultar');

      // Consultar a mano vuelve a sondear (y a girar mientras tanto).
      fiscal.getFiscalStatus.and.returnValue(new Subject<PosFiscalStatus>());
      expect(component.refresh()).toBe(true);
      expect(component.pollExhausted()).toBe(false);
      expect(component.spinning()).toBe(true);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('H8: «Consultar» tras agotar el sondeo vuelve a sondear de forma acotada, no una sola vez', () => {
    jasmine.clock().install();
    try {
      fixture.componentRef.setInput('orderId', 7);
      fixture.detectChanges();
      jasmine.clock().tick(60_000);
      expect(component.pollExhausted()).toBe(true);
      fiscal.getFiscalStatus.calls.reset();

      expect(component.refresh()).toBe(true);
      jasmine.clock().tick(60_000);

      // La consulta a mano + 12 reconsultas acotadas, y vuelve a detenerse.
      expect(fiscal.getFiscalStatus).toHaveBeenCalledTimes(13);
      expect(component.pollExhausted()).toBe(true);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('al cambiar de venta cancela la consulta en vuelo: no queda «working» ni llega el estado viejo', () => {
    const old_request = new Subject<PosFiscalStatus>();
    fiscal.getFiscalStatus.and.returnValues(
      old_request as Observable<PosFiscalStatus>,
      new Subject<PosFiscalStatus>() as Observable<PosFiscalStatus>,
    );
    const seen: PosFiscalStatus[] = [];
    component.statusChanged.subscribe((status) => seen.push(status));

    fixture.componentRef.setInput('orderId', 7);
    fixture.detectChanges();
    expect(component.working()).toBe(true);

    fixture.componentRef.setInput('orderId', null);
    fixture.detectChanges();
    expect(component.working()).toBe(false);

    old_request.next(pending);
    expect(seen).toEqual([]);
    expect(component.status()).toBeNull();
  });

  it('emitNow con una consulta en vuelo no lanza otra (sin doble emisión)', () => {
    fiscal.getFiscalStatus.and.returnValue(new Subject<PosFiscalStatus>());
    fixture.componentRef.setInput('orderId', 7);
    fixture.detectChanges();

    expect(component.emitNow()).toBe(false);
    expect(fiscal.emit).not.toHaveBeenCalled();
  });
});
