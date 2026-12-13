import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { CategoryListComponent } from './category-list.component';
import { AccountMappingDefaultsService } from '../../../../../../../../shared/services/account-mapping-defaults.service';
import { ProductCategory } from '../../../../interfaces';

/**
 * L46 — Como administrador, en la lista de categorías quiero leer el código y
 * el nombre de la cuenta de ingreso, y «Por defecto: 413595 · Venta de otros»
 * cuando la categoría no tiene la suya.
 */
describe('CategoryListComponent · cuenta de ingreso (L46)', () => {
  function setup() {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AccountMappingDefaultsService,
          useValue: {
            storeRows: () =>
              of([
                {
                  mapping_key: 'invoice.validated.revenue',
                  account_code: '413595',
                  effective_account_code: '413595',
                  effective_account_name: 'Venta de otros',
                },
              ]),
            namesByCode: (codes: string[]) =>
              of(codes.includes('413505') ? { '413505': 'Venta de bebidas' } : {}),
          },
        },
      ],
    });
    TestBed.overrideComponent(CategoryListComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(CategoryListComponent);
    fixture.componentRef.setInput('items', [
      { id: 1, name: 'Bebidas', slug: 'bebidas', account_code: '413505' },
      { id: 2, name: 'Snacks', slug: 'snacks', account_code: null },
    ] as ProductCategory[]);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('con cuenta propia muestra código y nombre', () => {
    expect(setup().accountLabel('413505')).toBe('413505 · Venta de bebidas');
  });

  it('sin cuenta propia dice qué cuenta del mapeo se usará, en tabla y en tarjeta', () => {
    const component = setup();
    expect(component.accountLabel(null)).toBe('Por defecto: 413595 · Venta de otros');
    const detail = component.cardConfig.detailKeys!.find((d) => d.key === 'account_code')!;
    expect(detail.defaultValue).toBe('Por defecto: 413595 · Venta de otros');
    const column = component.tableColumns.find((c) => c.key === 'account_code')!;
    expect(column.transform!(null)).toBe('Por defecto: 413595 · Venta de otros');
  });
});
