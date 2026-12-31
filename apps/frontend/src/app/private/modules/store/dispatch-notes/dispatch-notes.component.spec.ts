import { Component, NO_ERRORS_SCHEMA, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Params, Router } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';

import { DispatchNotesComponent } from './dispatch-notes.component';
import { DispatchNotesService } from './services/dispatch-notes.service';
import { DispatchTicketPrintService } from '../dispatch-ticket/services/dispatch-ticket-print.service';
import { DispatchNotePrintService } from './services/dispatch-note-print.service';
import { DispatchNoteWizardComponent } from './components/wizard/dispatch-note-wizard.component';
import { BulkUploadLogService } from '../bulk-uploads/services/bulk-upload-log.service';
import { AlertBannerComponent, DialogService } from '../../../../shared/components';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { DOCUMENT_LINES_COPY } from '../settings/imports/services/document-lines.api';

const PUBLIC_ID = '3f2b8c1e-9a4d-4c2e-8f1a-0b6d7e5c4a21';

/** The assistant as the list sees it: its inputs, outputs and state. */
@Component({ selector: 'app-dispatch-note-wizard', standalone: true, template: '' })
class WizardStubComponent {
  readonly isOpen = input(false);
  readonly importHint = input<string | null>(null);
  readonly isOpenChange = output<boolean>();
  readonly created = output<void>();
  readonly wizardService = { placedImport: signal<string | null>(null) };
}

/**
 * u5-20 — the list of Remisiones opens its assistant when «Llevar a la
 * remisión» arrives with `?import_run&table`; the step «Ítems y bodega»
 * loads the lines (its own spec). Without the params the list is today's.
 */
