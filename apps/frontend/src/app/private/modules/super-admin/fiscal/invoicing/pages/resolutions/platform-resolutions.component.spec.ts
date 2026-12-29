import { signal } from '@angular/core';
import { DeferBlockState, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';

import { TableComponent } from '../../../../../../../shared/components/table/table.component';
import { ModuleShellActionsService } from '../../../../../../../shared/components/module-tabs-shell/module-shell-actions.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { PlatformResolution } from '../../../../subscriptions/interfaces/fiscal-billing.interface';
import { PlatformInvoicingStore } from '../../platform-invoicing.store';
import { PlatformResolutionsComponent } from './platform-resolutions.component';

const resolution = (over: Partial<PlatformResolution>): PlatformResolution => ({
  id: 1,
  prefix: 'AAAA',
  document_type: 'sales_invoice',
  resolution_number: null,
  resolution_date: null,
  range_from: 1,
  range_to: 9000,
  current_number: 0,
  valid_from: '2026-01-15T00:00:00.000Z',
  valid_to: '2028-01-15T00:00:00.000Z',
  is_active: true,
  environment: 'test',
  organization_id: 1,
  accounting_entity_id: 1,
  ...over,
});

/** QUI-1487: se lee la tabla real, que pinta «—» si la fila no trae la propiedad. */
describe('PlatformResolutionsComponent · tabla de resoluciones', () => {
  const renderCells = async (
    rows: PlatformResolution[],
  ): Promise<Record<string, string>[]> => {
    TestBed.configureTestingModule({
      imports: [PlatformResolutionsComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({}),
        ModuleShellActionsService,
        {
          provide: PlatformInvoicingStore,
          useValue: {
            resolutions: signal(rows),
            inUse: signal(null),
            includeArchived: signal(false),
            loadingInUse: signal(false),
            loadingResolutions: signal(false),
            settings: signal(null),
            loadResolutions: () => undefined,
            loadInUse: () => undefined,
            loadStatus: () => undefined,
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(PlatformResolutionsComponent);
    fixture.detectChanges();
    // El cuerpo de la tabla espera a entrar en pantalla (`@defer (on viewport)`).
    for (const block of await fixture.getDeferBlocks()) {
      await block.render(DeferBlockState.Complete);
    }

    const labels = fixture.componentInstance.columns.map((c) => c.label);
    const table = fixture.debugElement.query(By.directive(TableComponent))
      .nativeElement as HTMLElement;
    return Array.from(table.querySelectorAll('tbody tr')).map((tr) => {
      const cells = Array.from(tr.querySelectorAll('td'));
      return Object.fromEntries(
        labels.map((label, i) => [label, (cells[i]?.textContent ?? '').trim()]),
      );
    });
  };

  it('muestra el rango y la vigencia de cada fila', async () => {
    const [first, second] = await renderCells([
      resolution({ id: 1 }),
      resolution({
        id: 2,
        prefix: 'BBBB',
        range_from: 500,
        range_to: 750,
        valid_from: '2025-03-01',
        valid_to: '2027-03-01',
      }),
    ]);

    expect(first['Rango autorizado']).toBe('1 – 9000');
    expect(first['Vigencia']).toBe('2026-01-15 → 2028-01-15');
    expect(second['Rango autorizado']).toBe('500 – 750');
    expect(second['Vigencia']).toBe('2025-03-01 → 2027-03-01');
  });

  it('si falta una fecha, solo ese lado dice «—»', async () => {
    const [noStart, noEnd] = await renderCells([
      resolution({ id: 1, valid_from: null }),
      resolution({ id: 2, valid_to: null }),
    ]);

    expect(noStart['Vigencia']).toBe('— → 2028-01-15');
    expect(noEnd['Vigencia']).toBe('2026-01-15 → —');
  });

  it('«Numeración» y «Archivada» siguen en «—» cuando no aplican', async () => {
    const [row] = await renderCells([resolution({})]);

    expect(row['Numeración']).toBe('—');
    expect(row['Archivada']).toBe('—');
  });
});
