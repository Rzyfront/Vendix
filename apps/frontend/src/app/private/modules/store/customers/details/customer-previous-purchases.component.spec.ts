import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { environment } from '../../../../../../environments/environment';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { CustomerPreviousPurchasesComponent } from './customer-previous-purchases.component';

/**
 * u6-06 · «Compras anteriores» en el perfil del cliente (§18.3, §18.5).
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero ver en el perfil de
 * un cliente lo que me compró en el sistema anterior, con fecha, número, total
 * y productos. El cajero que solo ve clientes no tiene el bloque.
 */
describe('CustomerPreviousPurchasesComponent (u6-06)', () => {
  const URL = `${environment.apiUrl}/store/imports/archive/customers/7/purchases`;
  const ARCHIVE = 'store:imports:archive:read';
  const CUSTOMERS = 'store:customers:read';
  const permissions = signal<string[]>([]);
  let fixture: ComponentFixture<CustomerPreviousPurchasesComponent>;
  let http: HttpTestingController;

  const purchase = (row_number: number, extra: Record<string, unknown> = {}) => ({
    archive_id: 3, row_number, date: '2025-03-01', number: `FV-${row_number}`, total: '2500.0000', source_state: null, note: null, ...extra,
  });
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const button = (label: string) =>
    [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].find((b) => b.textContent?.includes(label))!;

  async function create(granted: string[]) {
    permissions.set(granted);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => Promise.resolve(null), format: (v: number) => `$${v}` } },
        { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: (p: string) => permissions().includes(p) } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(CustomerPreviousPurchasesComponent);
    fixture.componentRef.setInput('customerId', 7);
    await fixture.whenStable();
  }
  const answer = async (url: string, body: unknown) => {
    http.expectOne((req) => req.urlWithParams === url).flush(body as object);
    await fixture.whenStable();
  };

  afterEach(() => http.verify());

  it('sin el permiso del archivo, o sin el de clientes, el bloque no aparece ni pide nada', async () => {
    await create([CUSTOMERS]);
    http.expectNone(() => true);
    expect(text().trim()).toBe('');
    permissions.set([ARCHIVE]);
    await fixture.whenStable();
    http.expectNone(() => true);
    expect(text().trim()).toBe('');
  });

  it('muestra fecha, número, total y estado de cada compra, y dice que no suma en los reportes', async () => {
    await create([ARCHIVE, CUSTOMERS]);
    await answer(URL, { data: [purchase(2, { source_state: 'Anulada' }), purchase(3, { total: null, date: null, number: null })], meta: { next_cursor: null } });
    expect(text()).toContain('Compras anteriores');
    expect(text()).toContain('De tu sistema anterior; no suma en tus reportes');
    // The day of the file, whatever the time zone of the browser.
    for (const shown of ['FV-2', '1/3/2025', '$2500', 'Anulada', 'Sin número', 'Sin fecha', 'Sin total']) expect(text()).toContain(shown);
    expect(button('Ver más compras')).toBeUndefined();
  });

  it('un cliente sin compras anteriores no tiene el bloque', async () => {
    await create([ARCHIVE, CUSTOMERS]);
    await answer(URL, { data: [], meta: { next_cursor: null } });
    expect(text().trim()).toBe('');
  });

  it('si faltan datos por guardar lo dice, también cuando aún no se ven compras', async () => {
    await create([ARCHIVE, CUSTOMERS]);
    await answer(URL, { data: [], meta: { next_cursor: null, notice: 'Todavía estamos guardando datos de tu sistema anterior: pueden faltar compras.' } });
    expect(text()).toContain('Todavía estamos guardando');
    expect(text()).toContain('Por ahora no vemos compras de este cliente.');
    fixture.componentRef.setInput('customerId', 8);
    await fixture.whenStable();
    http.expectOne(URL.replace('/7/', '/8/')).flush({ data: [], meta: { next_cursor: null } });
    await fixture.whenStable();
    expect(text().trim()).toBe('');
  });

  it('al abrir una compra muestra sus productos, y enlaza el que existe en la tienda solo a quien puede verlo', async () => {
    await create([ARCHIVE, CUSTOMERS]);
    await answer(URL, { data: [purchase(2)], meta: {} });
    expect(button('FV-2').getAttribute('aria-controls')).toBeNull();
    button('FV-2').click();
    await answer(`${URL}/3/2`, {
      data: {
        ...purchase(2),
        lines: [
          { row_number: 5, sku: 'A', name: 'Café', quantity: 1.5, unit_price: 1000, total: 1500, product: { id: 9, name: 'Café de origen' } },
          { row_number: 6, sku: null, name: 'Té', quantity: null, unit_price: 700, total: null, product: null },
        ],
        lines_note: null,
      },
    });
    for (const shown of ['Café', 'SKU A', 'Cant. 1,5', '$1000', '$1500', 'Té', 'Precio $700']) expect(text()).toContain(shown);
    expect(text()).not.toContain('× $700');
    expect(button('FV-2').getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(button('FV-2').getAttribute('aria-controls')!)).not.toBeNull();
    expect(fixture.nativeElement.querySelector('a')).toBeNull();
    permissions.update((all) => [...all, 'store:products:read']);
    await fixture.whenStable();
    button('FV-2').click();
    await fixture.whenStable();
    expect(text()).not.toContain('Té');
    button('FV-2').click();
    await answer(`${URL}/3/2`, { data: { ...purchase(2), lines: [{ row_number: 5, sku: 'A', name: 'Café', quantity: 1, unit_price: 1, total: 1, product: { id: 9, name: 'x' } }], lines_note: null } });
    expect(fixture.nativeElement.querySelector('a').getAttribute('href')).toBe('/admin/products/edit/9');
  });

  it('una compra sin productos lo dice, y una que no abre se puede reintentar', async () => {
    await create([ARCHIVE, CUSTOMERS]);
    await answer(URL, { data: [purchase(2)], meta: {} });
    button('FV-2').click();
    http.expectOne(`${URL}/3/2`).flush(null, { status: 503, statusText: 'x' });
    await fixture.whenStable();
    expect(text()).toContain('No pudimos abrir esta compra.');
    button('Reintentar').click();
    await answer(`${URL}/3/2`, { data: { ...purchase(2), lines: [], lines_note: 'El archivo no trae los productos de esta compra.' } });
    expect(text()).toContain('El archivo no trae los productos de esta compra.');
  });

  it('«Ver más compras» trae las siguientes; si falla deja las que hay y se puede reintentar', async () => {
    await create([ARCHIVE, CUSTOMERS]);
    await answer(URL, { data: [purchase(2)], meta: { next_cursor: 'abc' } });
    button('Ver más compras').click();
    http.expectOne(`${URL}?cursor=abc`).flush(null, { status: 503, statusText: 'x' });
    await fixture.whenStable();
    expect(text()).toContain('FV-2');
    expect(text()).toContain('No pudimos cargar las compras anteriores.');
    button('Reintentar').click();
    await answer(`${URL}?cursor=abc`, { data: [purchase(3)], meta: { next_cursor: null } });
    expect(text()).toContain('FV-2');
    expect(text()).toContain('FV-3');
    expect(text()).not.toContain('No pudimos');
  });

  it('al pasar a otro cliente no quedan las compras del anterior, y un 403 esconde el bloque', async () => {
    await create([ARCHIVE, CUSTOMERS]);
    const late = http.expectOne(URL);
    fixture.componentRef.setInput('customerId', 8);
    await fixture.whenStable();
    late.flush({ data: [purchase(2)], meta: {} });
    http.expectOne(URL.replace('/7/', '/8/')).flush(null, { status: 403, statusText: 'x' });
    await fixture.whenStable();
    expect(text().trim()).toBe('');
  });
});
