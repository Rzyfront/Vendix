import { ApplicationRef, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { CurrencyFormatService } from '../../pipes/currency';
import { ToastService } from '../toast/toast.service';
import { PurchaseTaxConfirmService } from './purchase-tax-confirm.service';

/** Freno del IVA sin confirmar en Compras: se pregunta en pantalla y se sigue. */
describe('PurchaseTaxConfirmService', () => {
  let service: PurchaseTaxConfirmService;
  let toast: { warning: jasmine.Spy };

  const taxError = {
    status: 409,
    error: {
      error_code: 'PO_TAX_UNCONFIRMED_001',
      message: 'Falta decir si esta compra lleva IVA.',
      details: {
        purchase_order_id: 7,
        order_number: 'OC-7',
        total_amount: 1500,
        lines: [
          { line_id: 1, name: 'Arroz', net_total: 1000 },
          { line_id: 2, name: 'Aceite', net_total: 500 },
        ],
      },
    },
  };

  const settle = async () => {
    TestBed.inject(ApplicationRef).tick();
    await new Promise((r) => setTimeout(r));
    TestBed.inject(ApplicationRef).tick();
  };
  const buttons = (text: string) =>
    Array.from(document.body.querySelectorAll('button')).filter(
      (b) => b.textContent?.trim() === text,
    );
  const modal = () => document.body.querySelector('app-purchase-tax-confirm-modal');

  beforeEach(() => {
    toast = { warning: jasmine.createSpy('warning') };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: new Proxy(
            { format: (n: number) => `$${n}` } as Record<PropertyKey, unknown>,
            { get: (t, k) => (k in t ? t[k] : () => null) },
          ),
        },
      ],
    });
    service = TestBed.inject(PurchaseTaxConfirmService);
  });

  it('pregunta por línea, guarda y vuelve a aprobar', async () => {
    let calls = 0;
    const save = jasmine.createSpy('save').and.returnValue(of({ data: { warning: 'Revisa el calendario' } }));
    const seen: unknown[] = [];
    service
      .approve(() => (++calls === 1 ? throwError(() => taxError) : of('aprobada')), save)
      .subscribe((v) => seen.push(v));
    await settle();

    expect(modal()?.textContent).toContain('Arroz');
    expect(modal()?.textContent).toContain('Costo sin IVA: $1000');
    expect(modal()?.textContent).toContain('Total con IVA');
    expect(buttons('Guardar y aprobar')[0].disabled).toBeTrue();

    buttons('No lleva')[1].click(); // Arroz (el primero es «Toda la compra»)
    await settle();
    expect(buttons('Guardar y aprobar')[0].disabled).toBeTrue();
    buttons('19 %')[2].click(); // Aceite
    await settle();
    buttons('Guardar y aprobar')[0].click();
    await settle();

    expect(save).toHaveBeenCalledOnceWith([
      { line_id: 1, tax_rate: 0 },
      { line_id: 2, tax_rate: 19 },
    ]);
    expect(calls).toBe(2);
    expect(seen).toEqual(['aprobada']);
    expect(toast.warning).toHaveBeenCalledWith('Revisa el calendario');
    expect(modal()).toBeNull();
  });

  it('«Toda la compra» responde todas las líneas y suma el IVA al total', async () => {
    const save = jasmine.createSpy('save').and.returnValue(of({}));
    let calls = 0;
    service
      .approve(() => (++calls === 1 ? throwError(() => taxError) : of('ok')), save)
      .subscribe();
    await settle();
    buttons('19 %')[0].click();
    await settle();
    expect(document.body.querySelector('[data-testid="tax-confirm-total"]')?.textContent).toContain('1785');
    buttons('Guardar y aprobar')[0].click();
    expect(save).toHaveBeenCalledOnceWith([
      { line_id: 1, tax_rate: 19 },
      { line_id: 2, tax_rate: 19 },
    ]);
  });

  it('«El costo ya incluye IVA» no sube el total y viaja solo en las líneas con IVA', async () => {
    const save = jasmine.createSpy('save').and.returnValue(of({}));
    let calls = 0;
    service
      .approve(() => (++calls === 1 ? throwError(() => taxError) : of('ok')), save)
      .subscribe();
    await settle();
    const toggle = () => modal()?.querySelector<HTMLButtonElement>('app-toggle button');
    expect(toggle()).toBeNull();
    buttons('No lleva')[1].click(); // Arroz
    buttons('19 %')[2].click(); // Aceite
    await settle();
    toggle()!.click();
    await settle();
    expect(modal()?.textContent).toContain('Costo sin IVA: $1000');
    expect(modal()?.textContent).toContain('Costo con IVA: $500');
    expect(document.body.querySelector('[data-testid="tax-confirm-total"]')?.textContent?.trim()).toBe('$1500');
    buttons('Guardar y aprobar')[0].click();
    expect(save).toHaveBeenCalledOnceWith([
      { line_id: 1, tax_rate: 0 },
      { line_id: 2, tax_rate: 19, prices_include_tax: true },
    ]);
  });

  it('cerrar sin responder no guarda ni aprueba', async () => {
    const save = jasmine.createSpy('save');
    const approve = jasmine.createSpy('approve').and.returnValue(throwError(() => taxError));
    const seen: unknown[] = [];
    service.approve(approve, save).subscribe((v) => seen.push(v));
    await settle();
    buttons('Cancelar')[0].click();
    expect(seen).toEqual([null]);
    expect(save).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(modal()).toBeNull();
  });

  it('otro error pasa tal cual, sin preguntar', () => {
    const other = { status: 409, error: { error_code: 'OTRO' } };
    let got: unknown;
    service.approve(() => throwError(() => other), jasmine.createSpy()).subscribe({ error: (e) => (got = e) });
    expect(got).toBe(other);
    expect(modal()).toBeNull();
  });

  it('salir de la pantalla retira el modal', async () => {
    const sub = service.approve(() => throwError(() => taxError), jasmine.createSpy()).subscribe();
    await settle();
    expect(modal()).not.toBeNull();
    sub.unsubscribe();
    expect(modal()).toBeNull();
  });

  for (const [label, answer] of [['Sí, lleva IVA', true], ['No lleva IVA', false]] as const) {
    it(`askHasVat: «${label}» responde ${answer}`, async () => {
      const seen: unknown[] = [];
      service.askHasVat().subscribe((v) => seen.push(v));
      await settle();
      buttons(label)[0].click();
      expect(seen).toEqual([answer]);
    });
  }

  it('askHasVat: Escape no cuenta como «no lleva»', async () => {
    const seen: unknown[] = [];
    service.askHasVat().subscribe((v) => seen.push(v));
    await settle();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(seen).toEqual([null]);
  });
});
