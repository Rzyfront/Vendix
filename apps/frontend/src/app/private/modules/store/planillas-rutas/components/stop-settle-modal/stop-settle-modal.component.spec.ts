import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';

import { StopSettleModalComponent } from './stop-settle-modal.component';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { SettleStopDto } from '../../interfaces/planilla.interface';

/**
 * Liquidación MANUAL de una parada: una orden prepagada no pregunta si se
 * cobró ni deja cobrarla (sin campo de recaudo; envía 0 con método 'prepaid').
 */
describe('StopSettleModalComponent — parada prepagada', () => {
  let fixture: ComponentFixture<StopSettleModalComponent>;
  let component: StopSettleModalComponent;

  const stop = {
    id: 55,
    stop_sequence: 1,
    status: 'pending',
    is_prepaid: true,
    dispatch_note: { dispatch_number: 'REM-1', customer_name: 'Cliente' },
  } as any;

  const create = (isPrepaid: boolean, pendingAmount: number | null) => {
    TestBed.configureTestingModule({
      imports: [StopSettleModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    fixture = TestBed.createComponent(StopSettleModalComponent);
    fixture.componentRef.setInput('stop', stop);
    fixture.componentRef.setInput('grandTotal', 200);
    fixture.componentRef.setInput('isPrepaid', isPrepaid);
    fixture.componentRef.setInput('pendingAmount', pendingAmount);
    component = fixture.componentInstance;
    component.ngOnInit();
  };

  const submitAndCapture = (): SettleStopDto => {
    let dto: SettleStopDto | undefined;
    component.submitted.subscribe((d) => (dto = d));
    component.submit();
    expect(dto).toBeDefined();
    return dto!;
  };

  it('prepagada: entrega sin cobro aunque se intente digitar un monto', () => {
    create(true, 0);

    expect(component.isPaid()).toBeTrue();
    expect(component.canConfirm()).toBeTrue();
    component.collectedAmount = 200; // intento de cobro: se descarta

    const dto = submitAndCapture();
    expect(dto).toEqual(
      jasmine.objectContaining({
        result: 'delivered',
        collected_amount: 0,
        payment_method: 'prepaid',
      }),
    );
    expect(dto.withholding_amount).toBeUndefined();
  });

  it('prepagada: el modal no muestra el campo de recaudo', async () => {
    create(true, 0);
    fixture.detectChanges();
    await fixture.whenStable();

    const text = (document.body.textContent || '') + (fixture.nativeElement.textContent || '');
    expect(text).toContain('Pagada');
    expect(text).not.toContain('Recaudado');
  });

  it('datáfono pendiente: dice «Por cobrar con datáfono», no «Pagada», y entrega con recaudo 0', async () => {
    create(true, 0);
    fixture.componentRef.setInput('stop', { ...stop, card_due_amount: 200 });
    fixture.detectChanges();
    await fixture.whenStable();

    const text = (document.body.textContent || '') + (fixture.nativeElement.textContent || '');
    expect(text).toContain('Por cobrar con datáfono');
    expect(text).toContain('$200');
    expect(text).toContain('«Registrar pago»');
    expect(text).not.toContain('Pagada');
    expect(text).not.toContain('Recaudado');
    expect(submitAndCapture()).toEqual(
      jasmine.objectContaining({ result: 'delivered', collected_amount: 0 }),
    );
  });

  it('datáfono pendiente con entrega parcial: el editor tampoco dice que está pagada', async () => {
    create(true, 0);
    fixture.componentRef.setInput('stop', { ...stop, card_due_amount: 200 });
    component.result = 'partial';
    fixture.detectChanges();
    await fixture.whenStable();

    const text = (document.body.textContent || '') + (fixture.nativeElement.textContent || '');
    expect(text).toContain('La orden se cobra con datáfono');
    expect(text).not.toContain('ya está pagada');
  });

  it('contra entrega: sí pide el cobro (control)', () => {
    create(false, 200);

    expect(component.isPaid()).toBeFalse();
    expect(component.collectedAmount).toBe(200);
  });
});

describe('StopSettleModalComponent — entrega parcial', () => {
  let component: StopSettleModalComponent;

  const stop = {
    id: 56,
    stop_sequence: 2,
    status: 'pending',
    is_prepaid: false,
    dispatch_note: {
      dispatch_number: 'REM-2',
      customer_name: 'Cliente',
      dispatch_note_items: [
        {
          id: 1,
          product_id: 10,
          dispatched_quantity: 2,
          unit_price: 50000,
          total_price: 100000,
          product: { id: 10, name: 'Pantalón' },
        },
      ],
    },
  } as any;

  const partialValue = (mode: 'full' | 'delivered_only') => ({
    partial_items: [
      {
        dispatch_note_item_id: 1,
        undelivered_quantity: 1,
        reason: 'damaged' as const,
        disposition: 'restock' as const,
      },
    ],
    partial_collection_mode: mode,
    undelivered_amount: 50000,
    expected_amount: mode === 'full' ? 100000 : 50000,
    valid: true,
  });

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [StopSettleModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    const fixture = TestBed.createComponent(StopSettleModalComponent);
    fixture.componentRef.setInput('stop', stop);
    fixture.componentRef.setInput('grandTotal', 100000);
    fixture.componentRef.setInput('isPrepaid', false);
    fixture.componentRef.setInput('pendingAmount', 100000);
    component = fixture.componentInstance;
    component.ngOnInit();
  });

  it('ofrece «Entrega parcial» entre los resultados', () => {
    expect(component.resultOptions.map((o) => o.label)).toContain('Entrega parcial');
  });

  it('sin editor válido no se puede confirmar', () => {
    component.result = 'partial';
    expect(component.canConfirm()).toBeFalse();
  });

  it('envía partial_items y modo; el recaudo se ajusta al esperado', () => {
    component.result = 'partial';
    component.partialValue.set(partialValue('delivered_only'));
    component.collectedAmount = 50000;

    expect(component.owed()).toBe(50000);
    expect(component.canConfirm()).toBeTrue();

    let dto: SettleStopDto | undefined;
    component.submitted.subscribe((d) => (dto = d));
    component.submit();

    expect(dto).toEqual(
      jasmine.objectContaining({
        result: 'partial',
        collected_amount: 50000,
        partial_collection_mode: 'delivered_only',
      }),
    );
    expect(dto!.partial_items!.length).toBe(1);
  });

  it('recaudo distinto al esperado bloquea la confirmación', () => {
    component.result = 'partial';
    component.partialValue.set(partialValue('delivered_only'));
    component.collectedAmount = 100000;
    expect(component.canConfirm()).toBeFalse();
  });

  it('entregada completa no envía partial_items (flujo intacto)', () => {
    let dto: SettleStopDto | undefined;
    component.submitted.subscribe((d) => (dto = d));
    component.submit();
    expect(dto!.result).toBe('delivered');
    expect(dto!.partial_items).toBeUndefined();
  });
});

describe('StopSettleModalComponent — recaudo combinado y rechazo (QUI-1376)', () => {
  let component: StopSettleModalComponent;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [StopSettleModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
    const fixture = TestBed.createComponent(StopSettleModalComponent);
    fixture.componentRef.setInput('stop', {
      id: 57,
      stop_sequence: 3,
      status: 'pending',
      is_prepaid: false,
      dispatch_note: { dispatch_number: 'REM-3', customer_name: 'Cliente' },
    });
    fixture.componentRef.setInput('grandTotal', 595);
    fixture.componentRef.setInput('isPrepaid', false);
    fixture.componentRef.setInput('pendingAmount', 595);
    component = fixture.componentInstance;
    component.ngOnInit();
  });

  const submitted = (): SettleStopDto | undefined => {
    let dto: SettleStopDto | undefined;
    component.submitted.subscribe((d) => (dto = d));
    component.submit();
    return dto;
  };

  it('el efectivo toma lo que falta y se envía el monto de cada medio', () => {
    component.paymentMethod = 'mixed';
    expect(component.mixedCash).toBe(595);
    component.mixedTransfer = 200;
    component.mixedCard = 95;
    expect(component.mixedCash).toBe(300);

    expect(submitted()).toEqual(
      jasmine.objectContaining({
        collected_amount: 595,
        payment_breakdown: { cash: 300, transfer: 200, card: 95 },
      }),
    );
  });

  it('si los medios no suman lo que se debe, no deja confirmar', () => {
    component.paymentMethod = 'mixed';
    component.mixedCash = 300;
    component.mixedTransfer = 200;
    expect(component.canConfirm()).toBeFalse();
    expect(submitted()).toBeUndefined();
  });

  it('con un solo medio no envía desglose', () => {
    component.paymentMethod = 'transfer';
    const dto = submitted()!;
    expect(dto.payment_method).toBe('transfer');
    expect(dto.payment_breakdown).toBeUndefined();
  });

  it('un rechazo va sin dinero y con el motivo escrito', () => {
    component.result = 'rejected';
    component.rejectReason = '  No estaba  ';
    expect(submitted()).toEqual(
      jasmine.objectContaining({
        result: 'rejected',
        collected_amount: 0,
        reason: 'No estaba',
      }),
    );
  });
});
