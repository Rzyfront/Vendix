import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { of } from 'rxjs';

import { PlanillaCloseModalComponent } from './planilla-close-modal.component';
import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CloseDispatchRouteDto } from '../../interfaces/planilla.interface';

/** QUI-1376: el conductor solo entrega efectivo; una diferencia pide motivo. */
describe('PlanillaCloseModalComponent', () => {
  let fixture: ComponentFixture<PlanillaCloseModalComponent>;
  let component: PlanillaCloseModalComponent;
  let sent: CloseDispatchRouteDto[];

  const stop = (extra: object) => ({
    is_prepaid: false,
    collected_amount: '100',
    anticipo_amount: '0',
    ...extra,
  });

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [PlanillaCloseModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: PlanillasRutasService,
          useValue: { getCloseOptions: () => of({ cash_required: false, sessions: [] }) },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
            currencySymbol: () => '$',
            currencyDecimals: () => 2,
            currencyFormatStyle: () => 'dot_comma',
          },
        },
      ],
    });
    fixture = TestBed.createComponent(PlanillaCloseModalComponent);
    fixture.componentRef.setInput('route', {
      id: 1,
      total_to_collect: '995',
      total_collected: '995',
      total_withholdings: '0',
      total_credit: '0',
      stops: [
        stop({ payment_method: 'cash' }),
        stop({ payment_method: 'transfer', collected_amount: '200' }),
        stop({ payment_method: 'card', collected_amount: '100' }),
        stop({
          payment_method: 'mixed',
          collected_amount: '595',
          payment_breakdown: { cash: 300.1, transfer: 294.9 },
        }),
        stop({ is_prepaid: true, collected_amount: '0' }),
      ],
    });
    component = fixture.componentInstance;
    sent = [];
    component.submitted.subscribe((dto) => sent.push(dto));
    fixture.detectChanges();
    await fixture.whenStable();
  });

  const declare = (amount: number) => {
    component.declaredCash = amount;
    component.recalcVariance();
  };

  it('la diferencia se mide contra el efectivo, no contra transferencias ni tarjeta', () => {
    declare(400.1);
    expect(component.cashCollected()).toBe(400.1);
    expect(component.variance()).toBe(0);
    component.submit();
    expect(sent).toEqual([jasmine.objectContaining({ declared_cash: 400.1 })]);
  });

  it('con diferencia no cierra hasta escribir el motivo', () => {
    declare(380);
    expect(component.variance()).toBe(-20.1);
    component.submit();
    expect(sent).toEqual([]);

    component.notes = 'Faltó un billete';
    component.submit();
    expect(sent).toEqual([
      jasmine.objectContaining({ declared_cash: 380, notes: 'Faltó un billete' }),
    ]);
  });

  it('mientras se cierra, un segundo toque no envía nada', () => {
    declare(400.1);
    fixture.componentRef.setInput('submitting', true);
    component.submit();
    expect(sent).toEqual([]);
  });
});
