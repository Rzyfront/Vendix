import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of } from 'rxjs';

import { CategoryListComponent } from './category-list.component';
import { AccountMappingDefaultsService } from '../../../../../../../../shared/services/account-mapping-defaults.service';
import { ProductCategory } from '../../../../interfaces';
import { ItemListComponent, TableComponent } from '../../../../../../../../shared/components/index';
import { accountDisplayColors, RED } from '../../../../../../../../shared/testing/account-display-colors';

/**
 * L46 — Como administrador, en la lista de categorías quiero leer el código y
 * el nombre de la cuenta de ingreso, y «Por defecto: 413595 · Venta de otros»
 * cuando la categoría no tiene la suya.
 */
describe('CategoryListComponent · cuenta de ingreso (L46)', () => {
  const revenueRow = {
    mapping_key: 'invoice.validated.revenue',
    account_code: '413595',
    effective_account_code: '413595',
    effective_account_name: 'Venta de otros',
  };

  function setup(rows: Array<Record<string, unknown>> = [revenueRow], renderTemplate = false) {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: AccountMappingDefaultsService,
          useValue: {
            storeRows: () => of(rows),
            namesByCode: (codes: string[]) =>
              of(codes.includes('413505') ? { '413505': 'Venta de bebidas' } : {}),
          },
        },
      ],
    });
    if (!renderTemplate) {
      TestBed.overrideComponent(CategoryListComponent, { set: { template: '', imports: [] } });
    }
    const fixture = TestBed.createComponent(CategoryListComponent);
    fixture.componentRef.setInput('items', [
      { id: 1, name: 'Bebidas', slug: 'bebidas', account_code: '413505' },
      { id: 2, name: 'Snacks', slug: 'snacks', account_code: null },
    ] as ProductCategory[]);
    fixture.detectChanges();
    return fixture;
  }

  it('con cuenta propia muestra código y nombre', () => {
    expect(setup().componentInstance.accountLabel('413505')).toBe('413505 · Venta de bebidas');
  });

  it('sin cuenta propia dice qué cuenta del mapeo se usará, en tabla y en tarjeta', () => {
    const component = setup().componentInstance;
    expect(component.accountLabel(null)).toBe('Por defecto: 413595 · Venta de otros');
    expect(component.rows().map((r) => r.account_display)).toEqual([
      '413505 · Venta de bebidas',
      'Por defecto: 413595 · Venta de otros',
    ]);
    expect(component.tableColumns.find((c) => c.key === 'account_display')).toBeDefined();
    expect(component.cardConfig.detailKeys!.some((d) => d.key === 'account_display')).toBeTrue();
  });

  it('QUI-1234: marca «varía por canal» solo en la categoría sin cuenta propia', () => {
    const component = setup([
      revenueRow,
      { mapping_key: 'payment.received.revenue', account_code: '413510' },
    ]).componentInstance;
    expect(component.accountLabel(null)).toBe('Por defecto: 413595 · Venta de otros (varía por canal)');
    expect(component.accountLabel('413505')).toBe('413505 · Venta de bebidas');
  });

  it('la plantilla real: la fila sin cuenta propia dice «Por defecto: código · nombre» en la tabla', () => {
    const fixture = setup([revenueRow], true);
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('413505 · Venta de bebidas');
    expect(text).toContain('Por defecto: 413595 · Venta de otros');
  });

  it('la plantilla real: con el mapeo bloqueado avisa en vez de nombrar la cuenta (R4)', () => {
    const fixture = setup([{ ...revenueRow, account_status: 'missing' }], true) ;
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    expect(text).not.toContain('Por defecto: 413595');
    expect(text).toContain('Por defecto: no sirve, va a Partidas por clasificar');
  });

  /** QUI-1246 — rojo real (color calculado), en tabla y en tarjeta, solo si la cuenta no sirve. */
  for (const [view, type] of [['tabla', TableComponent], ['tarjeta', ItemListComponent]] as const) {
    it(`QUI-1246: en la ${view}, rojo solo en la categoría que usa una cuenta por defecto que no sirve`, async () => {
      const fixture = setup([{ ...revenueRow, account_status: 'missing' }], true);
      const colors = await accountDisplayColors(fixture, By.directive(type));
      expect(colors['Por defecto: no sirve, va a Partidas por clasificar']).toBe(RED);
      expect(colors['413505 · Venta de bebidas']).toBeDefined();
      expect(colors['413505 · Venta de bebidas']).not.toBe(RED);
    });

    it(`QUI-1246: en la ${view}, con cuenta por defecto válida nada cambia de color`, async () => {
      const colors = await accountDisplayColors(setup([revenueRow], true), By.directive(type));
      expect(colors['Por defecto: 413595 · Venta de otros']).toBeDefined();
      expect(colors['Por defecto: 413595 · Venta de otros']).toBe(colors['413505 · Venta de bebidas']);
    });
  }
});
