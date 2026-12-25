import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';

import { AccountMappingsComponent } from './account-mappings.component';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { AccountMapping } from '../../interfaces/superadmin-fiscal.interface';
import { SuperadminFiscalService } from '../../services/superadmin-fiscal.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components';

/**
 * Superadmin Mapeos: each row shows the state decided by the backend resolver,
 * with the same texts as the store and organization screens.
 */
describe('Superadmin AccountMappingsComponent — estado de cada fila', () => {
  const SUFFIX = 'Mientras no elijas una, los asientos de este concepto van a la cuenta transitoria Partidas por Clasificar de tu plan.';
  const list: AccountMapping[] = [
    { id: '1', mapping_key: 'saas_revenue.revenue', account_code: '413595', account_id: 1, source: 'default', origin: 'system', account_status: 'ok' },
    { id: '2', mapping_key: 'saas_refund.revenue', account_code: '417505', account_id: 2, source: 'organization', origin: 'user', account_status: 'ok', description: 'Devoluciones en ventas' },
    { id: '3', mapping_key: 'saas_bad_debt.expense', account_code: '519999', account_id: 3, source: 'default', origin: 'system', account_status: 'equivalent', effective_account_code: '519998', effective_account_name: 'Deudas de dudoso recaudo' },
    { id: '4', mapping_key: 'saas_revenue.cash_bank', account_code: '1110', account_id: 4, source: 'default', origin: 'system', account_status: 'not_postable' },
    { id: '5', mapping_key: 'saas_revenue.partner_payable', account_code: '233525', account_id: 5, source: 'default', origin: 'system', account_status: 'meaning_mismatch', reason_text: 'en tu plan, 233525 es «Otros»: no corresponde a este concepto' },
  ];

  function setup(dialogAnswer = true, renderTemplate = false) {
    const api = {
      getAccountMappings: jasmine.createSpy('getAccountMappings').and.returnValue(of(list)),
      resetMappingOverride: jasmine.createSpy('resetMappingOverride').and.returnValue(of(undefined)),
      setMappingOverride: jasmine.createSpy('setMappingOverride').and.returnValue(of(undefined)),
    };
    const dialog = { confirm: jasmine.createSpy('confirm').and.resolveTo(dialogAnswer) };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: TenantFacade,
          useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null },
        },
        { provide: SuperadminFiscalService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') } },
      ],
    });
    if (!renderTemplate) {
      TestBed.overrideComponent(AccountMappingsComponent, { set: { template: '', imports: [] } });
    }
    const fixture = TestBed.createComponent(AccountMappingsComponent);
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, api, dialog };
  }

  it('muestra los textos del motor para cada estado', () => {
    const { component } = setup();
    const texts = Object.fromEntries(component.rows().map((r) => [r.mapping_key, r.status_text]));
    expect(texts['saas_revenue.revenue']).toBe('Cuenta del sistema');
    expect(texts['saas_refund.revenue']).toBe('Elegida por ti');
    expect(texts['saas_bad_debt.expense']).toBe('Usamos 519998 «Deudas de dudoso recaudo», equivalente a la cuenta del sistema');
    expect(texts['saas_revenue.cash_bank']).toContain('subcuenta auxiliar que acepte movimientos');
    expect(texts['saas_revenue.cash_bank']).toContain(SUFFIX);
    expect(texts['saas_revenue.partner_payable']).toBe(
      `En tu plan, 233525 es «Otros»: no corresponde a este concepto. ${SUFFIX}`,
    );
  });

  it('expone el tono de cada estado para pintar el badge', () => {
    const { component } = setup();
    const tones = Object.fromEntries(component.rows().map((r) => [r.mapping_key, r.status_tone]));
    expect(tones['saas_revenue.revenue']).toBe('success');
    expect(tones['saas_bad_debt.expense']).toBe('info');
    expect(tones['saas_revenue.cash_bank']).toBe('error');
    const col = component.columns.find((c) => c.key === 'status_text');
    expect(col?.badge).toBe(true);
    expect(col?.badgeConfig?.colorFn?.('x', { status_tone: 'error' })).toBe('var(--color-error)');
  });

  it('«Volver a la cuenta del sistema» confirma y recarga la lista del servidor', async () => {
    const { component, api, dialog } = setup();
    component.openModal(list[1]);
    await component.onReset();
    expect(dialog.confirm).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ title: 'Volver a la cuenta del sistema' }),
    );
    expect(api.resetMappingOverride).toHaveBeenCalledOnceWith('saas_refund.revenue');
    // Initial load + reload after resetting: the state is never assumed.
    expect(api.getAccountMappings).toHaveBeenCalledTimes(2);
  });

  /**
   * r3 H9 — Como superadmin, en una clave de plataforma que tiene cuenta
   * guardada veo «Volver a la cuenta del sistema»; en una que ya usa la del
   * sistema no aparece. El backend no devuelve `override_*`: se decide por
   * `source`, el campo que sí llega.
   */
  it('r3 H9: el reset se ofrece solo cuando hay una fila guardada', async () => {
    const { component, api } = setup();
    expect(component.canReset(list[1])).toBeTrue();
    expect(component.canReset({ ...list[1], origin: 'system' })).toBeTrue();
    expect(component.canReset(list[0])).toBeFalse();
    expect(component.canReset(null)).toBeFalse();
    component.openModal(list[0]);
    await component.onReset();
    expect(api.resetMappingOverride).not.toHaveBeenCalled();
  });

  it('si no se confirma, no restablece nada', async () => {
    const { component, api } = setup(false);
    component.openModal(list[1]);
    await component.onReset();
    expect(api.resetMappingOverride).not.toHaveBeenCalled();
    expect(api.getAccountMappings).toHaveBeenCalledTimes(1);
  });

  /**
   * r13 H4/H13 — a member of a CxC/CxP balance group shows a read-only note
   * and cannot be overridden; the screen speaks plain Spanish.
   */
  it('una fila con follows_key explica que usa la cuenta de otro concepto y no se edita', () => {
    const { component, api } = setup();
    const follower = {
      ...list[0],
      id: '9',
      mapping_key: 'payment.received.accounts_receivable',
      follows_key: 'invoice.validated.accounts_receivable',
      follows_label: 'Factura validada · Cuentas por cobrar',
    } as AccountMapping;
    api.getAccountMappings.and.returnValue(of([follower, list[1]]));
    component['loadMappings']();
    const rows = component.rows();
    expect(rows[0].status_text).toBe(
      'Usa la misma cuenta que «Factura validada · Cuentas por cobrar»; cámbiala allí.',
    );
    const show = component.actions[0].show as (i: unknown) => boolean;
    expect(show(follower)).toBeFalse();
    expect(show(list[1])).toBeTrue();
    component.openModal(follower);
    expect(component.modalOpen()).toBeFalse();
    component.openModal(list[1]);
    expect(component.modalOpen()).toBeTrue();
  });

  it('los textos visibles no usan jerga en inglés', () => {
    const { component } = setup();
    const labels = [
      ...component.prefixOptions.map((o) => o.label),
      ...component.columns.map((c) => c.label),
      ...component.actions.map((a) => a.label as string),
    ].join('|');
    expect(labels).not.toMatch(/override|llave|invoice|payment|expense|payroll|inventory|\btax\b/i);
    expect(component.actions[0].label).toBe('Cambiar cuenta');
  });

  it('r14 H7: the name column shows the plan name when the account exists in the plan', () => {
    list.push({ id: '9', mapping_key: 'saas_x.expense', account_code: '237025', account_id: 9, source: 'default', account_status: 'meaning_mismatch', description: 'Nombre Vendix', plan_account_name: 'Embargos' });
    const { component } = setup();
    const rows = component.rows();
    list.pop();
    expect(rows.find((r) => r.mapping_key === 'saas_x.expense')?.description).toBe('Embargos');
    expect(rows.find((r) => r.mapping_key === 'saas_refund.revenue')?.description).toBe('Devoluciones en ventas');
  });

  describe('L42-L45', () => {
    const base = { source: 'default' as const, origin: 'system' as const };
    const eq: AccountMapping = { ...base, id: 'e', mapping_key: 'k.eq', account_code: '519999', account_id: 3, account_status: 'equivalent', effective_account_id: 30, effective_account_code: '519998', effective_account_name: 'Deudas de dudoso recaudo' };
    const mm: AccountMapping = { ...base, id: 'm', mapping_key: 'k.mm', account_code: '233525', account_id: 5, account_status: 'meaning_mismatch', effective_account_id: 50 };
    const ms: AccountMapping = { ...base, id: 's', mapping_key: 'k.ms', account_code: '1110', account_id: 6, account_status: 'missing' };

    it('L42 equivalent: precarga la cuenta efectiva y Guardar está deshabilitado hasta cambiarla', () => {
      const { component } = setup();
      component.openModal(eq);
      expect(component.form.controls.account_id.value).toBe(30);
      expect(component.saveDisabled()).toBeTrue();
      component.form.controls.account_id.setValue(31);
      expect(component.saveDisabled()).toBeFalse();
    });

    it('L42 meaning_mismatch y missing: no precargan nada', () => {
      const { component } = setup();
      component.openModal(mm);
      expect(component.form.controls.account_id.value).toBeNull();
      expect(component.saveDisabled()).toBeTrue();
      component.openModal(ms);
      expect(component.form.controls.account_id.value).toBeNull();
      component.form.controls.account_id.setValue(7);
      expect(component.saveDisabled()).toBeFalse();
    });

    it('L42: la columna muestra la cuenta efectiva y su nombre del plan', () => {
      const { component } = setup();
      component['mappings'].set([eq]);
      const row = component.rows()[0] as unknown as Record<string, string>;
      expect(row['shown_account_code']).toBe('519998');
      expect(row['description']).toBe('Deudas de dudoso recaudo');
      expect(component.columns.some((c) => c.key === 'shown_account_code')).toBeTrue();
    });

    it('L43: concepto, subtítulo y toast usan concept_label y caen a mapping_key', () => {
      const { component, api } = setup();
      const toast = TestBed.inject(ToastService) as unknown as { success: jasmine.Spy };
      component['mappings'].set([{ ...ms, concept_label: 'Ingreso por suscripción' }, eq]);
      const rows = component.rows() as unknown as Record<string, string>[];
      expect(rows[0]['concept_label']).toBe('Ingreso por suscripción');
      expect(rows[1]['concept_label']).toBe('k.eq');
      expect(component.columns[0].key).toBe('concept_label');
      component.openModal({ ...ms, concept_label: 'Ingreso por suscripción' });
      expect(component.overrideSubtitle()).toBe('Concepto: Ingreso por suscripción');
      component.form.controls.account_id.setValue(7);
      component.onSubmit();
      expect(api.setMappingOverride).toHaveBeenCalledWith('k.ms', 7);
      expect(toast.success).toHaveBeenCalledWith('Cuenta guardada para «Ingreso por suscripción».');
    });

    it('R9: Enter en el formulario no guarda si Guardar está deshabilitado (sin cambio)', () => {
      const { component, api } = setup();
      component.openModal(eq);
      expect(component.saveDisabled()).toBeTrue();
      component.onSubmit();
      expect(api.setMappingOverride).not.toHaveBeenCalled();
      component.form.controls.account_id.setValue(31);
      component.onSubmit();
      expect(api.setMappingOverride).toHaveBeenCalledWith('k.eq', 31);
    });

    it('L45: el badge de origen usa tokens del tema, sin hex', () => {
      const { component } = setup();
      const map = component.columns.find((c) => c.key === 'source')?.badgeConfig?.colorMap as Record<string, string>;
      expect(Object.values(map).every((v) => v.startsWith('var(--color-'))).toBeTrue();
    });
  });

  /** QUI-1233 — plantilla real: «Cuenta actual» nunca nombra una cuenta que el motor no usa. */
  describe('QUI-1233: «Cuenta actual» del modal', () => {
    const blocked = (status: string, extra: Record<string, unknown> = {}) =>
      ({
        id: 'b', mapping_key: 'k.b', account_code: '233525', account_id: 5, source: 'default',
        origin: 'system', account_status: status, plan_account_name: 'Otros', ...extra,
      }) as AccountMapping;
    function open(row: AccountMapping) {
      const { fixture, component } = setup(true, true);
      component.openModal(row);
      fixture.detectChanges();
      const form = (fixture.nativeElement as HTMLElement).querySelector('form')!;
      return {
        text: form.textContent!.replace(/\s+/g, ' '),
        alert: form.querySelector('p.text-error[role="alert"]')?.textContent?.trim(),
      };
    }

    for (const status of ['meaning_mismatch', 'missing']) {
      it(`${status}: muestra la transitoria que usa el motor, no la configurada`, () => {
        const { text, alert } = open(
          blocked(status, { suspense_account_code: '289580', suspense_account_name: 'Partidas por Clasificar' }),
        );
        expect(text).toContain('Cuenta actual: 289580 — Partidas por Clasificar');
        expect(text).not.toContain('233525');
        expect(alert).toBeUndefined();
      });

      it(`${status}: sin transitoria conocida avisa en rojo y no nombra ninguna cuenta`, () => {
        const { text, alert } = open(blocked(status));
        expect(text).not.toContain('Cuenta actual');
        expect(text).not.toContain('233525');
        expect(alert).toContain('van a la cuenta transitoria Partidas por Clasificar de tu plan');
      });
    }

    it('si el plan no tiene dónde crear la transitoria, dice que los asientos quedan pendientes', () => {
      const { alert } = open(blocked('missing', { suspense_account_code: null }));
      expect(alert).toContain('quedan pendientes en Contabilidad');
    });

    it('ok y equivalent siguen mostrando la cuenta que usa el motor', () => {
      expect(open(blocked('ok')).text).toContain('Cuenta actual: 233525 — Otros');
      TestBed.resetTestingModule();
      expect(
        open(blocked('equivalent', { effective_account_code: '233595', effective_account_name: 'Otros costos' })).text,
      ).toContain('Cuenta actual: 233595 — Otros costos');
    });
  });
});
