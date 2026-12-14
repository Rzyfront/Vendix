import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Params, Router } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';

import { DispatchNotesComponent } from './dispatch-notes.component';
import { DispatchNotesService } from './services/dispatch-notes.service';
import { DispatchNotePrintService } from './services/dispatch-note-print.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { DOCUMENT_LINES_COPY } from '../settings/imports/services/document-lines.api';

const PUBLIC_ID = '3f2b8c1e-9a4d-4c2e-8f1a-0b6d7e5c4a21';

/**
 * u5-20 — the list of Remisiones opens its assistant when «Llevar a la
 * remisión» arrives with `?import_run&table`; the step «Ítems y bodega»
 * loads the lines (its own spec). Without the params the list is today's.
 */
describe('DispatchNotesComponent — ?import_run (u5-20)', () => {
  let queryParams$: BehaviorSubject<Params>;
  let router: { navigate: jasmine.Spy };
  let toast: { info: jasmine.Spy; error: jasmine.Spy };
  let notes: { getStats: jasmine.Spy; invalidateCache: jasmine.Spy };

  function create(params: Params): DispatchNotesComponent {
    queryParams$ = new BehaviorSubject<Params>(params);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: notes },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: Router, useValue: router },
        {
          provide: ActivatedRoute,
          useValue: {
            queryParams: queryParams$,
            get snapshot() {
              return { queryParams: queryParams$.value };
            },
          },
        },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.overrideComponent(DispatchNotesComponent, { set: { template: '', imports: [] } });
    return TestBed.createComponent(DispatchNotesComponent).componentInstance;
  }

  beforeEach(() => {
    router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
    toast = { info: jasmine.createSpy('info'), error: jasmine.createSpy('error') };
    notes = {
      getStats: jasmine.createSpy('getStats').and.returnValue(
        of({ total: 0, draft: 0, confirmed: 0, delivered: 0, received: 0, invoiced: 0, voided: 0 }),
      ),
      invalidateCache: jasmine.createSpy('invalidateCache'),
    };
  });

  it('con ?import_run&table abre el asistente y dice dónde se cargan las líneas', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });

    expect(component.is_modal_open()).toBeTrue();
    expect(toast.info).toHaveBeenCalledOnceWith(DOCUMENT_LINES_COPY.dispatchHint, undefined, 6000);
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('cerrar el asistente sin crear conserva los parámetros: «Nueva remisión» vuelve a traer las líneas', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });
    component.onWizardOpenChange(false);

    expect(component.is_modal_open()).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
    component.openCreateModal();
    expect(component.is_modal_open()).toBeTrue();
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  it('crear la remisión libera los parámetros («Crear otra» no repite las líneas)', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });
    spyOn(component, 'refreshData');
    component.onDispatchNoteCreated();

    expect(router.navigate).toHaveBeenCalledOnceWith([], jasmine.objectContaining({
      queryParams: { import_run: null, table: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    }));
    expect(component.refreshData).toHaveBeenCalled();
  });

  it('quitar los parámetros no vuelve a abrir el asistente', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });
    component.onWizardOpenChange(false);
    queryParams$.next({});

    expect(component.is_modal_open()).toBeFalse();
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  describe('sin ?import_run (igual que hoy, D4)', () => {
    it('el asistente queda cerrado y la URL no se toca', () => {
      const component = create({});

      expect(component.is_modal_open()).toBeFalse();
      expect(toast.info).not.toHaveBeenCalled();
      component.openCreateModal();
      component.onWizardOpenChange(false);
      component.onDispatchNoteCreated();
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('parámetros mal formados se ignoran', () => {
      const component = create({ import_run: PUBLIC_ID, table: 'x' });

      expect(component.is_modal_open()).toBeFalse();
      expect(toast.info).not.toHaveBeenCalled();
    });
  });
});
