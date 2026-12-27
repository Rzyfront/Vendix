import { CUSTOM_ELEMENTS_SCHEMA } from '@angular/core';
import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ListSearchBarComponent } from '../../../../../../../shared/components/index';
import { ImportLauncher } from '../../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  chooseAction,
  importEntryProviders,
  importNotice,
  launchTargets,
  menuLabels,
  openActionsMenu,
  settle,
} from '../../../../../../../shared/testing/import-entry.testing';
import { ImportModuleNoticeComponent } from '../../../../settings/imports/components/import-module-notice/import-module-notice.component';
import { MemberBulkScannerService, MembershipsService } from '../../services';
import { MembershipMembersListPageComponent } from './members-list-page.component';

/**
 * Como administrador de un gimnasio, en Membresías > Socios > Acciones, quiero
 * traer mis socios con el importador sin perder la carga con IA que ya uso.
 */
describe('MembershipMembersListPageComponent · Importar (u5-08)', () => {
  let fixture: ComponentFixture<MembershipMembersListPageComponent>;
  let restore: () => void = () => undefined;

  async function render(): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [MembershipMembersListPageComponent],
      providers: [
        ...importEntryProviders([IMPORTS_USE, 'store:memberships:create', 'store:customers:create']),
        { provide: MembershipsService, useValue: { listPaginated: () => of({ data: [], meta: { total: 0 } }) } },
        { provide: MemberBulkScannerService, useValue: {} },
      ],
    }).overrideComponent(MembershipMembersListPageComponent, {
      // Only the menu and the notice are under test; the IA modal keeps its own code.
      set: {
        imports: [ListSearchBarComponent, ImportModuleNoticeComponent],
        schemas: [CUSTOM_ELEMENTS_SCHEMA],
      },
    });
    fixture = TestBed.createComponent(MembershipMembersListPageComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy (B1) el menú queda igual que siempre y no hay aviso', async () => {
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual(['Refrescar', 'Carga masiva (IA)', 'Asignar Membresía']);
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse, «Importar» va al final y sin «Carga con plantilla», que Socios no tiene', async () => {
    restore = launchTargets(['memberships']);
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Refrescar',
      'Carga masiva (IA)',
      'Asignar Membresía',
      'Importar',
    ]);
    expect(fixture.componentInstance.dropdownActions().map((a) => a.icon)).toEqual([
      'refresh-cw',
      'scan-line',
      'plus',
      'upload-cloud',
    ]);
    expect(importNotice(root)).not.toBeNull();
  });

  it('«Importar» abre el importador y «Carga masiva (IA)», su modal de siempre', async () => {
    restore = launchTargets(['memberships']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'memberships' });
    expect(fixture.componentInstance.showBulkScanner()).toBeFalse();
    await chooseAction(fixture, 'Carga masiva (IA)');
    expect(fixture.componentInstance.showBulkScanner()).toBeTrue();
  });

  it('no pregunta por importaciones en curso: no hay plantilla que esperar', async () => {
    await render();
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
    expect(fixture.nativeElement.querySelector('app-import-module-notice')).not.toBeNull();
  });
});
