import { Component, forwardRef, input, model, output, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NgClass } from '@angular/common';
import { ControlValueAccessor, FormsModule, NG_VALUE_ACCESSOR } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';

import { AccountMappingsComponent } from './account-mappings.component';
import { AccountMapping } from '../../interfaces/accounting.interface';
import { selectAccountMappings, selectAccountMappingsLoading } from '../../state/selectors/accounting.selectors';
import { saveAccountMappings } from '../../state/actions/accounting.actions';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AppType } from '../../../../../../core/models/environment.enum';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';

@Component({ selector: 'app-card', standalone: true, template: '<ng-content />' })
class CardStub {
  readonly responsive = input(false);
  readonly padding = input(true);
}

@Component({ selector: 'app-button', standalone: true, template: '<button [disabled]="disabled()" (click)="clicked.emit()"><ng-content /></button>' })
class ButtonStub {
  readonly variant = input('primary');
  readonly size = input('md');
  readonly disabled = input(false);
  readonly clicked = output<void>();
}

@Component({ selector: 'app-icon', standalone: true, template: '' })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
}

@Component({ selector: 'app-empty-state', standalone: true, template: '' })
class EmptyStateStub {
  readonly icon = input('');
  readonly title = input('');
  readonly description = input('');
  readonly showActionButton = input(false);
  readonly showRefreshButton = input(false);
  readonly showClearFilters = input(false);
}

@Component({ selector: 'vendix-mapping-finder-bar', standalone: true, template: '' })
class MappingFinderBarStub {
  readonly criteria = model<Record<string, string>>({});
  readonly groups = input<unknown[]>([]);
  readonly loading = input(false);
  readonly invalidCount = input(0);
  readonly unassignedCount = input(0);
  readonly resultCount = input(0);
  readonly totalCount = input(0);
  readonly expandAll = output<void>();
  readonly collapseAll = output<void>();
}

@Component({
  selector: 'app-account-select',
  standalone: true,
  template: '<button type="button" (click)="chooseAccount()">Elegir cuenta</button>',
  providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => AccountSelectStub), multi: true }],
})
class AccountSelectStub implements ControlValueAccessor {
  readonly allowedPrefixes = input<readonly string[]>([]);
  readonly clearable = input(true);
  readonly disabled = input(false);
  private onChange: (value: number) => void = () => {};

  writeValue(_value: number | null): void {}
  registerOnChange(fn: (value: number) => void): void { this.onChange = fn; }
  registerOnTouched(_fn: () => void): void {}
  chooseAccount(): void { this.onChange(777); }
}

