import { CUSTOM_ELEMENTS_SCHEMA, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ProductListComponent } from './product-list.component';
import {
  ScrollableTabsComponent,
  IconComponent,
} from '../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  answerActive,
  chooseAction,
  importEntryProviders,
  importNotice,
  menuLabels,
  openActionsMenu,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import { ProductQueryDto } from '../../interfaces';

// QUI-1315 · Como administrador de la tienda, quiero filtrar la lista de
// productos con un solo toque por naturaleza (Todos/Venta/Insumos/Uso interno)
// y por mis categorías principales, para encontrar rápido lo que más vendo.
describe('ProductListComponent · filtros rápidos (QUI-1315)', () => {
  let fixture: ComponentFixture<ProductListComponent>;
  let component: ProductListComponent;
  let root: HTMLElement;
  let emitted: Partial<ProductQueryDto>[];
  let searches: string[];
  let retries: number;

  const TOP = [
    { id: 7, name: 'Postres' },
    { id: 3, name: 'Bebidas' },
  ];

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ProductListComponent],
      providers: [
        { provide: AuthFacade, useValue: { isHospitality: signal(false), userPermissions: signal([]) } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (value: number) => String(value) },
        },
      ],
    })
      // Solo la fila de filtros se renderiza de verdad: el resto de la
      // pantalla (tarjeta, buscador, tabla) no es lo que se prueba aquí.
      .overrideComponent(ProductListComponent, {
        set: {
          imports: [ScrollableTabsComponent, IconComponent],
          schemas: [CUSTOM_ELEMENTS_SCHEMA],
        },
      })
      .compileComponents();

    fixture = TestBed.createComponent(ProductListComponent);
    component = fixture.componentInstance;
    root = fixture.nativeElement as HTMLElement;
    emitted = [];
    searches = [];
    retries = 0;
    component.filter.subscribe((query) => emitted.push(query));
    component.search.subscribe((term) => searches.push(term));
    component.retryTopCategories.subscribe(() => retries++);
    fixture.componentRef.setInput('natureCounts', {
      sale: 10,
      supply: 4,
      internal_use: 1,
    });
    fixture.componentRef.setInput('topCategories', TOP);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  const pills = () =>
    Array.from(root.querySelectorAll<HTMLButtonElement>('button.scrollable-tab'));
  const pill = (label: string) =>
    pills().find((b) => b.textContent!.trim().startsWith(label))!;
  const activeLabels = () =>
    pills()
      .filter((b) => b.classList.contains('scrollable-tab--active'))
      .map((b) => b.textContent!.trim());
  const tap = (label: string) => {
    pill(label).click();
    fixture.detectChanges();
  };
  const lastQuery = () => emitted[emitted.length - 1];

  // e2-11 · Como dueño, quiero ver solo lo que trajo una importación y volver a
  // ver todo con un toque.
  describe('«Ver lo importado»', () => {
    const RUN = '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b';
    const chip = () => root.querySelector('app-import-run-chip');
    beforeEach(() => {
      fixture.componentRef.setInput('urlState', { search: '', filters: { import_run: RUN }, page: 1, limit: 10 });
      fixture.detectChanges();
    });

    it('la lista filtrada muestra el chip y no se cree vacía', () => {
      expect((chip() as unknown as { publicId: string }).publicId).toBe(RUN);
      expect(component.hasFilters).toBeTrue();
    });

    it('otro filtro se suma: la importación sigue', () => {
      tap('Postres');
      expect(lastQuery()).toEqual(jasmine.objectContaining({ category_id: 7, import_run: RUN }));
      expect(chip()).not.toBeNull();
    });

    it('quitar el chip deja los demás filtros', () => {
      tap('Postres');
      chip()!.dispatchEvent(new CustomEvent('removed'));
      fixture.detectChanges();
      expect(chip()).toBeNull();
      expect(lastQuery().import_run).toBeUndefined();
      expect(lastQuery().category_id).toBe(7);
    });

    it('«Limpiar» también la quita', () => {
      component.clearFilters();
      fixture.detectChanges();
      expect(chip()).toBeNull();
    });
  });

  it('pone la fila sin padding, directamente en la tarjeta', () => {
    const row = root.querySelector('app-scrollable-tabs')!;
    expect(row.parentElement!.tagName).toBe('APP-CARD');
    expect(root.querySelector('.md\\:px-6.pt-1')).toBeNull();
  });

  it('corta con «…» el nombre largo de una categoría y lo muestra completo en el title', () => {
    const longName = 'Repuestos y accesorios para motocicletas de alto cilindraje';
    fixture.componentRef.setInput('topCategories', [{ id: 9, name: longName }]);
    fixture.detectChanges();
    const category = pill('Repuestos');
    expect(category.getAttribute('title')).toBe(longName);
    expect(
      category.querySelector('.scrollable-tab__label--truncate'),
    ).not.toBeNull();
    expect(pill('Venta').hasAttribute('title')).toBeFalse();
  });

  it('la categoría elegida se anuncia como pulsada (aria-pressed)', () => {
    tap('Postres');
    expect(pill('Postres').getAttribute('aria-pressed')).toBe('true');
    expect(pill('Bebidas').getAttribute('aria-pressed')).toBe('false');
    // La naturaleza activa (Venta) también se anuncia; las demás no.
    expect(pill('Venta').getAttribute('aria-pressed')).toBe('true');
    expect(pill('Todos').getAttribute('aria-pressed')).toBe('false');
  });

  it('muestra en una sola fila la naturaleza y luego las categorías principales, separadas', () => {
    expect(pills().map((b) => b.textContent!.trim())).toEqual([
      'Todos (15)',
      'Venta (10)',
      'Insumos (4)',
      'Uso interno (1)',
      'Postres',
      'Bebidas',
    ]);
    const dividers = root.querySelectorAll('.scrollable-tabs-divider');
    expect(dividers.length).toBe(1);
    expect((dividers[0].nextElementSibling as HTMLElement).textContent!.trim()).toBe(
      'Postres',
    );
    expect(activeLabels()).toEqual(['Venta (10)']);
  });

  it('tocar una categoría filtra con el mismo category_id del menú y conserva la naturaleza', () => {
    tap('Postres');

    expect(lastQuery()).toEqual({ category_id: 7, usage_nature: 'sale' });
    expect(component.filterValues()['category_id']).toBe('7');
    expect(activeLabels()).toEqual(['Venta (10)', 'Postres']);
  });

  it('tocar la misma categoría otra vez la quita', () => {
    tap('Postres');
    tap('Postres');

    expect(lastQuery()).toEqual({ usage_nature: 'sale' });
    expect(component.filterValues()['category_id']).toBeUndefined();
    expect(activeLabels()).toEqual(['Venta (10)']);
  });

  it('tocar otra categoría la reemplaza (una sola a la vez)', () => {
    tap('Postres');
    tap('Bebidas');

    expect(lastQuery()).toEqual({ category_id: 3, usage_nature: 'sale' });
    expect(activeLabels()).toEqual(['Venta (10)', 'Bebidas']);
  });

  it('se combina con la naturaleza: cambiar a Insumos conserva la categoría', () => {
    tap('Postres');
    tap('Insumos');

    expect(lastQuery()).toEqual({ category_id: 7, usage_nature: 'supply' });
    expect(activeLabels()).toEqual(['Insumos (4)', 'Postres']);
  });

  it('«Todos» quita la categoría y la naturaleza', () => {
    tap('Postres');
    tap('Todos');

    expect(lastQuery()).toEqual({});
    expect(component.filterValues()['category_id']).toBeUndefined();
    expect(activeLabels()).toEqual(['Todos (15)']);
  });

  it('se combina con la búsqueda: tocar una categoría no borra lo buscado', () => {
    component.onSearchChange('pan');
    tap('Bebidas');

    expect(searches).toEqual(['pan']);
    expect(component.searchTerm).toBe('pan');
    expect(lastQuery()).toEqual({ category_id: 3, usage_nature: 'sale' });
  });

  it('la categoría elegida en el menú de opciones se marca en la fila', () => {
    component.onFilterChange({ category_id: '3' });
    fixture.detectChanges();

    expect(lastQuery()).toEqual({ category_id: 3, usage_nature: 'sale' });
    expect(activeLabels()).toEqual(['Venta (10)', 'Bebidas']);
  });

  it('«Limpiar todo» del menú también quita la categoría de la fila', () => {
    tap('Postres');
    component.clearFilters();
    fixture.detectChanges();

    expect(lastQuery()).toEqual({ usage_nature: 'sale' });
    expect(activeLabels()).toEqual(['Venta (10)']);
  });

  it('mientras cargan las categorías, muestra un esqueleto y la naturaleza sigue funcionando', () => {
    fixture.componentRef.setInput('topCategories', []);
    fixture.componentRef.setInput('topCategoriesStatus', 'loading');
    fixture.detectChanges();

    expect(root.querySelector('[data-testid="top-categories-loading"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="top-categories-retry"]')).toBeNull();
    tap('Insumos');
    expect(lastQuery()).toEqual({ usage_nature: 'supply' });
  });

  it('si fallan las categorías, ofrece reintentar sin romper la fila ni la lista', () => {
    fixture.componentRef.setInput('topCategories', []);
    fixture.componentRef.setInput('topCategoriesStatus', 'error');
    fixture.componentRef.setInput('products', [
      { id: 1, name: 'Pan', base_price: 1000, state: 'active' },
    ]);
    fixture.detectChanges();

    expect(root.querySelector('[data-testid="top-categories-loading"]')).toBeNull();
    const retry = root.querySelector<HTMLButtonElement>(
      '[data-testid="top-categories-retry"]',
    )!;
    expect(retry.textContent!.trim()).toBe('Reintentar categorías');
    retry.click();
    expect(retries).toBe(1);
    expect(root.querySelector('app-responsive-data-view')).not.toBeNull();
    expect(pills().map((b) => b.textContent!.trim())[0]).toBe('Todos (15)');
  });

  // QUI-1331 · al volver de un producto la pantalla se ve igual que al salir.
  it('pinta el buscador, el menú y la fila con lo que dice la URL, sin volver a pedir la lista', () => {
    fixture.componentRef.setInput('urlState', {
      search: 'pan',
      filters: { state: 'active', category_id: 3, is_lodging: false },
      page: 2,
      limit: 10,
    });
    fixture.detectChanges();

    expect(component.searchTerm).toBe('pan');
    expect(component.filterValues()).toEqual({
      state: 'active',
      category_id: '3',
      is_lodging: 'exclude',
    });
    expect(activeLabels()).toEqual(['Todos (15)', 'Bebidas']);
    expect(emitted).toEqual([]);
    expect(searches).toEqual([]);

    // Un filtro nuevo se suma a los restaurados, no los pierde.
    tap('Insumos');
    expect(lastQuery()).toEqual({
      state: 'active' as ProductQueryDto['state'],
      category_id: 3,
      usage_nature: 'supply',
      is_lodging: false,
    });
  });

  // QUI-1459 · cuánto queda, en lugar de la marca.
  it('cambia la columna Marca por Existencias, entre Precio y Unidad de medida', () => {
    const labels = () => component.tableColumns().map((c) => c.label);
    expect(labels()).not.toContain('Marca');
    expect(component.filterConfigs().map((f) => f.label)).toContain('Marca');
    let at = labels().indexOf('Existencias');
    expect(labels().slice(at - 1, at + 2)).toEqual(['Precio', 'Existencias', 'Unidad de medida']);

    // Donde se muestra el costo, queda después del costo.
    fixture.componentRef.setInput('products', [
      { id: 1, name: 'Harina', base_price: 0, cost_price: 20, state: 'active',
        track_inventory: true, total_stock_available: 750, stock_uom: { code: 'g' } },
    ]);
    tap('Insumos');
    at = labels().indexOf('Existencias');
    expect(labels().slice(at - 2, at + 1)).toEqual(['Precio', 'Costo', 'Existencias']);
    expect(component.rows()[0].stock_display.label).toBe('750 g');
    expect(component.cardConfig().footerSecondary?.label).toBe('Existencias');
  });

  // QUI-1209 · la misma puerta que la edición masiva: solo quien puede editar.
  it('«Impuestos por Excel» solo aparece con permiso de edición y abre el modal', () => {
    const actions = () => component.dropdownActions().map((a) => a.action);
    fixture.componentRef.setInput('canBulkEdit', false);
    expect(actions()).not.toContain('tax-excel');
    fixture.componentRef.setInput('canBulkEdit', true);
    expect(actions()).toContain('tax-excel');
    let opened = 0;
    component.taxExcel.subscribe(() => opened++);
    component.onActionClick('tax-excel');
    expect(opened).toBe(1);
  });
});

