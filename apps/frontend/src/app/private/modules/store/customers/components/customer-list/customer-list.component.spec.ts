import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DianMunicipalityLookupService } from '../../../../../../shared/services/dian-municipality-lookup.service';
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
import { CrmSegmentsService } from '../../crm/shared/crm-segments.service';
import { CrmService } from '../../crm/shared/crm.service';
import { Customer } from '../../models/customer.model';
import { CustomerListComponent } from './customer-list.component';

/** QUI-1263: «Teléfono» of the list, in the table and in the mobile cards. */
describe('CustomerListComponent · Teléfono', () => {
  const customer = (id: number, contact: Partial<Customer>): Customer => ({
    id,
    first_name: 'Cliente',
    last_name: `${id}`,
    email: `c${id}@correo.co`,
    ...contact,
  });

  const viewed: number[] = [];

  async function render(customers: Customer[]): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [CustomerListComponent],
      deferBlockBehavior: DeferBlockBehavior.Manual,
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: String } },
        { provide: CrmService, useValue: { memberships: () => of([]) } },
        { provide: CrmSegmentsService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true, userPermissions: signal([]) } },
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: DianMunicipalityLookupService,
          useValue: { listDepartments: () => of([]), listByDepartment: () => of([]) },
        },
      ],
    });
    const fixture = TestBed.createComponent(CustomerListComponent);
    viewed.length = 0;
    fixture.componentInstance.viewDetail.subscribe((row) => viewed.push(row.id));
    fixture.componentRef.setInput('customers', customers);
    fixture.componentRef.setInput('totalItems', customers.length);
    fixture.detectChanges();
    await fixture.whenStable();
    for (const block of await fixture.getDeferBlocks()) await block.render(DeferBlockState.Complete);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const cases: Array<[string, Partial<Customer>, string, string[]]> = [
    ['solo usuario: muestra su @usuario', { phone: null, whatsapp_username: 'laura.g' }, '@laura.g', ['—']],
    ['teléfono vacío y usuario: muestra su @usuario', { phone: '', whatsapp_username: 'laura.g' }, '@laura.g', ['—']],
    ['teléfono y usuario: muestra el teléfono', { phone: '3001234567', whatsapp_username: 'laura.g' }, '3001234567', ['@laura.g']],
    ['ninguno: muestra «—»', { phone: null, whatsapp_username: null }, '—', ['@', 'Sin teléfono']],
  ];
  for (const [name, contact, shown, hidden] of cases) {
    it(name, async () => {
      const host = await render([customer(1, contact)]);
      const column = Array.from(host.querySelectorAll('app-table thead th')).findIndex(
        (th) => th.textContent?.trim() === 'Teléfono',
      );
      const cell = host.querySelectorAll('app-table tbody tr:first-child td')[column];
      const card = Array.from(host.querySelectorAll('app-item-list .detail-item')).find((item) =>
        item.textContent?.includes('Teléfono'),
      );
      for (const place of [cell, card]) {
        expect(place?.textContent).toContain(shown);
        for (const text of hidden) expect(place?.textContent).not.toContain(text);
      }
    });
  }

  it('QUI-1556: la fila y la tarjeta abren el detalle; el menú «⋯» no', async () => {
    const host = await render([customer(7, {})]);
    for (const row of ['app-table tbody tr', 'app-item-list .item-card']) {
      viewed.length = 0;
      host.querySelector<HTMLElement>(`${row} .row-actions-trigger`)!.click();
      expect(viewed).toEqual([]);
      host.querySelector<HTMLElement>(row)!.click();
      expect(viewed).toEqual([7]);
    }
  });
});

/**
 * Como administrador de una tienda, en Clientes > Acciones, quiero traer mis
 * clientes con el importador o con la plantilla de siempre, para escoger la que
 * me sirva sin confundirlas.
 */