describe('AccountMappingsComponent — D.2 prepared disposition keys', () => {
  let fixture: ComponentFixture<AccountMappingsComponent>;
  let store: { select: jasmine.Spy; dispatch: jasmine.Spy };

  const keys = [
    'order_item.prepared_waste.shrinkage',
    'order_item.prepared_reuse.inventory',
    'order_item.prepared_disposition.cogs',
  ];
  const mappings: AccountMapping[] = [
    ...keys.map((mapping_key, index) => ({
      mapping_key,
      account_code: ['5295', '1435', '6135'][index],
      account_id: index + 1,
      description: `Cuenta D2 ${index + 1}`,
      source: 'default' as const,
    })),
    {
      mapping_key: 'order_item.unrelated.inventory',
      account_code: '1435',
      account_id: 4,
      description: 'No mostrar esta cuenta',
      source: 'default',
    },
    {
      mapping_key: 'order_item.prepared_waste.shrinkage.extra',
      account_code: '5295',
      account_id: 5,
      description: 'No mostrar este sufijo',
      source: 'default',
    },
  ];

  beforeEach(async () => {
    store = {
      select: jasmine.createSpy('select').and.callFake((selector: unknown) => {
        if (selector === selectAccountMappings) return of(mappings);
        if (selector === selectAccountMappingsLoading) return of(false);
        throw new Error('Unexpected selector');
      }),
      dispatch: jasmine.createSpy('dispatch'),
    };

    await TestBed.configureTestingModule({
      imports: [AccountMappingsComponent],
      providers: [
        { provide: Store, useValue: store },
        { provide: HttpClient, useValue: { get: () => of({ data: keys.map((key, index) => ({ key, description: `Etiqueta D2 ${index + 1}` })) }) } },
        { provide: TenantFacade, useValue: { currentEnvironment: signal(null) } },
        { provide: AuthFacade, useValue: { fiscalScope: signal('STORE') } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error'), success: jasmine.createSpy('success') } },
      ],
    }).overrideComponent(AccountMappingsComponent, {
      set: { imports: [FormsModule, NgClass, CardStub, ButtonStub, IconStub, EmptyStateStub, AccountSelectStub, MappingFinderBarStub] },
    }).compileComponents();

    fixture = TestBed.createComponent(AccountMappingsComponent);
    fixture.detectChanges();
  });

  it('renders only the three D.2 order-item mappings and saves a selected override', () => {
    const component = fixture.componentInstance;
    expect(component.mapping_groups().map((group) => group.key)).toEqual(['restaurant_ops']);
    expect(component.mapping_groups()[0].mappings.map((mapping) => mapping.mapping_key)).toEqual(keys);

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Cocina y Producción');
    keys.forEach((_key, index) => expect(text).toContain(`Etiqueta D2 ${index + 1}`));
    expect(text).not.toContain('No mostrar esta cuenta');
    expect(text).not.toContain('No mostrar este sufijo');

    const selectButton = fixture.nativeElement.querySelector('app-account-select button') as HTMLButtonElement;
    selectButton.click();
    fixture.detectChanges();
    expect(component.changed_mappings().get(keys[0])).toBe(777);

    const saveButton = fixture.nativeElement.querySelectorAll('app-button button')[1] as HTMLButtonElement;
    expect(saveButton.disabled).toBeFalse();
    saveButton.click();
    expect(store.dispatch).toHaveBeenCalledWith(saveAccountMappings({
      mappings: [{ mapping_key: keys[0], account_id: 777, origin: 'user' }],
    }));
  });
});

describe('AccountMappingsComponent — QUI-1092 automatic accounting switch', () => {
  let fixture: ComponentFixture<AccountMappingsComponent>;
  let http: { get: jasmine.Spy; patch: jasmine.Spy };

  const autoAccounting = signal<boolean | null>(null);
  const setSwitch = (value: boolean | null) => autoAccounting.set(value);
  const gateStub = {
    planSwitch: (key: string) => (key === 'auto_accounting_enabled' ? autoAccounting() : null),
    planSwitchOffers: () => ({}),
    currentPlan: () => null,
  };

  beforeEach(async () => {
    http = {
      get: jasmine.createSpy('get').and.callFake((url: string) =>
        url.includes('account-mappings/keys')
          ? of({ data: [] })
          : of({ data: { settings: { module_flows: { accounting: { invoicing: false } } } } }),
      ),
      patch: jasmine.createSpy('patch').and.returnValue(of({})),
    };
    await TestBed.configureTestingModule({
      imports: [AccountMappingsComponent],
      providers: [
        { provide: Store, useValue: { select: () => of([]), dispatch: jasmine.createSpy('dispatch') } },
        { provide: HttpClient, useValue: http },
        { provide: TenantFacade, useValue: { currentEnvironment: signal(AppType.STORE_ADMIN) } },
        { provide: AuthFacade, useValue: { fiscalScope: signal('STORE') } },
        { provide: AccessGateService, useValue: gateStub },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error'), success: jasmine.createSpy('success') } },
      ],
    }).overrideComponent(AccountMappingsComponent, {
      set: { imports: [FormsModule, NgClass, CardStub, ButtonStub, IconStub, EmptyStateStub, AccountSelectStub, MappingFinderBarStub] },
    }).compileComponents();

    autoAccounting.set(null);
    fixture = TestBed.createComponent(AccountMappingsComponent);
    fixture.detectChanges();
    fixture.componentInstance.flow_toggles.set({ invoicing: false });
  });

  it('con el plan sin contabilidad automática, activar un flujo abre el aviso de mejorar plan y no guarda', () => {
    setSwitch(false);
    fixture.componentInstance.toggleFlow('invoicing');
    expect(http.patch).not.toHaveBeenCalled();
    expect(fixture.componentInstance.isFlowEnabled('invoicing')).toBeFalse();
    const lock = TestBed.inject(PlanPaywallService).lock();
    expect(lock?.key).toBe('auto_accounting');
    expect(lock?.family?.name).toBe('Contabilidad automática');
  });

  it('desactivar un flujo sigue permitido aunque el plan no incluya la contabilidad automática', () => {
    setSwitch(false);
    fixture.componentInstance.flow_toggles.set({ invoicing: true });
    fixture.componentInstance.toggleFlow('invoicing');
    expect(http.patch).toHaveBeenCalledTimes(1);
    expect(TestBed.inject(PlanPaywallService).lock()).toBeNull();
  });

  it('con el interruptor sin definir (null) activar un flujo guarda como siempre', () => {
    setSwitch(null);
    fixture.componentInstance.toggleFlow('invoicing');
    expect(http.patch).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.isFlowEnabled('invoicing')).toBeTrue();
    expect(TestBed.inject(PlanPaywallService).lock()).toBeNull();
  });
});

