import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { PosPreCuentaPrintService } from './pos-pre-cuenta-print.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type { CartState } from './pos-cart.service';

/**
 * QUI-1080 — la pre-cuenta imprime la línea pesada en su unidad ("300 g x")
 * y la línea por unidad igual que siempre ("2 x").
 */
describe('PosPreCuentaPrintService — cantidad por línea (QUI-1080)', () => {
  let service: PosPreCuentaPrintService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        PosPreCuentaPrintService,
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
        { provide: DocumentPrintService, useValue: { print: () => Promise.resolve() } },
        { provide: AuthFacade, useValue: { user: signal(null) } },
        { provide: StoreSettingsFacade, useValue: { tipPolicy: signal({ suggested: null }) } },
      ],
    });
    service = TestBed.inject(PosPreCuentaPrintService);
  });

  const cart = (items: unknown[]): CartState =>
    ({
      items,
      customer: null,
      summary: { subtotal: 0, discountAmount: 0, taxAmount: 0, total: 0 },
    }) as unknown as CartState;

  const qtyCells = (html: string): string[] => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return Array.from(doc.querySelectorAll('td.qty')).map((td) => td.textContent!.trim());
  };

  it('línea pesada en gramos: "300 g x"', () => {
    const html = service.buildBody(
      cart([
        {
          product: { name: 'Carne' },
          quantity: 300,
          sale_unit_code: 'g',
          stock_units_per_sale_unit: 1,
          price_unit_code: 'kg',
          totalPrice: 7500,
        },
      ]),
    );
    expect(qtyCells(html)).toEqual(['300 g x']);
  });

  it('28A: 2 docenas se imprimen "2 docena x", no "24 x"', () => {
    const html = service.buildBody(
      cart([
        {
          product: { name: 'Huevos' },
          quantity: 24,
          sale_unit_code: 'docena',
          stock_units_per_sale_unit: 12,
          sale_unit_dimension: 'count',
          totalPrice: 12000,
        },
      ]),
    );
    expect(qtyCells(html)).toEqual(['2 docena x']);
  });

  it('línea por unidad: "2 x", igual que antes', () => {
    const html = service.buildBody(
      cart([{ product: { name: 'Gaseosa' }, quantity: 2, totalPrice: 6000 }]),
    );
    expect(qtyCells(html)).toEqual(['2 x']);
  });

  it('una pre-cuenta neutra (mesa) sin qtyLabel imprime la cantidad numérica', async () => {
    const spy = spyOn(TestBed.inject(DocumentPrintService), 'print').and.resolveTo(
      undefined as never,
    );
    await service.printPreCuentaDoc({
      lines: [{ qty: 3, name: 'Arepa', total: 9000 }],
      subtotal: 9000,
      discount: 0,
      taxAmount: 0,
      withholding: 0,
      total: 9000,
    });
    const body = String(spy.calls.mostRecent().args[0].body);
    expect(qtyCells(body)).toEqual(['3 x']);
  });
});
