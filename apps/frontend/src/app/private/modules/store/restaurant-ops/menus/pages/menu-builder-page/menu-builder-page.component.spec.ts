import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { DragDropModule } from '@angular/cdk/drag-drop';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';

import { MenuBuilderPageComponent } from './menu-builder-page.component';
import { MenusService } from '../../services';
import { ProductsService } from '../../../../products/services/products.service';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../../../shared/pipes/currency';
import {
  DialogService,
  ToastService,
} from '../../../../../../../shared/components/index';
import type { MenuFull, MenuSection, MenuSectionItem } from '../../interfaces';
import { PanelClockPipe } from '../../../../../../../shared/pipes/panel-clock.pipe';

/**
 * QUI-862 — la fila de cada producto de la carta (Operaciones → Cartas) no
 * mostraba el precio. Se renderiza la plantilla real del builder con el pipe de
 * moneda de Vendix; el resto de hijos queda como elementos sin comportamiento
 * (NO_ERRORS_SCHEMA), que basta para medir la fila `mb-item`.
 */
describe('MenuBuilderPageComponent — precio de cada producto (QUI-862)', () => {
  let fixture: ComponentFixture<MenuBuilderPageComponent>;
  let currencyFormat: jasmine.SpyObj<CurrencyFormatService>;

  const item = (
    id: number,
    product: MenuSectionItem['product'] | null,
  ): MenuSectionItem => ({
    id,
    menu_section_id: 1,
    product_id: id,
    sort_order: id,
    ...(product === null ? {} : { product }),
  });

  const section = (id: number, items: MenuSectionItem[]): MenuSection => ({
    id,
    menu_id: 1,
    store_id: 1,
    name: `Sección ${id}`,
    sort_order: id,
    items,
  });

  const menu = (sections: MenuSection[]): MenuFull => ({
    id: 1,
    store_id: 1,
    name: 'Carta principal',
    is_active: true,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    sections,
    availability_windows: [],
  });

  beforeEach(async () => {
    // Formato del negocio de prueba: peso colombiano sin decimales y miles con
    // punto. Lo importante es que la cifra pase por CurrencyFormatService.
    currencyFormat = jasmine.createSpyObj<CurrencyFormatService>(
      'CurrencyFormatService',
      ['loadCurrency', 'format'],
    );
    currencyFormat.loadCurrency.and.returnValue(Promise.resolve(null));
    currencyFormat.format.and.callFake(
      (amount: number | string | null | undefined) =>
        `$${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 0 }).format(Number(amount))}`,
    );

    await TestBed.configureTestingModule({
      imports: [MenuBuilderPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: currencyFormat },
        {
          provide: MenusService,
          useValue: jasmine.createSpyObj('MenusService', ['getFull']),
        },
        {
          provide: ProductsService,
          useValue: { getProducts: () => of({ data: [] }) },
        },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error']),
        },
        {
          provide: DialogService,
          useValue: jasmine.createSpyObj('DialogService', ['confirm']),
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: { get: () => '1' } } },
        },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
      ],
    })
      .overrideComponent(MenuBuilderPageComponent, {
        set: {
          imports: [DragDropModule, CurrencyPipe, PanelClockPipe],
          schemas: [NO_ERRORS_SCHEMA],
        },
      })
      .compileComponents();

    // Sin ngOnInit: la carta se inyecta directa, sin cargas HTTP.
    spyOn(MenuBuilderPageComponent.prototype, 'ngOnInit');
    fixture = TestBed.createComponent(MenuBuilderPageComponent);
  });

  const render = async (m: MenuFull) => {
    fixture.componentInstance.menu.set(m);
    // `loadMenu` (omitido con ngOnInit) es quien expande las secciones.
    fixture.componentInstance.expandedSectionIds.set(
      new Set(m.sections.map((s) => s.id)),
    );
    fixture.detectChanges();
    await fixture.whenStable();
  };

  const rows = (): HTMLElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll('.mb-item'));

  const priceOf = (row: HTMLElement): string | null =>
    row.querySelector('.mb-item__price')?.textContent?.trim() ?? null;

  it('muestra el precio con el formato del negocio en cada producto de todas las secciones', async () => {
    await render(
      menu([
        section(1, [
          item(10, { id: 10, name: 'Bandeja paisa', base_price: '10000', final_price: 11900, is_sellable: true }),
          // Agotado sigue mostrando su precio.
          item(11, { id: 11, name: 'Ajiaco', base_price: '20000', final_price: '23800', is_sellable: false }),
        ]),
        section(2, [
          item(20, { id: 20, name: 'Combo almuerzo', base_price: '30000', final_price: 30000, is_sellable: true, is_combo: true }),
        ]),
      ]),
    );

    const all = rows();
    expect(all.length).toBe(3);
    expect(all.map(priceOf)).toEqual(['$11.900', '$23.800', '$30.000']);
    expect(currencyFormat.format).toHaveBeenCalledWith(11900, undefined);
    expect(currencyFormat.format).toHaveBeenCalledWith(23800, undefined);

    // A la derecha del nombre y antes de las acciones (agotado + quitar), sin
    // tocar el asa de arrastre.
    for (const row of all) {
      const price = row.querySelector('.mb-item__price')!;
      const name = row.querySelector('.mb-item__name')!;
      const actions = Array.from(row.querySelectorAll('app-button'));
      expect(actions.length).toBe(2);
      expect(
        name.compareDocumentPosition(price) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        price.compareDocumentPosition(actions[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(row.querySelector('[cdkDragHandle], .mb-handle')).not.toBeNull();
    }
  });

  it('un producto sin precio no rompe la fila y no cae al precio antes de impuestos', async () => {
    await render(
      menu([
        section(1, [
          // Sin final_price: no se inventa la cifra con base_price.
          item(30, { id: 30, name: 'Limonada', base_price: '4000', is_sellable: true }),
          // Snapshot sin producto: la fila cae al nombre de respaldo.
          item(31, null),
          // Precio 0 es un precio válido y se pinta.
          item(32, { id: 32, name: 'Agua de cortesía', base_price: '0', final_price: 0, is_sellable: true }),
        ]),
      ]),
    );

    const [noPrice, noProduct, zero] = rows();
    expect(priceOf(noPrice)).toBeNull();
    expect(noPrice.querySelector('.mb-item__name')?.textContent?.trim()).toBe('Limonada');
    expect(noPrice.querySelectorAll('app-button').length).toBe(2);

    expect(priceOf(noProduct)).toBeNull();
    expect(noProduct.querySelector('.mb-item__name')?.textContent?.trim()).toBe('#31');
    expect(noProduct.querySelectorAll('app-button').length).toBe(2);

    expect(priceOf(zero)).toBe('$0');
    expect(currencyFormat.format).not.toHaveBeenCalledWith(4000, undefined);
  });
});
