import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { FiscalAccountingMappingsStepComponent } from './fiscal-accounting-mappings-step.component';
import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';
import { DialogService } from '../../dialog/dialog.service';
import { ToastService } from '../../toast/toast.service';
import {
  AccountMappingsFormComponent,
  AccountMappingsValue,
  MappingKeyDef,
  MappingRowNote,
} from '../../forms/account-mappings-form/account-mappings-form.component';
import { ButtonComponent } from '../../button/button.component';

/** Stand-in for the shared form: the step only needs its public API. */
@Component({ selector: 'app-account-mappings-form', standalone: true, template: '' })
class FormStub {
  readonly initialValue = input<Partial<AccountMappingsValue> | null>(null);
  readonly disabled = input(false);
  readonly mappingKeys = input<MappingKeyDef[]>([]);
  readonly rowNotes = input<Record<string, MappingRowNote>>({});
  readonly scope = input('store');
  readonly storeId = input<number | null>(null);
  readonly validityChange = output<boolean>();
  readonly valueChange = output<AccountMappingsValue>();
  readonly applyDefaultsClicked = output<void>();
  value: AccountMappingsValue = { mappings: {} };
  markAllTouched(): void {}
  applyDefaults(): void {}
  getValue(): AccountMappingsValue {
    return this.value;
  }
}