// Como administrador de una tienda, en Productos > Acciones, quiero traer mis
// productos con el importador o con la plantilla de siempre, para escoger la
// que me sirva sin confundirlas.
describe('ProductListComponent · Importar y Carga con plantilla (u5-08)', () => {
  let fixture: ComponentFixture<ProductListComponent>;

  async function render(
    permissions: readonly string[] = [IMPORTS_USE, 'store:products:create'],
  ): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [ProductListComponent],
      providers: importEntryProviders(permissions),
    });
    fixture = TestBed.createComponent(ProductListComponent);
    fixture.componentRef.setInput('canCreate', permissions.includes('store:products:create'));
    fixture.componentRef.setInput('canBulkEdit', true);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('orden final del menú, con «Nuevo Producto» primero y ningún icono repetido', async () => {
    await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Nuevo Producto',
      'Importar',
      'Carga con plantilla',
      'Carga de Imágenes',
      'Edición masiva',
      // develop: «Impuestos por Excel» va junto a «Edición masiva» (mismo permiso).
      'Impuestos por Excel',
      'Descargar Plantilla con Productos Actuales',
    ]);
    const icons = fixture.componentInstance.dropdownActions().map((a) => a.icon);
    expect(icons).toEqual(['plus', 'upload-cloud', 'file-spreadsheet', 'image', 'list-checks', 'percent', 'download']);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it('sin permiso para usar el importador queda solo «Carga con plantilla», sin aviso', async () => {
    const root = await render(['store:products:create']);
    const labels = menuLabels(await openActionsMenu(fixture));
    expect(labels).not.toContain('Importar');
    expect(labels).toContain('Carga con plantilla');
    expect(importNotice(root)).toBeNull();
  });

  it('sin permiso para crear productos no hay ninguna de las dos', async () => {
    await render([IMPORTS_USE]);
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Carga de Imágenes',
      'Edición masiva',
      'Impuestos por Excel',
      'Descargar Plantilla con Productos Actuales',
    ]);
  });

  it('«Importar» abre el importador; las cargas de siempre abren sus modales', async () => {
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    const emitted: string[] = [];
    fixture.componentInstance.bulkUpload.subscribe(() => emitted.push('plantilla'));
    fixture.componentInstance.bulkImageUpload.subscribe(() => emitted.push('imágenes'));

    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'products' });
    expect(emitted).toEqual([]);
    await chooseAction(fixture, 'Carga con plantilla');
    await chooseAction(fixture, 'Carga de Imágenes');
    expect(emitted).toEqual(['plantilla', 'imágenes']);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('el aviso abre el importador, y la línea sale con una importación de productos en curso', async () => {
    const root = await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    importNotice(root)!.querySelector<HTMLButtonElement>('button.dismissible-banner__text')!.click();
    expect(open).toHaveBeenCalledOnceWith({ target: 'products' });

    answerActive([{ lock_type: 'products', status: 'applying', public_id: 'run-9' }]);
    await settle(fixture);
    expect(runningLine(root)!.querySelector('a')!.getAttribute('href')).toBe('/admin/settings/imports/run-9');
  });
});
