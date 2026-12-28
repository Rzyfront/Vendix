import { EnvironmentProviders, NO_ERRORS_SCHEMA, Provider, Type, signal } from '@angular/core';
import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Actions } from '@ngrx/effects';
import { provideMockStore } from '@ngrx/store/testing';
import { EMPTY, of } from 'rxjs';

import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent, DialogService, IconComponent, ToastService } from '../../../shared/components/index';
import type { ImportTargetKey } from '../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../shared/pipes/currency';
import { ImportLauncher } from '../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  chooseAction,
  importButton,
  importEntryProviders,
  importNotice,
  launchTargets,
  menuLabels,
  openActionsMenu,
  runningLine,
  settle,
} from '../../../shared/testing/import-entry.testing';
import { AccountCreateComponent } from './accounting/components/chart-of-accounts/account-create/account-create.component';
import { ChartOfAccountsComponent } from './accounting/components/chart-of-accounts/chart-of-accounts.component';
import { JournalEntryCreateComponent } from './accounting/components/journal-entries/journal-entry-create/journal-entry-create.component';
import { JournalEntriesComponent } from './accounting/components/journal-entries/journal-entries.component';
import { PayablesComponent } from './accounting/components/payables/payables.component';
import { ReceivablesComponent } from './accounting/components/receivables/receivables.component';
import { AccountingService } from './accounting/services/accounting.service';
import { CarteraService } from './accounting/services/cartera.service';
import {
  selectAccounts,
  selectAccountsLoading,
  selectAdvancedFilters,
  selectEntries,
  selectEntriesLoading,
  selectEntriesMeta,
  selectPage,
} from './accounting/state/selectors/accounting.selectors';
import { EMPTY_ADVANCED_FILTERS } from './accounting/components/journal-entries/journal-entry-advanced-filters/journal-entry-advanced-filters.model';
import { DataCollectionTemplatesService } from './data-collection/services/data-collection-templates.service';
import { MetadataFieldsService } from './data-collection/services/metadata-fields.service';
import { PurchaseOrdersService, SuppliersService } from './inventory/services';
import { SupplierListComponent } from './inventory/suppliers/components/supplier-list/supplier-list.component';
import { PurchaseOrderListComponent } from './orders/purchase-orders/components/purchase-order-list.component';
import { PurchaseOrderPrintService } from './orders/purchase-orders/services/purchase-order-print.service';
import { PriceTiersListPageComponent } from './price-tiers/pages/price-tiers-list-page/price-tiers-list-page.component';
import { PriceTierCacheService, PriceTiersService } from './price-tiers/services';
import { ServiceStationsPageComponent } from './reservations/components/service-stations/service-stations-page.component';
import { ServiceStationsService } from './reservations/components/service-stations/service-stations.service';
import { ReservationsService } from './reservations/services/reservations.service';
import { MenusListPageComponent } from './restaurant-ops/menus/pages/menus-list-page/menus-list-page.component';
import { MenusService } from './restaurant-ops/menus/services';
import { RecipesListPageComponent } from './restaurant-ops/recipes/pages/recipes-list-page/recipes-list-page.component';
import { RecipesService } from './restaurant-ops/recipes/services';
import { ShippingMethodsService } from './settings/shipping/services/shipping-methods.service';

const ENTRIES = ['store:accounting:journal_entries:create', 'store:accounting:journal_entries:post'];
const BANK_EXPORT = 'store:accounts_payable:export';

const page = () => of({ data: [], total: 0, meta: { total: 0, page: 1, limit: 10, totalPages: 0 } });
const list = { listPaginated: page, getStats: () => EMPTY };

interface ListCase {
  name: string;
  component: Type<unknown>;
  target: ImportTargetKey;
  /** What §5.5 asks to load this module. */
  load: readonly string[];
  /** Other permissions of the person, for the actions the list already has. */
  also?: readonly string[];
  /** What the person sees today, in order. */
  today: readonly string[];
  /** The same place once the module is turned on. */
  withImport: readonly string[];
  providers: (Provider | EnvironmentProviders)[];
  /** Its «create» window, which is not what is tested here. */
  modal?: Type<unknown>;
}

