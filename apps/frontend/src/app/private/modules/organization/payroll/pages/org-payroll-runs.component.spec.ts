import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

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
      'sendRun',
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
    it(`«${label}» dice qué pasó y muestra los avisos de Contabilidad`, async () => {
      const { component, api, toast, fixture } = setup(['organization:payroll:runs:manage']);
      const press = async () => {
        component.actions().find((a) => a.label === label)!.action!({ id: 5 } as OrgPayrollRun);
        // «Marcar pagada» reads the run before paying it.
        await new Promise((resolve) => setTimeout(resolve));
        await fixture.whenStable();
      };
      const warning = 'noviembre de 2026 está cerrado en Contabilidad y su asiento quedó pendiente.';
      api.runAction.and.returnValue(
        of({ success: true, data: { id: 5, accounting_warnings: [warning] } as OrgPayrollRun }),
      );
      await press();
      expect(api.runAction).toHaveBeenCalledOnceWith(5, action);
      expect(toast.success).toHaveBeenCalledOnceWith(done);
      expect(toast.warning).toHaveBeenCalledOnceWith(warning, 'Revisa la contabilidad', 12000);

      toast.warning.calls.reset();
      api.runAction.and.returnValue(of({ success: true, data: { id: 5 } as OrgPayrollRun }));
      await press();
      expect(toast.warning).not.toHaveBeenCalled();
    });
  }

  it('does nothing when the accountant goes back', async () => {
    const { component, api } = setup(['organization:payroll:runs:manage'], { note: undefined });
    await component.regularize({ id: 1, payroll_number: 'NOM-1' });
    expect(api.regularizeWithholdings).not.toHaveBeenCalled();
  });

  describe('QUI-1417: the withholding that could not be recorded', () => {
    const row = (extra: Partial<OrgPayrollRun> = {}) =>
      ({ id: 7, payroll_number: 'NOM-7', status: 'approved', ...extra }) as OrgPayrollRun;
    const manage = () => setup(['organization:payroll:runs:manage']);
    const click = async (
      { component, fixture }: ReturnType<typeof setup>,
      label: string,
      run: OrgPayrollRun,
    ) => {
      component.actions().find((a) => a.label === label)!.action!(run);
      // The action reads the run and may ask first: let all its promises finish.
      await new Promise((resolve) => setTimeout(resolve));
      await fixture.whenStable();
    };

    it('approving shows what is missing, next to what was done', async () => {
      const page = manage();
      page.api.runAction.and.returnValue(
        of({ success: true, data: row({ accounting_warnings: ['Falta el concepto'] }) }),
      );
      await click(page, 'Aprobar', row({ status: 'calculated' }));
      expect(page.toast.warning).toHaveBeenCalledWith(
        'Falta el concepto',
        'Revisa la contabilidad',
        12000,
      );
      expect(page.toast.success).toHaveBeenCalledOnceWith('Nómina aprobada');
    });

    it('asks before paying while it is pending, and going back does not pay', async () => {
      const page = manage();
      page.api.getRun.and.returnValue(
        of({ success: true, data: row({ withholdings_pending: true }) }),
      );
      page.api.runAction.and.returnValue(of({ success: true, data: row({ status: 'paid' }) }));

      page.dialog.confirm.and.resolveTo(false);
      await click(page, 'Marcar pagada', row());
      expect(page.dialog.confirm).toHaveBeenCalledTimes(1);
      expect(page.api.runAction).not.toHaveBeenCalled();

      page.dialog.confirm.and.resolveTo(true);
      await click(page, 'Marcar pagada', row());
      expect(page.api.runAction).toHaveBeenCalledOnceWith(7, 'mark-paid');
    });

    it('a double click asks and pays only once', async () => {
      const page = manage();
      page.api.getRun.and.returnValue(
        of({ success: true, data: row({ withholdings_pending: true }) }),
      );
      page.api.runAction.and.returnValue(of({ success: true, data: row({ status: 'paid' }) }));
      page.dialog.confirm.and.resolveTo(true);
      const pay = page.component.actions().find((a) => a.label === 'Marcar pagada')!.action!;
      pay(row());
      await click(page, 'Marcar pagada', row());
      expect(page.dialog.confirm).toHaveBeenCalledTimes(1);
      expect(page.api.runAction).toHaveBeenCalledOnceWith(7, 'mark-paid');
    });

    it('pays without asking when nothing is pending, and never unchecked', async () => {
      const page = manage();
      page.api.getRun.and.returnValue(of({ success: true, data: row() }));
      page.api.runAction.and.returnValue(of({ success: true, data: row({ status: 'paid' }) }));
      await click(page, 'Marcar pagada', row());
      expect(page.dialog.confirm).not.toHaveBeenCalled();
      expect(page.api.runAction).toHaveBeenCalledTimes(1);
      expect(page.toast.success).toHaveBeenCalledWith('Nómina marcada como pagada');

      page.api.getRun.and.returnValue(throwError(() => new Error('offline')));
      await click(page, 'Marcar pagada', row());
      expect(page.api.runAction).toHaveBeenCalledTimes(1);
      expect(page.toast.error).toHaveBeenCalled();
    });

    it('the open run keeps saying it', async () => {
      const page = manage();
      page.component.selected.set(row({ withholdings_pending: true }));
      await page.fixture.whenStable();
      const notice = () =>
        (page.fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="org-withholdings-not-recorded"]',
        );
      expect(notice()?.textContent).toContain('Se vuelve a intentar');
      // The tab of this panel, not the store's «Tipos de retención».
      expect(notice()?.textContent).toContain('Retenciones y declaraciones → Retención en la fuente');
      expect(notice()?.textContent).not.toContain('Establecimiento');
      page.component.selected.set(row({ withholdings_pending: true, store_id: 10 }));
      await page.fixture.whenStable();
      expect(notice()?.textContent).toContain('elige la tienda de esta nómina en «Establecimiento»');
      page.component.selected.set(row({ status: 'paid', withholdings_pending: true }));
      await page.fixture.whenStable();
      expect(notice()?.textContent).toContain('tu contador debe sumarla');
    });

    it('offers «Transmitir a la DIAN» only with electronic payroll enabled', () => {
      const send = manage().component.actions().find((a) => a.label === 'Transmitir a la DIAN')!;
      const show = send.show as (run: OrgPayrollRun) => boolean;
      expect(show(row({ can_transmit: true }))).toBeTrue();
      expect(show(row({ can_transmit: true, status: 'draft' }))).toBeFalse();
      expect(show(row({ can_transmit: false }))).toBeFalse();
      expect(show(row())).toBeFalse();
    });
  });
});
