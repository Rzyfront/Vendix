import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { EMPTY, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DianSupportTestSetPanelComponent } from '../../../../../../shared/components/dian';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  DIAN_API_CONTEXT,
  DianConfigApiService,
} from '../../../../../../shared/services/dian';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { DianAxisDetailComponent } from './dian-axis-detail.component';

/** QUI-1426 · recargar la habilitación no puede borrar lo que muestra el panel. */
describe('DianAxisDetailComponent · set de documento soporte', () => {
  const QUANTITIES = {
    support_documents: 2,
    adjustment_notes: 1,
    min_support_documents: 2,
    min_adjustment_notes: 1,
  };
  const COUNTS = { sent: 0, accepted: 0, rejected: 0, pending: 0, held: 0, not_sent: 0 };
  const READINESS = {
    data: {
      axes: [
        {
          configuration_type: 'support_document',
          config_id: 27,
          enablement_status: 'testing',
          environment: 'test',
          resolutions: [],
        },
      ],
    },
  };

  let api: jasmine.SpyObj<DianConfigApiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<DianAxisDetailComponent>;

  const panel = () =>
    fixture.debugElement.query(By.directive(DianSupportTestSetPanelComponent))
      ?.componentInstance as DianSupportTestSetPanelComponent;
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(() => {
    jasmine.clock().install();
    api = jasmine.createSpyObj('DianConfigApiService', [
      'getFiscalReadiness',
      'getDianConfigById',
      'getDianTestResults',
      'runSupportTestSet',
      'getDianTestSetJob',
      'createSupportTestNumbering',
      'abandonDianTestSet',
    ]);
    api.getFiscalReadiness.and.returnValue(of(READINESS) as any);
    api.getDianConfigById.and.returnValue(of({ data: { id: 27 } }) as any);
    api.getDianTestResults.and.returnValue(
      of({
        data: {
          enablement_status: 'testing',
          environment: 'test',
          test_set_id: 'set',
          last_result: null,
          support_set: {
            defaults: QUANTITIES,
            composition: QUANTITIES,
            documents: COUNTS,
            notes: COUNTS,
            rows: [],
            can_send_notes: false,
            test_numberings: [
              { id: 9, resolution_number: '18760000777', prefix: 'SEDS', range_from: 1, range_to: 100, available: 100 },
            ],
          },
        },
      }) as any,
    );
    api.runSupportTestSet.and.returnValue(of({ data: { job_id: 'job-1' } }) as any);
    toast = jasmine.createSpyObj('ToastService', ['error', 'success']);

    const params = convertToParamMap({ configurationType: 'support_document' });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DianConfigApiService, useValue: api },
        {
          provide: DIAN_API_CONTEXT,
          useValue: { capabilities: signal({ runTestSet: true }) },
        },
        { provide: ToastService, useValue: toast },
        { provide: PanelHistoryService, useValue: {} },
        { provide: AuthFacade, useValue: { hasPermission: () => true } },
        { provide: Router, useValue: {} },
        { provide: Actions, useValue: EMPTY },
        { provide: Store, useValue: { dispatch: () => undefined } },
        {
          provide: ActivatedRoute,
          useValue: { paramMap: of(params), snapshot: { paramMap: params } },
        },
      ],
    });
    for (const [component, imports] of [
      [DianAxisDetailComponent, [DianSupportTestSetPanelComponent]],
      [DianSupportTestSetPanelComponent, []],
    ] as const) {
      TestBed.overrideComponent(component as any, {
        set: { imports: [...imports], schemas: [NO_ERRORS_SCHEMA] },
      });
    }
    fixture = TestBed.createComponent(DianAxisDetailComponent);
    fixture.detectChanges();
  });

  afterEach(() => jasmine.clock().uninstall());

  /** Envía el set y deja que la primera consulta del envío responda. */
  function sendAndPoll(): void {
    panel().send();
    jasmine.clock().tick(5000);
    fixture.detectChanges();
  }

  it('si el envío falla, el motivo sigue en pantalla después de recargar', () => {
    api.getDianTestSetJob.and.returnValue(
      of({ data: { status: 'failed', error: 'El certificado está vencido.' } }) as any,
    );
    const before = panel();
    sendAndPoll();

    expect(api.getFiscalReadiness).toHaveBeenCalledTimes(2);
    expect(panel()).toBe(before);
    expect(text()).toContain('El certificado está vencido.');
  });

  it('sin conexión conserva el aviso de no volver a enviar', () => {
    api.getDianTestSetJob.and.returnValue(throwError(() => new Error('red')));
    api.getFiscalReadiness.and.returnValue(throwError(() => new Error('red')));
    sendAndPoll();

    expect(text()).toContain('Consulta el resultado antes de volver a enviar.');
    expect(toast.error).toHaveBeenCalled();
  });

  it('al heredar, el panel del set deja de ofrecer el envío', () => {
    expect(panel().approved()).toBeFalse();
    api.getDianTestResults.and.returnValue(
      of({ data: { ...panel().data()!, enablement_status: 'enabled' } }) as any,
    );
    fixture.componentInstance.onInherited();
    fixture.detectChanges();
    expect(panel().approved()).toBeTrue();
    expect(text()).not.toContain('Copia las cantidades del portal');
  });

  it('antes de enviar muestra la resolución, el rango y el mínimo que aprueba', () => {
    const message = panel().sendMessage();
    expect(message).toContain('resolución 18760000777, prefijo SEDS, del 1 al 100');
    expect(message).toContain('no tu numeración real');
    expect(message).toContain('con 2 documentos y 1 notas aceptados');
  });

  it('solo dice que la DIAN aprobó el set cuando la DIAN lo confirmó', () => {
    const show = (approval: 'dian' | 'minimum') => {
      const data = panel().data()!;
      panel().data.set({
        ...data,
        enablement_status: 'test_set_passed',
        support_set: {
          ...data.support_set!,
          approval,
          rows: [
            { number: 'SEDS1', kind: 'support_document', status: 'rejected', messages: [] },
          ],
        },
      });
      fixture.detectChanges();
      return text();
    };
    expect(show('minimum')).toContain('La DIAN aceptó el mínimo');
    expect(text()).not.toContain('La DIAN aprobó el set');
    expect(text()).toContain('SEDS1');
    expect(show('dian')).toContain('La DIAN aprobó el set');
    // Los rechazos por «ya aceptado» no se muestran como problemas.
    expect(text()).not.toContain('SEDS1');
  });

  it('aprobado por el mínimo escrito: si el portal no lo muestra aceptado, vuelve a pruebas', () => {
    const data = panel().data()!;
    const show = (
      approval: 'dian' | 'minimum',
      environment: 'test' | 'production',
    ) => {
      panel().data.set({
        ...data,
        environment,
        enablement_status: 'test_set_passed',
        support_set: { ...data.support_set!, approval },
      });
      fixture.detectChanges();
      return text();
    };
    const option = 'El portal todavía no lo muestra aceptado';
    expect(show('dian', 'test')).not.toContain(option);
    expect(show('minimum', 'production')).not.toContain(option);
    expect(show('minimum', 'test')).toContain(option);

    api.abandonDianTestSet.and.returnValue(of({ data: {} }) as any);
    panel().discard();
    fixture.detectChanges();
    expect(api.abandonDianTestSet).toHaveBeenCalledOnceWith(27);
    expect(text()).toContain('Copia las cantidades del portal');
  });

  it('si la DIAN no aceptó nada de Vendix, pide confirmar y deja volver a pruebas', () => {
    const data = panel().data()!;
    panel().data.set({
      ...data,
      enablement_status: 'test_set_passed',
      support_set: { ...data.support_set!, approval: 'unconfirmed' },
    });
    fixture.detectChanges();
    expect(text()).toContain('no ha aceptado ningún documento enviado desde Vendix');
    expect(text()).not.toContain('La DIAN aprobó el set');
    expect(text()).toContain('El portal todavía no lo muestra aceptado');
  });

  it('aprobado por el mínimo, deja consultar mientras falte una respuesta', () => {
    const data = panel().data()!;
    const show = (status: 'pending' | 'rejected') => {
      panel().data.set({
        ...data,
        enablement_status: 'test_set_passed',
        last_result: { pending: false, zip_key: 'zip-1' },
        support_set: {
          ...data.support_set!,
          approval: 'minimum',
          can_send_notes: true,
          rows: [
            { number: 'SEDS1', kind: 'support_document', status, messages: [] },
          ],
        },
      });
      fixture.detectChanges();
      return text();
    };
    expect(show('pending')).toContain('Consultar resultado');
    expect(text()).not.toContain('Enviar notas de ajuste');
    expect(show('rejected')).not.toContain('Consultar resultado');
  });

  it('sin acuse de la DIAN no ofrece consultar y deja enviar de nuevo', () => {
    const data = panel().data()!;
    const show = (zip_key: string | null) => {
      panel().data.set({
        ...data,
        last_result: { pending: true, zip_key },
        support_set: {
          ...data.support_set!,
          rows: [
            { number: 'SEDS1', kind: 'support_document', status: 'not_received', messages: [] },
          ],
        },
      });
      fixture.detectChanges();
      return text();
    };
    expect(show('zip-1')).toContain('Consultar resultado');
    expect(show(null)).not.toContain('Consultar resultado');
    expect(text()).toContain('Enviar set de pruebas');
  });

  it('registrar la numeración no borra las cantidades escritas', () => {
    api.createSupportTestNumbering.and.returnValue(of({ data: { id: 9 } }) as any);
    const quantity = panel().form.controls.support_documents;
    quantity.setValue(7);
    quantity.markAsDirty();
    panel().numberingForm.setValue({
      resolution_number: '18760000777',
      prefix: 'SEDS',
      range_from: 1,
      range_to: 100,
      valid_from: '2026-01-01',
      valid_to: '2027-01-01',
    });
    panel().saveNumbering();
    fixture.detectChanges();

    expect(api.getFiscalReadiness).toHaveBeenCalledTimes(2);
    expect(panel().form.controls.support_documents.value).toBe(7);
  });

  it('QUI-1510: la serie de notas se muestra como interna, sin número de resolución DIAN', () => {
    const row = {
      prefix: 'SEDS',
      range_from: 1,
      range_to: 100,
      current_number: 0,
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: '2027-01-01T00:00:00.000Z',
      is_active: true,
      technical_key_set: false,
    };
    const axis = {
      ...READINESS.data.axes[0],
      resolutions: [
        { ...row, id: 1, document_type: 'support_document', resolution_number: '18760000777' },
        {
          ...row,
          id: 2,
          prefix: 'NASVE',
          document_type: 'support_adjustment_note',
          resolution_number: 'INTERNA-NASVE',
        },
      ],
    };
    api.getFiscalReadiness.and.returnValue(of({ data: { axes: [axis] } }) as any);
    fixture.componentInstance.reload();
    fixture.detectChanges();

    expect(text()).toContain('resolución 18760000777');
    expect(text()).toContain('NASVE1–100');
    expect(text()).toContain('serie interna');
    expect(text()).not.toContain('INTERNA-NASVE');
  });
});