/** Rule 2: the lists with several actions keep them in the menu. */
const MENU: readonly ListCase[] = [
  {
    name: 'Proveedores',
    component: SupplierListComponent,
    target: 'suppliers',
    load: ['store:inventory:suppliers:create'],
    today: ['Refrescar', 'Nuevo Proveedor'],
    withImport: ['Refrescar', 'Nuevo Proveedor', 'Importar'],
    providers: [],
  },
  {
    name: 'Recetas',
    component: RecipesListPageComponent,
    target: 'recipes',
    load: ['store:recipes:create'],
    today: ['Refrescar', 'Nueva Receta'],
    withImport: ['Refrescar', 'Nueva Receta', 'Importar'],
    providers: [{ provide: RecipesService, useValue: list }],
  },
  {
    name: 'Menús',
    component: MenusListPageComponent,
    target: 'menu_items',
    load: ['store:menus:update'],
    today: ['Refrescar', 'Nueva Carta'],
    withImport: ['Refrescar', 'Nueva Carta', 'Importar'],
    providers: [{ provide: MenusService, useValue: list }],
  },
  {
    name: 'Listas de precio',
    component: PriceTiersListPageComponent,
    target: 'price_tier_overrides',
    load: ['store:price-tiers:create'],
    today: ['Refrescar', 'Nueva Tarifa'],
    withImport: ['Refrescar', 'Nueva Tarifa', 'Importar'],
    providers: [
      { provide: PriceTiersService, useValue: list },
      { provide: PriceTierCacheService, useValue: {} },
    ],
  },
];

const cartera = {
  provide: CarteraService,
  useValue: {
    getReceivables: page,
    getPayables: page,
    getArDashboard: () => of({ data: null }),
    getApDashboard: () => of({ data: null }),
  },
};
const accountingState = [
  provideMockStore({
    selectors: [
      { selector: selectAccounts, value: [] },
      { selector: selectAccountsLoading, value: false },
      { selector: selectEntries, value: [] },
      { selector: selectEntriesLoading, value: false },
      { selector: selectEntriesMeta, value: null },
      { selector: selectPage, value: 1 },
      { selector: selectAdvancedFilters, value: { ...EMPTY_ADVANCED_FILTERS } },
    ],
  }),
  {
    provide: AccountingService,
    useValue: {
      getEntrySourceSummary: () => of({ data: { total: 0, without_source: 0, manual: 0 } }),
      getSourceDocumentTypes: () => of({ data: [] }),
    },
  },
];

