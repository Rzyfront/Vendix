import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { OrgPayrollRunsComponent } from './org-payroll-runs.component';
import {
  OrgPayrollOpsService,
  OrgPayrollRun,
  OrgWithholdingsPendingRun,
} from '../services/org-payroll-ops.service';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { DialogService, ToastService } from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';

/** QUI-1144: «Retención por regularizar» of every store, from the organization. */
describe('OrgPayrollRunsComponent (QUI-1144)', () => {
  const pending = (
    id: number,
    store: string | null,
    extra: Partial<OrgWithholdingsPendingRun> = {},
  ): OrgWithholdingsPendingRun => ({
    id,
    payroll_number: `NOM-${id}`,
    status: 'approved',
    frequency: 'monthly',
    period_start: '2026-10-01',
    period_end: '2026-10-31',
    store_id: store ? id * 10 : null,
    store: store ? { id: id * 10, name: store } : null,
    total_net_pay: 1000,
    total_retention: 150,
    withholdings_regularization_required: true,
    withholdings_cutoff_unverifiable: false,
    ...extra,
  });

  function setup(permissions: string[], promptAnswer: { note: string | undefined } = { note: '' }) {
    const api = jasmine.createSpyObj<OrgPayrollOpsService>('OrgPayrollOpsService', [
      'listRuns',
      'getRun',
      'listWithholdingsPending',
      'regularizeWithholdings',
      'runAction',
    ]);
    api.listRuns.and.returnValue(of({ success: true, data: [], meta: { total: 0, total_pages: 0 } }));
    api.listWithholdingsPending.and.returnValue(
      of({
        success: true,
        data: [
          pending(1, 'Norte'),
          pending(2, null, { status: 'paid' }),
          pending(3, 'Sur', {
            withholdings_regularization_required: false,
            withholdings_cutoff_unverifiable: true,
          }),
        ],
      }),
    );
    api.regularizeWithholdings.and.returnValue(of({ success: true, data: {} as OrgPayrollRun }));
    api.getRun.and.returnValue(of({ success: true, data: {} as OrgPayrollRun }));
    const dialog = jasmine.createSpyObj<DialogService>('DialogService', ['prompt', 'confirm']);
    dialog.prompt.and.resolveTo(promptAnswer.note);
    const toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: OrgPayrollOpsService, useValue: api },
        { provide: OrganizationStoresService, useValue: { getStores: () => of({ data: [] }) } },
        {
          provide: AuthFacade,
          useValue: {
            hasPermission: (p: string) => permissions.includes(p),
            fiscalScope: () => 'ORGANIZATION',
          },
        },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, m: string) => m } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
      ],
    });
    TestBed.overrideComponent(OrgPayrollRunsComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(OrgPayrollRunsComponent);
    fixture.detectChanges();
    return { fixture, api, dialog, toast, component: fixture.componentInstance };
  }

  it('lists the blocked runs of every store and of the organization', () => {
    const { component, api, fixture } = setup(['organization:payroll:runs:read']);
    expect(api.listWithholdingsPending).toHaveBeenCalled();
    expect(component.pendingWithholdings().map((r) => r.id)).toEqual([1, 2, 3]);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('NOM-1');
    expect(text).toContain('Norte');
    expect(text).toContain('Organización');
    expect(text).toContain('No se puede verificar el corte de retención');
  });

  it('filters the blocked runs by the chosen establishment', () => {
    const { component, api } = setup([]);
    component.onFilterChange({ store_id: '20' });
    expect(api.listWithholdingsPending).toHaveBeenCalledWith({ store_id: '20' });
  });

  it('offers «Regularizar retención» only with the manage permission and only on blocked runs', () => {
    const reader = setup(['organization:payroll:runs:read']);
    expect(reader.component.actions()).toEqual([]);
    TestBed.resetTestingModule();

    const { component } = setup(['organization:payroll:runs:manage']);
    const action = component.actions().find((a) => a.label === 'Regularizar retención')!;
    expect(action).toBeDefined();
    const show = action.show as (row: OrgPayrollRun) => boolean;
    expect(show({ id: 1 } as OrgPayrollRun)).toBeTrue();
    expect(show({ id: 2 } as OrgPayrollRun)).toBeTrue();
    // Cutoff unverifiable: not regularizable, support must step in.
    expect(show({ id: 3 } as OrgPayrollRun)).toBeFalse();
    expect(show({ id: 99 } as OrgPayrollRun)).toBeFalse();
  });

  it('regularizes with the optional note and refreshes the lists', async () => {
    const { component, api, toast } = setup(['organization:payroll:runs:manage'], { note: 'revisado' });
    api.listWithholdingsPending.calls.reset();
    api.listRuns.calls.reset();
    await component.regularize({ id: 1, payroll_number: 'NOM-1' });
    expect(api.regularizeWithholdings).toHaveBeenCalledWith(1, 'revisado');
    expect(toast.success).toHaveBeenCalledWith(
      'Retención regularizada. Ya puedes marcar la nómina como pagada.',
    );
    expect(api.listWithholdingsPending).toHaveBeenCalled();
    expect(api.listRuns).toHaveBeenCalled();
    expect(component.regularizingId()).toBeNull();
  });

  /**
   * QUI-1419 — como administrador de la organización, quiero saber que el asiento de una
   * nómina quedó pendiente porque su mes está cerrado, para resolverlo a tiempo.
   */
  for (const [label, action, done] of [
    ['Aprobar', 'approve', 'Nómina aprobada'],
    ['Marcar pagada', 'mark-paid', 'Nómina marcada como pagada'],
  ] as const) {
    it(`«${label}» dice qué pasó y muestra los avisos de Contabilidad`, () => {
      const { component, api, toast } = setup(['organization:payroll:runs:manage']);
      const press = () =>
        component.actions().find((a) => a.label === label)!.action({ id: 5 } as OrgPayrollRun);
      const warning = 'noviembre de 2026 está cerrado en Contabilidad y su asiento quedó pendiente.';
      api.runAction.and.returnValue(
        of({ success: true, data: { id: 5, accounting_warnings: [warning] } as OrgPayrollRun }),
      );
      press();
      expect(api.runAction).toHaveBeenCalledOnceWith(5, action);
      expect(toast.success).toHaveBeenCalledOnceWith(done);
      expect(toast.warning).toHaveBeenCalledOnceWith(warning, 'Revisa la contabilidad', 12000);

      toast.warning.calls.reset();
      api.runAction.and.returnValue(of({ success: true, data: { id: 5 } as OrgPayrollRun }));
      press();
      expect(toast.warning).not.toHaveBeenCalled();
    });
  }

  it('does nothing when the accountant goes back', async () => {
    const { component, api } = setup(['organization:payroll:runs:manage'], { note: undefined });
    await component.regularize({ id: 1, payroll_number: 'NOM-1' });
    expect(api.regularizeWithholdings).not.toHaveBeenCalled();
  });
});