describe('DispatchNotesComponent — ?import_run (u5-20)', () => {
  let queryParams$: BehaviorSubject<Params>;
  let router: { navigate: jasmine.Spy };
  let toast: { error: jasmine.Spy };
  let notes: { getStats: jasmine.Spy; invalidateCache: jasmine.Spy };

  function configure(params: Params): void {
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
  }

  function create(params: Params): DispatchNotesComponent {
    configure(params);
    TestBed.overrideComponent(DispatchNotesComponent, { set: { template: '', imports: [] } });
    return TestBed.createComponent(DispatchNotesComponent).componentInstance;
  }

  beforeEach(() => {
    router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
    toast = { error: jasmine.createSpy('error') };
    notes = {
      getStats: jasmine.createSpy('getStats').and.returnValue(
        of({ total: 0, draft: 0, confirmed: 0, delivered: 0, received: 0, invoiced: 0, voided: 0 }),
      ),
      invalidateCache: jasmine.createSpy('invalidateCache'),
    };
  });

  it('con ?import_run&table abre el asistente y le da el aviso de dónde se cargan las líneas', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });

    expect(component.is_modal_open()).toBeTrue();
    expect(component.importHint()).toBe(DOCUMENT_LINES_COPY.dispatchHint);
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('cerrar el asistente sin crear conserva los parámetros: «Nueva remisión» vuelve a traer las líneas', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });
    component.onWizardOpenChange(false);

    expect(component.is_modal_open()).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
    component.openCreateModal();
    expect(component.is_modal_open()).toBeTrue();
    expect(component.importHint()).toBe(DOCUMENT_LINES_COPY.dispatchHint);
  });

  it('crear la remisión libera los parámetros («Crear otra» no repite las líneas)', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });
    spyOn(component, 'refreshData');
    component.onDispatchNoteCreated(true);

    expect(router.navigate).toHaveBeenCalledOnceWith([], jasmine.objectContaining({
      queryParams: { import_run: null, table: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    }));
    expect(component.refreshData).toHaveBeenCalled();
  });

  it('crear una remisión sin las líneas conserva los parámetros: la importación sigue pendiente', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });
    spyOn(component, 'refreshData');
    component.onDispatchNoteCreated(false);

    expect(router.navigate).not.toHaveBeenCalled();
    expect(component.importHint()).toBe(DOCUMENT_LINES_COPY.dispatchHint);
    expect(component.refreshData).toHaveBeenCalled();
  });

  it('quitar los parámetros no vuelve a abrir el asistente', () => {
    const component = create({ import_run: PUBLIC_ID, table: '42' });
    component.onWizardOpenChange(false);
    queryParams$.next({});

    expect(component.is_modal_open()).toBeFalse();
    expect(component.importHint()).toBeNull();
  });

  it('la plantilla conecta el asistente: recibe el aviso y dice si la remisión lleva las líneas', () => {
    configure({ import_run: PUBLIC_ID, table: '42' });
    TestBed.overrideComponent(DispatchNotesComponent, {
      set: { imports: [WizardStubComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(DispatchNotesComponent);
    spyOn(fixture.componentInstance, 'refreshData');
    fixture.detectChanges();
    const wizard: WizardStubComponent = fixture.debugElement.query(By.directive(WizardStubComponent)).componentInstance;

    expect(wizard.isOpen()).toBeTrue();
    expect(wizard.importHint()).toBe(DOCUMENT_LINES_COPY.dispatchHint);
    wizard.created.emit();
    expect(router.navigate).not.toHaveBeenCalled();
    wizard.wizardService.placedImport.set('run/42');
    wizard.created.emit();
    expect(router.navigate).toHaveBeenCalledTimes(1);
  });

  describe('sin ?import_run (igual que hoy, D4)', () => {
    it('el asistente queda cerrado y la URL no se toca', () => {
      const component = create({});

      expect(component.is_modal_open()).toBeFalse();
      expect(component.importHint()).toBeNull();
      component.openCreateModal();
      component.onWizardOpenChange(false);
      component.onDispatchNoteCreated(false);
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('parámetros mal formados se ignoran', () => {
      const component = create({ import_run: PUBLIC_ID, table: 'x' });

      expect(component.is_modal_open()).toBeFalse();
      expect(component.importHint()).toBeNull();
    });
  });
});

/** u5-20 — the fixed hint inside the assistant while the lines are not taken. */
describe('DispatchNoteWizardComponent — importación pendiente (u5-20)', () => {
  function render(hint: string | null) {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: {} },
        { provide: DispatchTicketPrintService, useValue: {} },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: BulkUploadLogService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(DispatchNoteWizardComponent, {
      set: { imports: [AlertBannerComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(DispatchNoteWizardComponent);
    fixture.componentRef.setInput('importHint', hint);
    const shown = async (): Promise<boolean> => {
      await fixture.whenStable();
      return (fixture.nativeElement as HTMLElement).textContent!.includes(DOCUMENT_LINES_COPY.dispatchHint);
    };
    return { wizard: fixture.componentInstance.wizardService, shown };
  }

  it('acompaña a «Entrega a cliente» en todos sus pasos', async () => {
    const { wizard, shown } = render(DOCUMENT_LINES_COPY.dispatchHint);
    for (const step of [0, 1, 2, 3, 4]) {
      wizard.goToStep(step);
      expect(await shown()).withContext(`paso ${step}`).toBeTrue();
    }
  });

  it('se quita en el paso que carga las líneas y cuando ya entraron; vuelve al cambiar el tipo', async () => {
    const { wizard, shown } = render(DOCUMENT_LINES_COPY.dispatchHint);
    wizard.setSubtype('transfer_out');
    expect(await shown()).toBeTrue();
    wizard.goToStep(2);
    expect(await shown()).toBeFalse();
    wizard.placedImport.set('run/42');
    wizard.goToStep(3);
    expect(await shown()).toBeFalse();
    wizard.goToStep(0);
    wizard.setSubtype('customer_delivery');
    expect(await shown()).toBeTrue();
  });

  it('sin importación no hay aviso (D4)', async () => {
    const { shown } = render(null);
    expect(await shown()).toBeFalse();
  });
});
