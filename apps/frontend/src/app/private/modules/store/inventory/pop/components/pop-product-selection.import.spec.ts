import { CUSTOM_ELEMENTS_SCHEMA, signal } from '@angular/core';
import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { OptionsDropdownComponent } from '../../../../../../shared/components/options-dropdown/options-dropdown.component';
import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  chooseAction,
  importEntryProviders,
  importNotice,
  launchTargets,
  menuLabels,
  openActionsMenu,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import { ProductsService } from '../../../products/services/products.service';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';
import { PopCartService } from '../services/pop-cart.service';
import { PopProductSelectionComponent } from './pop-product-selection.component';

const PO_CREATE = 'store:orders:purchase_orders:create';

/**
 * Como comprador, en Punto de compra > Opciones, quiero traer las líneas de un
 * archivo con el importador o con la plantilla de siempre, sin confundirlas.
 */
describe('PopProductSelectionComponent · Importar y Carga con plantilla (u5-19)', () => {
  let fixture: ComponentFixture<PopProductSelectionComponent>;
  let restore: () => void = () => undefined;

  async function render(permissions = [IMPORTS_USE, PO_CREATE]): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [PopProductSelectionComponent],
      providers: [
        ...importEntryProviders(permissions),
        { provide: PopCartService, useValue: { addToCart: () => of(null) } },
        {
          provide: ProductsService,
          useValue: { getProducts: () => of({ data: [], pagination: { total: 0 } }) },
        },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
      ],
    }).overrideComponent(PopProductSelectionComponent, {
      // Only the menu and the notice are under test; the modals keep their own code.
      set: {
        imports: [OptionsDropdownComponent, ImportModuleNoticeComponent],
        schemas: [CUSTOM_ELEMENTS_SCHEMA],
      },
    });
    fixture = TestBed.createComponent(PopProductSelectionComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy no hay «Importar» ni aviso; la carga de siempre se llama «Carga con plantilla»', async () => {
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Escanear factura',
      'Nuevo producto',
      'Carga con plantilla',
    ]);
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse: Importar ocupa su lugar y «Carga con plantilla» queda debajo', async () => {
    restore = launchTargets(['document_lines']);
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Escanear factura',
      'Nuevo producto',
      'Importar',
      'Carga con plantilla',
    ]);
    expect(fixture.componentInstance.dropdownActions().map((a) => a.icon).slice(2)).toEqual([
      'upload-cloud',
      'file-spreadsheet',
    ]);
    expect(importNotice(root)).not.toBeNull();
  });

  it('sin poder usar el importador, o con permiso solo de remisiones, no sale', async () => {
    restore = launchTargets(['document_lines']);
    for (const permissions of [[PO_CREATE], [IMPORTS_USE, 'store:dispatch_notes:create']]) {
      TestBed.resetTestingModule();
      const root = await render(permissions);
      expect(menuLabels(await openActionsMenu(fixture))).withContext(permissions[0]).not.toContain('Importar');
      expect(importNotice(root)).withContext(permissions[0]).toBeNull();
    }
  });

  it('«Importar» abre el importador y «Carga con plantilla», el modal de siempre', async () => {
    restore = launchTargets(['document_lines']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'document_lines' });
    expect(fixture.componentInstance.bulkModalOpen()).toBeFalse();
    await chooseAction(fixture, 'Carga con plantilla');
    expect(fixture.componentInstance.bulkModalOpen()).toBeTrue();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('no pregunta por importaciones en curso ni muestra su línea', async () => {
    restore = launchTargets(['document_lines']);
    const root = await render();
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
    expect(runningLine(root)).toBeNull();
  });
});