describe('CustomerListComponent · Importar y Carga con plantilla (u5-08)', () => {
  const FULL = [IMPORTS_USE, 'store:customers:create', 'store:customers:update', 'store:crm_segments:manage'];
  let fixture: ComponentFixture<CustomerListComponent>;

  async function render(permissions: readonly string[]): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [CustomerListComponent],
      providers: [
        ...importEntryProviders(permissions),
        { provide: CrmService, useValue: { memberships: () => of([]) } },
        { provide: CrmSegmentsService, useValue: {} },
        { provide: ToastService, useValue: {} },
        {
          provide: DianMunicipalityLookupService,
          useValue: { listDepartments: () => of([]), listByDepartment: () => of([]) },
        },
      ],
    });
    fixture = TestBed.createComponent(CustomerListComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('e2-11: con la importación puesta muestra su chip; quitarlo o «Limpiar» avisa al padre', async () => {
    const host = await render([]);
    let removed = 0;
    fixture.componentInstance.importRunRemoved.subscribe(() => removed++);
    expect(host.querySelector('app-import-run-chip')).toBeNull();
    fixture.componentRef.setInput('importRun', '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b');
    await settle(fixture);
    const chip = host.querySelector('app-import-run-chip')!;
    expect(chip.textContent!.trim()).toBe('Importación');
    chip.querySelector('button')!.click();
    expect(removed).toBe(1);
    fixture.componentInstance.clearFilters();
    expect(removed).toBe(2);
  });

  it('e2-11: «Limpiar» quita la importación antes que los demás filtros', async () => {
    await render([]);
    const list = fixture.componentInstance;
    fixture.componentRef.setInput('importRun', '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b');
    await settle(fixture);
    const order: string[] = [];
    list.importRunRemoved.subscribe(() => order.push('import'));
    list.locationFilter.subscribe(() => order.push('location'));
    list.crmFilter.subscribe(() => order.push('crm'));
    list.clearFilters();
    expect(order).toEqual(['import', 'location', 'crm']);
  });

  it('e2-11: una importación sin clientes lo dice, sin invitar a crear uno', async () => {
    const host = await render([]);
    expect(host.textContent).toContain('Comienza creando un nuevo cliente.');
    fixture.componentRef.setInput('importRun', '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b');
    await settle(fixture);
    expect(host.textContent).toContain('Quita el filtro de la importación para ver los demás.');
    expect(host.textContent).not.toContain('Comienza creando un nuevo cliente.');
  });

  it('orden: Importar · Carga con plantilla · Cargar con IA · Edición masiva · Agregar a segmento · Nuevo Cliente', async () => {
    await render(FULL);
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Importar',
      'Carga con plantilla',
      'Cargar con IA',
      'Edición masiva',
      'Agregar a segmento',
      'Nuevo Cliente',
    ]);
    expect(fixture.componentInstance.dropdownActions().map((a) => a.icon)).toEqual([
      'upload-cloud',
      'file-spreadsheet',
      'sparkles',
      'list-checks',
      'user-plus',
      'plus',
    ]);
  });

  it('sin permiso para usar el importador o crear clientes no aparece «Importar» ni el aviso', async () => {
    for (const permissions of [['store:customers:create'], [IMPORTS_USE]]) {
      TestBed.resetTestingModule();
      const root = await render(permissions);
      expect(menuLabels(await openActionsMenu(fixture))).toEqual([
        'Carga con plantilla',
        'Cargar con IA',
        'Nuevo Cliente',
      ]);
      expect(importNotice(root)).toBeNull();
    }
  });

  it('cada opción abre lo suyo: el importador, el modal de plantilla y el de IA', async () => {
    await render(FULL);
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    const emitted: string[] = [];
    fixture.componentInstance.bulkUpload.subscribe(() => emitted.push('plantilla'));
    fixture.componentInstance.aiImport.subscribe(() => emitted.push('ia'));

    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'customers' });
    expect(emitted).toEqual([]);
    await chooseAction(fixture, 'Carga con plantilla');
    await chooseAction(fixture, 'Cargar con IA');
    expect(emitted).toEqual(['plantilla', 'ia']);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('el aviso abre el importador, y la línea sale con una importación de clientes en curso', async () => {
    const root = await render(FULL);
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    importNotice(root)!.querySelector<HTMLButtonElement>('button.dismissible-banner__text')!.click();
    expect(open).toHaveBeenCalledOnceWith({ target: 'customers' });

    expect(runningLine(root)).toBeNull();
    answerActive([{ lock_type: 'customers', status: 'applying', public_id: 'run-9' }]);
    await settle(fixture);
    expect(runningLine(root)!.querySelector('a')!.getAttribute('href')).toBe('/admin/settings/imports/run-9');
  });
});

describe('CustomerListComponent · volver con los filtros (QUI-1331)', () => {
  function open(location: { state_province?: string; city?: string }) {
    TestBed.overrideComponent(CustomerListComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [CustomerListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: String } },
        { provide: CrmService, useValue: { memberships: () => of([]) } },
        { provide: CrmSegmentsService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasPermission: () => true } },
        {
          provide: DianMunicipalityLookupService,
          useValue: {
            listDepartments: () => of([{ code: '05', name: 'Antioquia' }]),
            listByDepartment: () => of([{ code: '05001', name: 'Medellín' }]),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(CustomerListComponent);
    const emitted = jasmine.createSpy('locationFilter');
    fixture.componentInstance.locationFilter.subscribe(emitted);
    fixture.componentRef.setInput('initialLocation', location);
    fixture.componentRef.setInput('initialCrm', { segment_id: 4 });
    fixture.detectChanges();
    return { component: fixture.componentInstance, emitted };
  }

  it('marca departamento, ciudad y segmento sin volver a consultar', () => {
    const { component, emitted } = open({ state_province: 'Antioquia', city: 'Medellín' });
    expect(component.filterValues()).toEqual(
      jasmine.objectContaining({ department: '05', city: '05001', segment: '4' }),
    );
    expect(emitted).not.toHaveBeenCalled();
  });

  it('quita del filtro la ciudad que no existe en el catálogo', () => {
    const { component, emitted } = open({ state_province: 'Antioquia', city: 'Otra' });
    expect(component.filterValues()['city']).toBeNull();
    expect(emitted).toHaveBeenCalledOnceWith({ state_province: 'Antioquia', city: undefined });
  });
});
