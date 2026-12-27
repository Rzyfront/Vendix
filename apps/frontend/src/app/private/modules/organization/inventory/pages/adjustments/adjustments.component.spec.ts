import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';

import { EnvironmentSwitchService } from '../../../../../../core/services/environment-switch.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  chooseAction,
  importEntryProviders,
  importNotice,
  launchTargets,
  menuLabels,
  openActionsMenu,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import { OrgAdjustmentsService } from '../../services/org-adjustments.service';
import { OrgInventoryService } from '../../services/org-inventory.service';
import { OrgAdjustmentsComponent } from './adjustments.component';
import { ImportStorePickerModalComponent } from './components/import-store-picker-modal.component';

const CREATE = 'organization:inventory:adjustments:create';
const STORES = [
  { slug: 'centro', name: 'Tienda Centro' },
  { slug: 'norte', name: 'Tienda Norte' },
];

interface Session {
  permissions?: readonly string[];
  scope?: 'ORGANIZATION' | 'STORE';
  /** Stores the server lets the person enter. */
  stores?: typeof STORES | 'error';
}

/**
 * Como administrador de la organización, en Inventario > Ajustes, quiero
 * importar un archivo de ajustes eligiendo desde qué tienda lo hago.
 */
describe('OrgAdjustmentsComponent · Importar (u5-19, SP33)', () => {
  const TODAY = ['Refrescar', 'Nuevo ajuste'];
  let fixture: ComponentFixture<OrgAdjustmentsComponent>;
  let enter: jasmine.Spy;
  let getStores: jasmine.Spy;
  let toastError: jasmine.Spy;
  let restore: () => void = () => undefined;

  async function render(session: Session = {}): Promise<HTMLElement> {
    const { permissions = [IMPORTS_USE, CREATE], scope = 'ORGANIZATION', stores = STORES } = session;
    enter = jasmine.createSpy('performEnvironmentSwitch').and.resolveTo(true);
    getStores = jasmine
      .createSpy('listEnterableStores')
      .and.returnValue(stores === 'error' ? throwError(() => new Error('403')) : of(stores));
    toastError = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      imports: [OrgAdjustmentsComponent],
      providers: [
        ...importEntryProviders(permissions),
        {
          provide: AuthFacade,
          useValue: {
            userId: signal(7),
            userStore: signal(null),
            userOrganization: signal({ id: 1 }),
            selectedAppType: signal('ORG_ADMIN'),
            userPermissions: signal([...permissions]),
            operatingScope: signal(scope),
            hasPermission: (permission: string) => permissions.includes(permission),
          },
        },
        { provide: OrgAdjustmentsService, useValue: { list: () => of({ data: [] }), invalidateCache: () => undefined } },
        { provide: OrgInventoryService, useValue: { getLocations: () => of({ data: [] }) } },
        { provide: EnvironmentSwitchService, useValue: { performEnvironmentSwitch: enter, listEnterableStores: getStores } },
        { provide: ToastService, useValue: { error: toastError, success: () => undefined } },
      ],
    });
    fixture = TestBed.createComponent(OrgAdjustmentsComponent);
    await settle(fixture);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  const picker = () => fixture.debugElement.query(By.directive(ImportStorePickerModalComponent));

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy queda la vía de siempre y no se piden tiendas', async () => {
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual(TODAY);
    expect(importNotice(root)).toBeNull();
    expect(getStores).not.toHaveBeenCalled();
  });

  it('al encenderse, «Importar» va tras «Nuevo ajuste», con el aviso y sin línea en curso', async () => {
    restore = launchTargets(['org_inventory_adjustments']);
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([...TODAY, 'Importar']);
    expect(getStores).toHaveBeenCalledTimes(1);
    expect(importNotice(root)).not.toBeNull();
    expect(runningLine(root)).toBeNull();
  });

  const HIDDEN: ReadonlyArray<[string, Session]> = [
    ['sin poder crear ajustes de la organización', { permissions: [IMPORTS_USE] }],
    ['con una tienda asignada pero sin poder crear ajustes', { permissions: [IMPORTS_USE], stores: [STORES[1]] }],
    ['sin poder usar el importador', { permissions: [CREATE] }],
    ['cuando cada tienda lleva su inventario', { scope: 'STORE' }],
    ['sin tiendas donde abrirlo', { stores: [] }],
    ['si las tiendas no se pueden leer', { stores: 'error' }],
  ];
  for (const [when, session] of HIDDEN) {
    it(`${when}, no hay «Importar» ni aviso`, async () => {
      restore = launchTargets(['org_inventory_adjustments']);
      const root = await render(session);
      const single = root.querySelector('.single-action-trigger');
      const labels = single ? [single.textContent!.trim()] : menuLabels(await openActionsMenu(fixture));
      expect(labels).not.toContain('Importar');
      expect(labels[0]).toBe('Refrescar');
      expect(importNotice(root)).toBeNull();
      expect(picker()).toBeNull();
    });
  }

  it('pide la tienda, entra a ella y abre el importador para toda la organización', async () => {
    restore = launchTargets(['org_inventory_adjustments']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    await chooseAction(fixture, 'Importar');
    const modal = picker().componentInstance as ImportStorePickerModalComponent;
    expect(modal.isOpen()).toBeTrue();
    expect(modal.stores().map((store) => store.name)).toEqual(['Tienda Centro', 'Tienda Norte']);
    expect(open).not.toHaveBeenCalled();

    modal.picked.emit('norte');
    await settle(fixture);
    expect(enter).toHaveBeenCalledOnceWith('STORE_ADMIN', 'norte', '/admin/settings/imports/new');
    expect(open).toHaveBeenCalledOnceWith({ target: 'org_inventory_adjustments', fromOrganization: true });
    expect(enter).toHaveBeenCalledBefore(open);
  });

  it('quien solo tiene una tienda asignada ve «Importar» y solo esa tienda', async () => {
    restore = launchTargets(['org_inventory_adjustments']);
    const root = await render({ stores: [STORES[1]] });
    expect(importNotice(root)).not.toBeNull();
    await chooseAction(fixture, 'Importar');
    const modal = picker().componentInstance as ImportStorePickerModalComponent;
    expect(modal.isOpen()).toBeTrue();
    expect(modal.stores()).toEqual([{ slug: 'norte', name: 'Tienda Norte' }]);
  });

  it('si la tienda llegó a su límite de sesiones, no navega', async () => {
    restore = launchTargets(['org_inventory_adjustments']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    enter.and.resolveTo(false);
    await fixture.componentInstance.importFrom('centro');
    expect(open).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(fixture.componentInstance.openingStore()).toBeFalse();
  });

  it('si no se puede entrar, lo dice y deja elegir otra', async () => {
    restore = launchTargets(['org_inventory_adjustments']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    enter.and.rejectWith(new Error('403'));
    await fixture.componentInstance.importFrom('centro');
    expect(open).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledOnceWith('No se pudo entrar a la tienda. Inténtalo de nuevo o elige otra.');
    expect(fixture.componentInstance.openingStore()).toBeFalse();
  });

  it('«Nuevo ajuste» abre la ventana de siempre', async () => {
    restore = launchTargets(['org_inventory_adjustments']);
    await render();
    await chooseAction(fixture, 'Nuevo ajuste');
    expect(fixture.componentInstance.showCreateModal()).toBeTrue();
    expect(fixture.componentInstance.showImportStores()).toBeFalse();
  });
});