/** Rules 3 and 4: the button the list has stays direct; «Importar» goes to its left. */
const BUTTON: readonly ListCase[] = [
  {
    name: 'Asientos',
    component: JournalEntriesComponent,
    target: 'journal_entries',
    load: ENTRIES,
    today: ['Nuevo Asiento'],
    withImport: ['Importar', 'Nuevo Asiento'],
    providers: accountingState,
    modal: JournalEntryCreateComponent,
  },
  {
    name: 'Plan de cuentas',
    component: ChartOfAccountsComponent,
    target: 'chart_of_accounts',
    load: ['store:accounting:chart_of_accounts:create', 'store:accounting:chart_of_accounts:update'],
    today: ['Nueva Cuenta'],
    withImport: ['Importar', 'Nueva Cuenta'],
    providers: accountingState,
    modal: AccountCreateComponent,
  },
  {
    name: 'Compras',
    component: PurchaseOrderListComponent,
    target: 'purchase_orders',
    load: ['store:orders:purchase_orders:create'],
    today: ['Nueva Orden de Compra'],
    withImport: ['Importar', 'Nueva Orden de Compra'],
    providers: [
      { provide: PurchaseOrdersService, useValue: { getPurchaseOrders: page } },
      { provide: SuppliersService, useValue: { getSuppliers: page } },
      { provide: PurchaseOrderPrintService, useValue: {} },
    ],
  },
  {
    name: 'Cuentas por cobrar',
    component: ReceivablesComponent,
    target: 'receivables_opening',
    load: ['store:accounts_receivable:import_opening', ...ENTRIES],
    today: [],
    withImport: ['Importar'],
    providers: [cartera],
  },
  {
    name: 'Cuentas por pagar',
    component: PayablesComponent,
    target: 'payables_opening',
    load: ['store:accounts_payable:import_opening', ...ENTRIES],
    also: [BANK_EXPORT],
    today: ['Archivo bancario'],
    withImport: ['Importar', 'Archivo bancario'],
    providers: [cartera],
  },
  {
    name: 'Estaciones',
    component: ServiceStationsPageComponent,
    target: 'service_stations',
    load: ['store:reservations:update'],
    today: ['Ver plantillas', 'Diseñar plantilla de estación', 'Reglas por tipo', 'Nueva Estación', 'Nuevo Ingreso'],
    withImport: [
      'Ver plantillas',
      'Diseñar plantilla de estación',
      'Reglas por tipo',
      'Importar',
      'Nueva Estación',
      'Nuevo Ingreso',
    ],
    providers: [
      { provide: Actions, useValue: EMPTY },
      {
        provide: ServiceStationsService,
        useValue: { list: page, getServiceOptions: () => of([]) },
      },
      { provide: ReservationsService, useValue: { getProviders: () => of([]) } },
      { provide: DataCollectionTemplatesService, useValue: { getAll: () => of([]) } },
      { provide: MetadataFieldsService, useValue: {} },
      { provide: ShippingMethodsService, useValue: {} },
      { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota'), pos: signal(null) } },
    ],
  },
];

/**
 * Como persona de la tienda, en la lista de cada módulo, quiero traer mi
 * archivo con «Importar» sin que cambie lo que ya uso.
 */
describe('«Importar» en los módulos sin carga con plantilla (u5-09)', () => {
  let fixture: ComponentFixture<unknown>;
  let restore: () => void = () => undefined;

  async function render(
    item: ListCase,
    permissions: readonly string[] = [IMPORTS_USE, ...item.load, ...(item.also ?? [])],
  ): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [item.component],
      providers: [
        ...importEntryProviders(permissions),
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: DialogService, useValue: {} },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: String,
            currencySymbol: signal('$'),
            currencyCode: signal('COP'),
            currencyDecimals: signal(0),
            currencyFormatStyle: signal('dot_comma'),
          },
        },
        ...item.providers,
      ],
    });
    if (item.modal) {
      TestBed.overrideComponent(item.component, {
        remove: { imports: [item.modal] },
        add: { schemas: [NO_ERRORS_SCHEMA] },
      });
    }
    fixture = TestBed.createComponent(item.component);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  const clean = () => {
    localStorage.clear();
    sessionStorage.clear();
  };
  beforeEach(clean);
  afterEach(() => {
    restore();
    restore = () => undefined;
    fixture?.destroy();
    clean();
  });

  /** Direct buttons of the list or of its header, in the order they are seen. */
  const actions = (root: HTMLElement): HTMLButtonElement[] =>
    Array.from(
      root.querySelectorAll<HTMLButtonElement>(
        'app-sticky-header [data-action-id] button, app-list-search-bar app-button button, app-list-search-bar .actions-trigger, vendix-puc-tree [pucTreeActions] button',
      ),
    ).filter((button) => !button.closest('vendix-journal-entry-advanced-filters'));
  const nameOf = (button: HTMLElement) =>
    button.getAttribute('aria-label') ||
    (button.querySelector('span.hidden') ?? button).textContent!.trim().replace(/\s+/g, ' ');
  const names = (root: HTMLElement) => actions(root).map(nameOf);
  const iconIn = (button: HTMLElement) =>
    fixture.debugElement
      .queryAll(By.directive(IconComponent))
      .filter((icon) => button.contains(icon.nativeElement as Node))
      .map((icon) => (icon.componentInstance as IconComponent).name());
  const find = (root: HTMLElement) => actions(root).find((button) => nameOf(button) === 'Importar');

  for (const item of [...MENU, ...BUTTON]) {
    describe(item.name, () => {
      const inMenu = MENU.includes(item);
      const seen = async (root: HTMLElement) =>
        inMenu ? menuLabels(await openActionsMenu(fixture)) : names(root);

      it('hoy queda igual que siempre y sin aviso', async () => {
        const root = await render(item);
        expect(await seen(root)).toEqual([...item.today]);
        expect(importNotice(root)).toBeNull();
      });

      it('al encenderse, «Importar» va en su lugar, con el aviso y sin línea en curso', async () => {
        restore = launchTargets([item.target]);
        const root = await render(item);
        expect(await seen(root)).toEqual([...item.withImport]);
        expect(importNotice(root)).not.toBeNull();
        expect(importNotice(root)!.closest('app-modal')).toBeNull();
        TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
        expect(runningLine(root)).toBeNull();
        if (inMenu) {
          expect(importButton(root)).withContext('no se repite fuera del menú').toBeNull();
        } else {
          const button = find(root)!;
          expect(iconIn(button)).toEqual(['upload-cloud']);
          expect(button.getAttribute('aria-label')).toBe('Importar');
          expect(button.disabled).toBeFalse();
          // Estaciones lo lleva en su cabecera, con el tamaño de las otras acciones.
          if (importButton(root)) {
            const look = fixture.debugElement
              .queryAll(By.directive(ButtonComponent))
              .map((entry) => entry.nativeElement.contains(button) && (entry.componentInstance as ButtonComponent))
              .find((entry) => !!entry) as ButtonComponent;
            expect([look.variant(), look.size()]).toEqual(['outline', 'sm']);
          } else expect(item.target).toBe('service_stations');
        }
      });

      it('abre el importador con su módulo', async () => {
        restore = launchTargets([item.target]);
        const root = await render(item);
        const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
        if (inMenu) await chooseAction(fixture, 'Importar');
        else find(root)!.click();
        expect(open).toHaveBeenCalledOnceWith({ target: item.target });
      });

      it('el aviso también abre el importador con su módulo (u5-31)', async () => {
        restore = launchTargets([item.target]);
        const root = await render(item);
        const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
        importNotice(root)!.querySelector<HTMLButtonElement>('.dismissible-banner__text--action')!.click();
        expect(open).toHaveBeenCalledOnceWith({ target: item.target });
      });

      it('sin poder usar el importador, o sin poder cargar este módulo, no sale', async () => {
        restore = launchTargets([item.target]);
        const also = item.also ?? [];
        for (const permissions of [[...item.load, ...also], [IMPORTS_USE, ...item.load.slice(1), ...also]]) {
          const root = await render(item, permissions);
          expect(await seen(root)).toEqual([...item.today]);
          expect(importNotice(root)).toBeNull();
          fixture.destroy();
          TestBed.resetTestingModule();
        }
      });
    });
  }

  it('en Estaciones va con borde y «Nuevo Ingreso» sigue siendo el único botón sólido', async () => {
    restore = launchTargets(['service_stations']);
    await render(BUTTON.find((item) => item.target === 'service_stations')!);
    const header = (fixture.componentInstance as ServiceStationsPageComponent).headerActions();
    expect(header.find((action) => action.label === 'Importar')?.variant).toBe('outline');
    expect(header.filter((action) => action.variant === 'primary').map((action) => action.label)).toEqual(['Nuevo Ingreso']);
  });

  it('en Proveedores de solo lectura (los lleva la organización) no sale', async () => {
    restore = launchTargets(['suppliers']);
    const root = await render(MENU[0]);
    fixture.componentRef.setInput('canMutate', false);
    await settle(fixture);
    expect(root.textContent).not.toContain('Importar');
    expect(importNotice(root)).toBeNull();
  });

  it('lo demás hace lo de siempre: «Nuevo Proveedor» crea y «Nuevo Asiento» abre su ventana', async () => {
    restore = launchTargets(['suppliers', 'journal_entries']);
    await render(MENU[0]);
    let created = 0;
    (fixture.componentInstance as SupplierListComponent).create.subscribe(() => created++);
    await chooseAction(fixture, 'Nuevo Proveedor');
    expect(created).toBe(1);
    fixture.destroy();
    TestBed.resetTestingModule();

    const root = await render(BUTTON[0]);
    actions(root)
      .find((button) => nameOf(button) === 'Nuevo Asiento')!
      .click();
    expect((fixture.componentInstance as JournalEntriesComponent).is_create_modal_open()).toBeTrue();
  });
});
