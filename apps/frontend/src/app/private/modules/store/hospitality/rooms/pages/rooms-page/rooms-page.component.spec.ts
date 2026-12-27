import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ImportLauncher } from '../../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  barButtons,
  importButton,
  importEntryProviders,
  importNotice,
  launchTargets,
  runningLine,
  settle,
} from '../../../../../../../shared/testing/import-entry.testing';
import { UnitType } from '../../interfaces/unit-type.interface';
import { UnitTypesService } from '../../services/unit-types.service';
import { LodgingUnitsService } from '../../services/units.service';
import { HospitalityRoomsPageComponent } from './rooms-page.component';

const WRITE = 'store:lodging:inventory:write';
const TYPE: UnitType = {
  id: 1,
  product_id: 10,
  name: 'Doble',
  code: 'DBL',
  description: null,
  base_occupancy: 2,
  max_adults: 2,
  max_children: 0,
  max_occupancy: 2,
  bed_config: null,
  images: [],
  image_urls: [],
  amenities: [],
  overbooking_allowance: 0,
  sort_order: 0,
  is_active: true,
  product: { id: 10, name: 'Noche – Doble', base_price: 100000, state: 'active', product_tax_assignments: [] },
};

/** Como administrador de un hotel, en Habitaciones, quiero traerlas de un archivo. */
describe('HospitalityRoomsPageComponent · Importar (u5-19)', () => {
  let fixture: ComponentFixture<HospitalityRoomsPageComponent>;
  let restore: () => void = () => undefined;

  async function render(permissions = [IMPORTS_USE, WRITE]): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [HospitalityRoomsPageComponent],
      providers: [
        ...importEntryProviders(permissions),
        { provide: UnitTypesService, useValue: { list: () => of([TYPE]), amenities: () => of([]) } },
        { provide: LodgingUnitsService, useValue: { list: () => of([]) } },
      ],
    });
    fixture = TestBed.createComponent(HospitalityRoomsPageComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  /** Without «Filtros», that is not an action of this unit. */
  const actions = (root: HTMLElement) => barButtons(root).filter((name) => !name.startsWith('Filtros'));

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy solo está la acción de crear, y no hay aviso', async () => {
    const root = await render();
    expect(actions(root)).toEqual(['Nuevo tipo']);
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse, «Importar» va antes de crear, en las dos pestañas', async () => {
    restore = launchTargets(['rooms']);
    const root = await render();
    expect(actions(root)).toEqual(['Importar', 'Nuevo tipo']);
    fixture.componentInstance.activeTab.set('units');
    await settle(fixture);
    expect(actions(root)).toEqual(['Importar', 'Nueva habitación']);
    expect(importNotice(root)).not.toBeNull();
    expect(runningLine(root)).toBeNull();
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
  });

  it('sin poder usar el importador queda solo crear; quien solo consulta no ve ninguna', async () => {
    restore = launchTargets(['rooms']);
    expect(actions(await render([WRITE]))).toEqual(['Nuevo tipo']);
    TestBed.resetTestingModule();
    const root = await render([IMPORTS_USE]);
    expect(actions(root)).toEqual([]);
    expect(importNotice(root)).toBeNull();
  });

  it('«Importar» abre el importador y «Nuevo tipo», su ventana de siempre', async () => {
    restore = launchTargets(['rooms']);
    const root = await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    importButton(root)!.click();
    expect(open).toHaveBeenCalledOnceWith({ target: 'rooms' });
    expect(fixture.componentInstance.isFormOpen()).toBeFalse();
    root.querySelector<HTMLButtonElement>('button[aria-label="Nuevo tipo"]')!.click();
    expect(fixture.componentInstance.isFormOpen()).toBeTrue();
  });
});