describe('FiscalAccountingMappingsStepComponent — r13 H7/H13/H2', () => {
  let fixture: ComponentFixture<FiscalAccountingMappingsStepComponent>;
  let wizard: { commitStep: jasmine.Spy; loadPrefill: jasmine.Spy; [k: string]: unknown };
  let keysResponse: unknown;
  let httpRef: { put: jasmine.Spy };

  const keys = [
    { key: 'invoice.validated.revenue', label: 'Factura validada · Ingresos' },
    { key: 'invoice.validated.accounts_receivable', label: 'Factura validada · Cuentas por cobrar' },
    { key: 'payment.received.accounts_receivable', label: 'Pago recibido · Cuentas por cobrar' },
  ];

  async function create(rows: unknown[]) {
    wizard = {
      userScope: signal('store'),
      lastStatus: signal({ fiscal_scope: 'STORE' }),
      prefill: signal({ accounting_mappings: { complete: false, suspense_keys: [] } }),
      fiscalContextKey: signal('k'),
      storeContext: () => ({}),
      commitStep: jasmine.createSpy('commitStep').and.resolveTo(),
      loadPrefill: jasmine.createSpy('loadPrefill').and.resolveTo(),
    };
    const http = {
      get: (url: string) => {
        if (url.endsWith('/keys')) return keysResponse === 'fail' ? throwError(() => new Error('boom')) : of(keysResponse);
        if (url.includes('/suggestions')) return of({ data: { industry: 'x', industry_label: 'X', items: [] } });
        return of({ data: rows });
      },
      put: jasmine.createSpy('put').and.returnValue(of({})),
    };
    httpRef = http;
    await TestBed.configureTestingModule({
      imports: [FiscalAccountingMappingsStepComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: HttpClient, useValue: http },
        { provide: FiscalActivationWizardService, useValue: wizard },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        { provide: ToastService, useValue: { info: jasmine.createSpy(), warning: jasmine.createSpy(), error: jasmine.createSpy() } },
      ],
    })
      .overrideComponent(FiscalAccountingMappingsStepComponent, {
        set: { imports: [FormStub, ButtonComponent] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(FiscalAccountingMappingsStepComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    const form = fixture.debugElement.children[0].query((d) => d.componentInstance instanceof FormStub)
      .componentInstance as FormStub;
    return { cmp: fixture.componentInstance, form };
  }

  beforeEach(() => {
    keysResponse = { data: keys };
  });

  it('H7: a `missing` row with no account blocks «Continuar» (same criterion as the backend)', async () => {
    const { cmp, form } = await create([
      { mapping_key: 'invoice.validated.revenue', account_id: null, source: 'default', account_status: 'missing' },
      { mapping_key: 'invoice.validated.accounts_receivable', account_id: 5, source: 'default', account_status: 'ok' },
    ]);
    form.value = { mappings: { 'invoice.validated.revenue': null, 'invoice.validated.accounts_receivable': 5 } };
    const result = await cmp.submit();
    expect(result).toBeNull();
    expect(cmp.localError()).toContain('Factura validada · Ingresos');
    expect(wizard.commitStep).not.toHaveBeenCalled();
  });

  it('H7: a row with an account and a blocking status still blocks; ok and equivalent do not', async () => {
    const { cmp, form } = await create([
      { mapping_key: 'invoice.validated.revenue', account_id: 4, source: 'default', account_status: 'not_postable' },
      { mapping_key: 'invoice.validated.accounts_receivable', account_id: 5, source: 'default', account_status: 'equivalent' },
      { mapping_key: 'payment.received.accounts_receivable', account_id: 6, source: 'default', account_status: 'ok' },
    ]);
    form.value = { mappings: { 'invoice.validated.revenue': 4, 'invoice.validated.accounts_receivable': 5, 'payment.received.accounts_receivable': 6 } };
    expect(await cmp.submit()).toBeNull();
    expect(cmp.localError()).toContain('Factura validada · Ingresos');
    expect(cmp.localError()).not.toContain('Cuentas por cobrar');
  });

  it('H7: once the person picks an account on a missing row, it no longer blocks', async () => {
    const { cmp, form } = await create([
      { mapping_key: 'invoice.validated.revenue', account_id: null, source: 'default', account_status: 'missing' },
    ]);
    form.value = { mappings: { 'invoice.validated.revenue': 77 } };
    await cmp.submit();
    expect(cmp.localError()).toBeNull();
    expect(wizard.commitStep).toHaveBeenCalled();
  });

  it('H7: with every row usable, «Continuar» without changes advances', async () => {
    const { cmp, form } = await create([
      { mapping_key: 'invoice.validated.revenue', account_id: 4, source: 'default', account_status: 'ok' },
    ]);
    form.value = { mappings: { 'invoice.validated.revenue': 4 } };
    expect(await cmp.submit()).not.toBeNull();
    expect(wizard.commitStep).toHaveBeenCalled();
  });

  it('H13a: if /keys fails there is an error and no local catalog; «Continuar» does not advance', async () => {
    keysResponse = 'fail';
    const { cmp } = await create([]);
    expect(cmp.mappingKeys()).toEqual([]);
    expect(cmp.localError()).toContain('No se pudieron cargar');
    expect(await cmp.submit()).toBeNull();
    expect(wizard.commitStep).not.toHaveBeenCalled();
  });

  it('H13a: an empty /keys response is also an error', async () => {
    keysResponse = { data: [] };
    const { cmp } = await create([]);
    expect(cmp.localError()).toContain('No se pudo cargar el catálogo');
  });

  it('H13c: «Aplicar propuesta» says that groupings and other-type accounts are replaced', async () => {
    const { cmp } = await create([
      { mapping_key: 'invoice.validated.revenue', account_id: 4, source: 'default', account_status: 'ok' },
    ]);
    cmp.suggestion.set({
      industry: 'x', industry_label: 'X',
      items: [{ mapping_key: 'invoice.validated.revenue', account_code: '4135', account_id: 9, account_name: 'N', differs_from_default: true }],
    });
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Reemplaza las cuentas que apuntan a una agrupación o a otro tipo de cuenta');
    expect(text).not.toContain('Las cuentas que personalizaste no se cambian');
  });

  it('H2: a row that follows another key gets a read-only note in the form keys and never blocks', async () => {
    const { cmp, form } = await create([
      { mapping_key: 'invoice.validated.accounts_receivable', account_id: 5, source: 'default', account_status: 'ok' },
      {
        mapping_key: 'payment.received.accounts_receivable', account_id: null, source: 'default', account_status: 'missing',
        follows_key: 'invoice.validated.accounts_receivable', follows_label: 'Factura validada · Cuentas por cobrar',
      },
    ]);
    const follower = cmp.formKeys().find((k) => k.key === 'payment.received.accounts_receivable');
    expect(follower?.followsNote).toBe('Usa la misma cuenta que «Factura validada · Cuentas por cobrar»; cámbiala allí.');
    expect(cmp.formKeys().find((k) => k.key === 'invoice.validated.revenue')?.followsNote).toBeNull();
    form.value = { mappings: { 'invoice.validated.accounts_receivable': 5, 'payment.received.accounts_receivable': null } };
    expect(await cmp.submit()).not.toBeNull();
  });

  it('r14 H4: an equivalent row preloads the effective account, and keeping it is not a change', async () => {
    const { cmp, form } = await create([
      {
        mapping_key: 'invoice.validated.revenue', account_id: 5, source: 'default', account_status: 'equivalent',
        effective_account_id: 8, effective_account_code: '236575', effective_account_name: 'Retenciones',
      },
    ]);
    expect(cmp.initial()?.mappings?.['invoice.validated.revenue']).toBe(8);
    // The line says «Usamos…», never «Cambio sin guardar», on the untouched row.
    expect(cmp.rowNotes()['invoice.validated.revenue']?.text).toContain('Usamos 236575');
    form.value = { mappings: { 'invoice.validated.revenue': 8 } };
    expect(await cmp.submit()).not.toBeNull();
    expect(httpRef.put).not.toHaveBeenCalled();
    expect(wizard.commitStep).toHaveBeenCalled();
  });

  it('r14 H4: an equivalent row without effective id keeps the system account (previous behavior)', async () => {
    const { cmp } = await create([
      { mapping_key: 'invoice.validated.revenue', account_id: 5, source: 'default', account_status: 'equivalent' },
    ]);
    expect(cmp.initial()?.mappings?.['invoice.validated.revenue']).toBe(5);
  });
  it('r14 H4: a meaning_mismatch row starts empty, explains the suspense account and keeping it empty is not a change', async () => {
    const { cmp, form } = await create([
      {
        mapping_key: 'invoice.validated.revenue', account_id: 5, source: 'default', account_status: 'meaning_mismatch',
        reason_text: 'es otra cuenta', suspense_account_code: '2895', suspense_account_name: 'Partidas por Clasificar',
      },
    ]);
    expect(cmp.initial()?.mappings?.['invoice.validated.revenue']).toBeNull();
    const note = cmp.rowNotes()['invoice.validated.revenue'];
    expect(note?.text).toContain('2895');
    expect(note?.pending).toBeFalsy();
    // Still empty: it blocks «Continuar» and nothing is saved.
    form.value = { mappings: { 'invoice.validated.revenue': null } };
    expect(await cmp.submit()).toBeNull();
    expect(cmp.localError()).toContain('Factura validada · Ingresos');
    expect(httpRef.put).not.toHaveBeenCalled();
    // Picking an account is a change and unblocks.
    form.value = { mappings: { 'invoice.validated.revenue': 77 } };
    cmp.currentMappings.set({ 'invoice.validated.revenue': 77 });
    expect(cmp.rowNotes()['invoice.validated.revenue']?.pending).toBeTrue();
    expect(await cmp.submit()).not.toBeNull();
    expect(httpRef.put).toHaveBeenCalled();
  });

  it('r14 H4: a missing row with an account id also starts empty and is not a change', async () => {
    const { cmp } = await create([
      { mapping_key: 'invoice.validated.revenue', account_id: 9, source: 'default', account_status: 'missing' },
    ]);
    expect(cmp.initial()?.mappings?.['invoice.validated.revenue']).toBeNull();
    expect(cmp.rowNotes()['invoice.validated.revenue']?.text).toContain('Partidas por Clasificar');
  });
});
