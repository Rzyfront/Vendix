import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { importAuthStub, importTableFixture } from '../../pages/run/review/review.testing';
import { importRunViewFixture } from '../../state/import-run.testing';
import { ImportResultLinksComponent } from './import-result-links.component';

/**
 * Como dueño de una tienda, en «Listo», quiero ver los productos y los clientes
 * que cargué, para revisarlos sin buscarlos entre los demás (ODD §16.5, SP17).
 */
describe('ImportResultLinksComponent (e2-11)', () => {
  const LISTS = ['store:products:read', 'store:customers:read'];
  const tables = [
    importTableFixture({ table_id: '10', target: 'products' }),
    importTableFixture({ table_id: '11', target: 'customers' }),
  ];
  const tally = (products: object, customers: object) =>
    ({
      tables: [
        { table_id: '10', outcomes: { created: 0, updated: 0, ...products } },
        { table_id: '11', outcomes: { created: 0, updated: 0, ...customers } },
      ],
    }) as unknown as ImportRunView['tally'];

  function links(run: Partial<ImportRunView>, permissions: readonly string[] = LISTS): string[][] {
    TestBed.configureTestingModule({
      imports: [ImportResultLinksComponent],
      providers: [provideRouter([]), importAuthStub(() => permissions)],
    });
    const fixture = TestBed.createComponent(ImportResultLinksComponent);
    fixture.componentRef.setInput('run', importRunViewFixture({ public_id: 'run-12', status: 'completed', tables, ...run }));
    fixture.detectChanges();
    return Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('a')).map((a) => [
      a.textContent!.trim(),
      a.getAttribute('href')!,
    ]);
  }

  const PRODUCTS = ['Ver productos importados', '/admin/products?usage_nature=all&import_run=run-12'];
  const CUSTOMERS = ['Ver clientes importados', '/admin/customers/all?import_run=run-12'];

  it('120 productos y 40 clientes: un enlace a cada lista, filtrada por esta importación', () => {
    expect(links({ tally: tally({ created: 120 }, { created: 30, updated: 10 }) })).toEqual([PRODUCTS, CUSTOMERS]);
  });

  it('solo sale la lista donde quedó algo creado o actualizado', () => {
    expect(links({ tally: tally({ updated: 1 }, {}) })).toEqual([PRODUCTS]);
  });

  it('lo que ya existía y no se tocó no cuenta', () => {
    expect(links({ tally: tally({ existing: 5 }, { error: 2 }) })).toEqual([]);
  });

  it('sin la cuenta por tabla decide con el total', () => {
    const counters = importRunViewFixture().counters;
    expect(links({ tally: null, counters: { ...counters, created: 3 } })).toEqual([PRODUCTS, CUSTOMERS]);
  });

  it('otro destino (una categoría) no ofrece ninguna lista', () => {
    expect(
      links({
        tables: [importTableFixture({ table_id: '10', target: 'categories' as never })],
        tally: tally({ created: 4 }, {}),
      }),
    ).toEqual([]);
  });

  it('deshecha del todo: ya no hay nada que ver', () => {
    expect(links({ status: 'reverted', tally: tally({ created: 120 }, { created: 40 }) })).toEqual([]);
  });

  it('sin permiso de ver Clientes solo ofrece Productos', () => {
    expect(links({ tally: tally({ created: 1 }, { created: 1 }) }, ['store:products:read'])).toEqual([PRODUCTS]);
  });
});