describe('AccountMappingsComponent — buscador, filtros y cuentas inválidas', () => {
  let fixture: ComponentFixture<AccountMappingsComponent>;

  const mappings: AccountMapping[] = [
    { mapping_key: 'invoice.validated.accounts_receivable', account_code: '130505', account_id: 1, description: 'Clientes nacionales', source: 'store', account_status: 'ok' },
    { mapping_key: 'invoice.validated.revenue', account_code: '4135', account_id: 2, description: 'Comercio al por mayor', source: 'default', account_status: 'not_postable' },
    { mapping_key: 'payroll.approved.salary_expense', account_code: '510506', account_id: 3, description: 'Sueldos', source: 'default', account_status: 'inactive' },
    { mapping_key: 'payroll.approved.salaries_payable', account_code: '2505', description: 'Salarios por pagar', source: 'default', account_status: 'missing' },
  ];
  const catalog = [
    { key: 'invoice.validated.accounts_receivable', label: 'Factura validada · Cuentas por cobrar', description: 'Cuentas por cobrar' },
    { key: 'invoice.validated.revenue', label: 'Factura validada · Ingresos', description: 'Ingresos' },
    { key: 'payroll.approved.salary_expense', label: 'Nómina aprobada · Gasto de sueldos', description: 'Gasto de sueldos' },
    { key: 'payroll.approved.salaries_payable', label: 'Nómina aprobada · Salarios por pagar', description: 'Salarios por pagar' },
  ];

  async function setup() {
    await TestBed.configureTestingModule({
      imports: [AccountMappingsComponent],
      providers: [
        {
          provide: Store,
          useValue: {
            select: (selector: unknown) => (selector === selectAccountMappings ? of(mappings) : of(false)),
            dispatch: jasmine.createSpy('dispatch'),
          },
        },
        { provide: HttpClient, useValue: { get: () => of({ data: catalog }) } },
        { provide: TenantFacade, useValue: { currentEnvironment: signal(null) } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error'), success: jasmine.createSpy('success') } },
      ],
    }).overrideComponent(AccountMappingsComponent, {
      set: { imports: [FormsModule, NgClass, CardStub, ButtonStub, IconStub, EmptyStateStub, AccountSelectStub, MappingFinderBarStub] },
    }).compileComponents();
    fixture = TestBed.createComponent(AccountMappingsComponent);
    fixture.detectChanges();
  }

  beforeEach(() => sessionStorage.removeItem('vendix:accounting-finder:mappings:store'));
  afterEach(() => sessionStorage.removeItem('vendix:accounting-finder:mappings:store'));

  it('marca de entrada las filas con cuenta de agrupación, inactiva o sin cuenta', async () => {
    await setup();
    const c = fixture.componentInstance;
    // r3 H10: a missing system code posts to the suspense account: invalid, not «sin asignar».
    expect(c.invalid_count()).toBe(3);
    expect(c.unassigned_count()).toBe(0);
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('cuenta de agrupación');
    expect(text).toContain('subcuenta auxiliar que acepte movimientos');
    expect(text).not.toContain('no recibe asientos');
    expect(text).toContain('La cuenta está inactiva');
    expect(text).toContain('La cuenta no existe en el plan de cuentas');
    expect(text).not.toContain('Sin cuenta en el plan de cuentas');
    expect(text).toContain('van a la cuenta transitoria Partidas por Clasificar de tu plan');
    // Concept labels, never the internal key.
    expect(text).toContain('Factura validada');
    expect(text).not.toContain('invoice.validated');
  });

  it('agrupa por flujo con contador y problemas por grupo', async () => {
    await setup();
    const groups = fixture.componentInstance.mapping_groups();
    expect(groups.map((g) => [g.key, g.mappings.length, g.total, g.problems])).toEqual([
      ['invoicing', 2, 2, 1],
      ['payroll', 2, 2, 2],
    ]);
  });

  it('busca por concepto («Nómina aprobada») y combina con el estado', async () => {
    await setup();
    const c = fixture.componentInstance;
    c.criteria.set({ search: 'nomina aprobada' });
    expect(c.mapping_groups().map((g) => g.key)).toEqual(['payroll']);
    c.criteria.set({ search: 'nomina aprobada', state: 'invalid' });
    expect(c.mapping_groups()[0].mappings.map((m) => m.account_code)).toEqual(['510506', '2505']);
    expect(c.mapping_groups()[0].total).toBe(2);
    c.criteria.set({ class_code: '4' });
    expect(c.shown_count()).toBe(1);
  });

  it('elegir otra cuenta NO marca la fila como ok hasta guardar y recargar (B11)', async () => {
    await setup();
    const c = fixture.componentInstance;
    c.onAccountSelected('invoice.validated.revenue', 777);
    expect(c.rowState(mappings[1])).toBe('invalid');
    expect(c.invalid_count()).toBe(3);
  });

  it('el botón de reset se llama «Volver a las cuentas del sistema»', async () => {
    await setup();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Volver a las cuentas del sistema');
    expect(text).not.toContain('Restablecer Defaults');
  });

  /**
   * r3 H10 — Como comercio, «Volver a las cuentas del sistema» (que dice que
   * borra las cuentas que elegí) solo se habilita si elegí alguna: filas
   * guardadas por el asistente o el backfill (`origin` system o ausente) no.
   */
  it('r3 H10: el reset se habilita solo por elecciones del comercio', async () => {
    await setup();
    // Row 0 is stored (`source: 'store'`) but nobody chose it (no `origin: 'user'`).
    expect(fixture.componentInstance.has_custom_mappings()).toBeFalse();
  });

  it('colapsar y expandir grupos', async () => {
    await setup();
    const c = fixture.componentInstance;
    c.collapseAllGroups();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('app-account-select').length).toBe(0);
    c.toggleGroup('payroll');
    fixture.detectChanges();
    // Mobile card + desktop row per concept.
    expect(fixture.nativeElement.querySelectorAll('app-account-select').length).toBe(4);
    c.expandAllGroups();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('app-account-select').length).toBe(8);
  });

  it('los filtros se conservan al volver a la pantalla en la sesión', async () => {
    await setup();
    fixture.componentInstance.criteria.set({ group: 'payroll', state: 'invalid' });
    fixture.detectChanges();
    fixture.destroy();
    TestBed.resetTestingModule();
    await setup();
    expect(fixture.componentInstance.criteria()).toEqual({ group: 'payroll', state: 'invalid' });
    // Inactive 510506 and missing 2505 (r3 H10: missing goes to the suspense account).
    expect(fixture.componentInstance.shown_count()).toBe(2);
  });
});

describe('AccountMappingsComponent — estado de cada fila según el motor (P1 = B)', () => {
  let fixture: ComponentFixture<AccountMappingsComponent>;

  const mappings: AccountMapping[] = [
    { mapping_key: 'invoice.validated.accounts_receivable', account_code: '130505', account_id: 1, description: 'Clientes nacionales', source: 'default', origin: 'system', account_status: 'ok', is_system_default: true },
    { mapping_key: 'invoice.validated.revenue', account_code: '413505', account_id: 2, description: 'Venta de mercancías', source: 'store', origin: 'user', account_status: 'ok' },
    { mapping_key: 'payroll.approved.health_payable', account_code: '237005', account_id: 3, description: 'Aportes a EPS', source: 'default', origin: 'system', account_status: 'equivalent', effective_account_code: '237006', effective_account_name: 'Aportes a EPS' },
    { mapping_key: 'payroll.approved.health_employer', account_code: '510568', account_id: 4, description: 'Aportes ARP', source: 'default', origin: 'system', account_status: 'meaning_mismatch', plan_account_name: 'Aportes ARP', reason_text: 'en tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto' },
    { mapping_key: 'payroll.approved.salaries_payable', account_code: '2505', account_id: 5, description: 'Salarios por pagar', source: 'default', origin: 'system', account_status: 'not_postable' },
  ];
  const catalog = mappings.map((m) => ({ key: m.mapping_key, label: `Flujo · ${m.mapping_key}`, description: m.mapping_key }));

  beforeEach(async () => {
    sessionStorage.removeItem('vendix:accounting-finder:mappings:store');
    await TestBed.configureTestingModule({
      imports: [AccountMappingsComponent],
      providers: [
        {
          provide: Store,
          useValue: {
            select: (selector: unknown) => (selector === selectAccountMappings ? of(mappings) : of(false)),
            dispatch: jasmine.createSpy('dispatch'),
          },
        },
        { provide: HttpClient, useValue: { get: () => of({ data: catalog }) } },
        { provide: TenantFacade, useValue: { currentEnvironment: signal(null) } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error'), success: jasmine.createSpy('success') } },
      ],
    }).overrideComponent(AccountMappingsComponent, {
      set: { imports: [FormsModule, NgClass, CardStub, ButtonStub, IconStub, EmptyStateStub, AccountSelectStub, MappingFinderBarStub] },
    }).compileComponents();
    fixture = TestBed.createComponent(AccountMappingsComponent);
    fixture.detectChanges();
  });

  afterEach(() => sessionStorage.removeItem('vendix:accounting-finder:mappings:store'));

  it('muestra cada estado con el texto exacto', () => {
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Cuenta del sistema');
    expect(text).toContain('Elegida por ti');
    expect(text).toContain('Usamos 237006 «Aportes a EPS», equivalente a la cuenta del sistema');
    expect(text).toContain('En tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto.');
    expect(text).toContain('Mientras no elijas una, los asientos de este concepto van a la cuenta transitoria Partidas por Clasificar de tu plan.');
    expect(text).toContain('subcuenta auxiliar que acepte movimientos');
  });

  it('el equivalente cuenta como usable; mismatch y agrupación como inválidas', () => {
    const c = fixture.componentInstance;
    expect(c.rowState(mappings[2])).toBe('ok');
    expect(c.rowState(mappings[3])).toBe('invalid');
    expect(c.rowState(mappings[4])).toBe('invalid');
    expect(c.invalid_count()).toBe(2);
  });
});


describe('AccountMappingsComponent — r13 H8/H9/H13/H2', () => {
  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('STORE');
  const rows: AccountMapping[] = [
    { mapping_key: 'invoice.validated.revenue', account_code: '413505', account_id: 1, description: 'Ventas', source: 'store', account_status: 'ok' },
    {
      mapping_key: 'payroll.approved.health_payable', account_code: '237005', account_id: 2, description: 'EPS del sistema', source: 'default',
      account_status: 'equivalent', effective_account_id: 9, effective_account_code: '237006', effective_account_name: 'Aportes a EPS',
    },
    {
      mapping_key: 'payment.received.accounts_receivable', account_code: '130505', account_id: 3, description: 'Clientes', source: 'default',
      account_status: 'ok', follows_key: 'invoice.validated.accounts_receivable', follows_label: 'Factura validada · Cuentas por cobrar',
    },
  ];
  let store: { select: jasmine.Spy; dispatch: jasmine.Spy };
  let fixture: ComponentFixture<AccountMappingsComponent>;

  beforeEach(async () => {
    fiscalScope.set('STORE');
    store = {
      select: jasmine.createSpy('select').and.callFake((selector: unknown) =>
        selector === selectAccountMappings ? of(rows) : of(false),
      ),
      dispatch: jasmine.createSpy('dispatch'),
    };
    await TestBed.configureTestingModule({
      imports: [AccountMappingsComponent],
      providers: [
        { provide: Store, useValue: store },
        { provide: HttpClient, useValue: { get: () => of({ data: [] }) } },
        { provide: TenantFacade, useValue: { currentEnvironment: signal(null) } },
        { provide: AuthFacade, useValue: { fiscalScope } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error'), success: jasmine.createSpy('success') } },
      ],
    }).overrideComponent(AccountMappingsComponent, {
      set: { imports: [FormsModule, NgClass, CardStub, ButtonStub, IconStub, EmptyStateStub, AccountSelectStub, MappingFinderBarStub] },
    }).compileComponents();
    fixture = TestBed.createComponent(AccountMappingsComponent);
  });

  it('H8: the selectors hide «Quitar cuenta» (clearable=false)', () => {
    fixture.detectChanges();
    const selects = fixture.debugElement.queryAll(By.directive(AccountSelectStub));
    expect(selects.length).toBeGreaterThan(0);
    selects.forEach((s) => expect((s.componentInstance as AccountSelectStub).clearable()).toBeFalse());
  });

  it('H13b: an equivalent row shows and selects the effective account, not the system code', () => {
    fixture.detectChanges();
    const c = fixture.componentInstance;
    const row = rows[1];
    expect(c.getSelectedAccountId(row)).toBe(9);
    expect(c.shownAccountCode(row)).toBe('237006');
    expect(c.shownAccountName(row)).toBe('Aportes a EPS');
    expect(c.getSelectedAccountId(rows[0])).toBe(1);
    expect(c.shownAccountCode(rows[0])).toBe('413505');
  });

  it('H2: a row that follows another key is read-only with the one-line note and no selector', () => {
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Usa la misma cuenta que «Factura validada · Cuentas por cobrar»; cámbiala allí.');
    // two of the three rows keep a selector (mobile + desktop copy each)
    const withSelector = fixture.debugElement.queryAll(By.directive(AccountSelectStub)).length;
    expect(withSelector).toBe(4);
  });

  it('H9: with fiscal_scope ORGANIZATION it says so and cannot save or reset', () => {
    fiscalScope.set('ORGANIZATION');
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Estos mapeos son de la organización (contabilidad consolidada)');
    const buttons = Array.from(fixture.nativeElement.querySelectorAll('app-button button')) as HTMLButtonElement[];
    expect(buttons.every((b) => b.disabled)).toBeTrue();
    fixture.componentInstance.has_changes.set(true);
    fixture.componentInstance.saveMappings();
    expect(store.dispatch).not.toHaveBeenCalledWith(jasmine.objectContaining({ type: saveAccountMappings.type }));
    fixture.debugElement.queryAll(By.directive(AccountSelectStub)).forEach((s) =>
      expect((s.componentInstance as AccountSelectStub).disabled()).toBeTrue(),
    );
  });

  it('H9: with fiscal_scope STORE there is no organization note and the screen stays editable', () => {
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('contabilidad consolidada');
    fixture.debugElement.queryAll(By.directive(AccountSelectStub)).forEach((s) =>
      expect((s.componentInstance as AccountSelectStub).disabled()).toBeFalse(),
    );
  });

  it('r14 H7: a red default row shows the name of the plan, not the Vendix catalog name', () => {
    fixture.detectChanges();
    const row: AccountMapping = {
      mapping_key: 'payroll.approved.embargos', account_code: '237025', account_id: 4, description: 'Nombre Vendix',
      plan_account_name: 'Embargos', source: 'default', account_status: 'meaning_mismatch',
    };
    expect(fixture.componentInstance.shownAccountName(row)).toBe('Embargos');
  });

  it('r14 H8: with fiscal_scope ORGANIZATION the row line never asks to choose here', () => {
    fiscalScope.set('ORGANIZATION');
    fixture.detectChanges();
    const row: AccountMapping = {
      mapping_key: 'x', account_code: '2650', account_id: 4, description: 'd', source: 'default', account_status: 'missing',
    };
    const text = fixture.componentInstance.statusLine(row)?.text ?? '';
    expect(text).toContain('Mientras no tenga una cuenta válida');
    expect(text).not.toContain('Mientras no elijas una');
  });

  it('r14 H9: the sticky header holds only the title and the buttons; the explanation is a collapsible', () => {
    fixture.detectChanges();
    const sticky = fixture.nativeElement.querySelector('.sticky') as HTMLElement;
    expect(sticky.querySelector('h2')).not.toBeNull();
    expect(sticky.querySelectorAll('p').length).toBe(0);
    const details = fixture.nativeElement.querySelector('details') as HTMLElement;
    expect(details).not.toBeNull();
    expect(details.textContent).not.toContain('fecha de corte');
    expect(details.textContent).not.toContain('237025');
  });

  it('r14 H12: followers of the canonical key do not inflate the problem counts', () => {
    const c = fixture.componentInstance;
    c.all_mappings.set([
      { mapping_key: 'invoice.validated.accounts_receivable', account_code: '1305', account_id: 1, description: 'd', source: 'default', account_status: 'missing' },
      { mapping_key: 'payment.received.accounts_receivable', account_code: '1305', account_id: 1, description: 'd', source: 'default', account_status: 'missing', follows_key: 'invoice.validated.accounts_receivable' },
    ] as AccountMapping[]);
    expect(c.invalid_count()).toBe(1);
    expect(c.mapping_groups().reduce((n, g) => n + g.problems, 0)).toBe(1);
  });
});

describe('AccountMappingsComponent — r11 H16 template real (allowedPrefixes y clearable)', () => {
  const rows: AccountMapping[] = [
    { mapping_key: 'invoice.validated.revenue', account_code: '413505', account_id: 1, description: 'Ventas', source: 'store', account_status: 'ok' },
  ];

  it('el template real pasa allowedPrefixes del catálogo y clearable=false al selector', async () => {
    const store = {
      select: jasmine.createSpy('select').and.callFake((selector: unknown) =>
        selector === selectAccountMappings ? of(rows) : of(false),
      ),
      dispatch: jasmine.createSpy('dispatch'),
    };
    await TestBed.configureTestingModule({
      imports: [AccountMappingsComponent],
      providers: [
        { provide: Store, useValue: store },
        {
          provide: HttpClient,
          useValue: {
            get: () => of({ data: [{ key: 'invoice.validated.revenue', label: 'Factura validada · Ingresos', description: 'Ventas', allowed_prefixes: ['4'] }] }),
          },
        },
        { provide: TenantFacade, useValue: { currentEnvironment: signal(null) } },
        { provide: AuthFacade, useValue: { fiscalScope: signal('STORE') } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error'), success: jasmine.createSpy('success') } },
      ],
    }).overrideComponent(AccountMappingsComponent, {
      set: { imports: [FormsModule, NgClass, CardStub, ButtonStub, IconStub, EmptyStateStub, AccountSelectStub, MappingFinderBarStub] },
    }).compileComponents();
    const fixture = TestBed.createComponent(AccountMappingsComponent);
    fixture.detectChanges();
    const select = fixture.debugElement.query(By.directive(AccountSelectStub)).componentInstance as AccountSelectStub;
    expect(select.allowedPrefixes()).toEqual(['4']);
    expect(select.clearable()).toBeFalse();
  });
});
