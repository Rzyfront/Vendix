import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';
import { TenantFacade } from '../../../../../../../core/store/tenant/tenant.facade';
import { AccountCodeSelectComponent } from '../../../../products/components/account-code-select.component';
import { AccountMappingDefaultsService } from '../../../../../../../shared/services/account-mapping-defaults.service';
import {
  ACCUMULATED_DEPRECIATION_ACCOUNT_PREFIXES,
  DEPRECIATION_EXPENSE_ACCOUNT_PREFIXES,
  FIXED_ASSET_COST_ACCOUNT_PREFIXES,
} from '../../../../../../../shared/utils/account-prefixes';
import { FixedAssetCategoriesModalComponent } from './fixed-asset-categories-modal.component';
import { AccountingService } from '../../../services/accounting.service';
import { ToastService } from '../../../../../../../shared/components/index';
import { FixedAssetCategory } from '../../../interfaces/accounting.interface';

/**
 * C5 (r5 H12) — the three accounts of a fixed-asset category: an emptied
 * selector is sent as null, so editing can remove an account and the category
 * goes back to the default mapping.
 */
describe('FixedAssetCategoriesModalComponent · cuentas de la categoría', () => {
  const defaultRows = [
    { mapping_key: 'depreciation.monthly.depreciation_expense', account_code: '516015', effective_account_code: '516015', effective_account_name: 'Equipo de computación' },
    { mapping_key: 'depreciation.monthly.accumulated_depreciation', account_code: '159205', effective_account_code: '159205', effective_account_name: 'Depreciación construcciones' },
    { mapping_key: 'disposal.fixed_asset.asset_cost', account_code: '152405', effective_account_code: '152405', effective_account_name: 'Equipo de oficina' },
  ];

  function setup(rows: Array<Record<string, unknown>> = defaultRows) {
    const service = {
      createFixedAssetCategory: jasmine.createSpy('create').and.returnValue(of({})),
      updateFixedAssetCategory: jasmine.createSpy('update').and.returnValue(of({})),
      deleteFixedAssetCategory: jasmine.createSpy('delete').and.returnValue(of({})),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AccountingService, useValue: service },
        {
          provide: TenantFacade,
          useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null },
        },
        {
          provide: AccountMappingDefaultsService,
          useValue: {
            storeRows: () => of(rows),
            namesByCode: () => of({ '516015': 'Depreciación equipo', '152805': 'Equipo de cómputo' }),
          },
        },
        { provide: ToastService, useValue: { show: jasmine.createSpy('show') } },
      ],
    });
    const fixture = TestBed.createComponent(FixedAssetCategoriesModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    return { component: fixture.componentInstance, service, fixture };
  }

  const category = {
    id: 7,
    name: 'Equipo de cómputo',
    default_useful_life_months: 60,
    default_depreciation_method: 'straight_line',
    default_salvage_percentage: 10,
    expense_account_code: '516015',
    asset_account_code: '152805',
    depreciation_account_code: '159230',
  } as unknown as FixedAssetCategory;

  it('editar y vaciar las tres cuentas envía null en las tres', () => {
    const { component, service } = setup();
    component.editCategory(category);
    component.form.patchValue({
      expense_account_code: null,
      asset_account_code: '',
      depreciation_account_code: null,
    });
    component.saveCategory();
    const dto = service.updateFixedAssetCategory.calls.mostRecent().args[1];
    expect(service.updateFixedAssetCategory.calls.mostRecent().args[0]).toBe(7);
    expect(dto.expense_account_code).toBeNull();
    expect(dto.asset_account_code).toBeNull();
    expect(dto.depreciation_account_code).toBeNull();
  });

  it('editar sin tocar las cuentas las reenvía tal cual', () => {
    const { component, service } = setup();
    component.editCategory(category);
    component.saveCategory();
    const dto = service.updateFixedAssetCategory.calls.mostRecent().args[1];
    expect(dto.expense_account_code).toBe('516015');
    expect(dto.asset_account_code).toBe('152805');
    expect(dto.depreciation_account_code).toBe('159230');
  });

  /** L52 — se renderiza la plantilla real y se leen los selectores. */
  it('L52/L46/L50: los tres selectores reciben sus prefijos y la cuenta heredada del mapeo', () => {
    const { component, fixture } = setup();
    fixture.componentRef.setInput('categories', [category]);
    component.showCreateForm();
    fixture.detectChanges();
    const selects = fixture.debugElement
      .queryAll(By.directive(AccountCodeSelectComponent))
      .map((d) => d.componentInstance as AccountCodeSelectComponent);
    expect(selects.length).toBe(3);
    const [expense, asset, depreciation] = selects;
    expect(expense.allowedPrefixes()).toBe(DEPRECIATION_EXPENSE_ACCOUNT_PREFIXES);
    expect(asset.allowedPrefixes()).toBe(FIXED_ASSET_COST_ACCOUNT_PREFIXES);
    expect(depreciation.allowedPrefixes()).toBe(ACCUMULATED_DEPRECIATION_ACCOUNT_PREFIXES);
    expect(expense.inheritedAccount()).toEqual({ code: '516015', name: 'Equipo de computación' });
    expect(asset.inheritedAccount()).toEqual({ code: '152405', name: 'Equipo de oficina' });
    expect(depreciation.inheritedAccount()).toEqual({ code: '159205', name: 'Depreciación construcciones' });
  });

  it('L46: la lista muestra código y nombre de las cuentas de la categoría', () => {
    const { fixture } = setup();
    fixture.componentRef.setInput('categories', [category]);
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Activo: 152805 · Equipo de cómputo');
    expect(text).toContain('Gasto: 516015 · Depreciación equipo');
    expect(text).toContain('Dep. acumulada: 159230');
  });

  it('L46: una categoría sin cuentas propias muestra «Por defecto: código · nombre» por cada una', () => {
    const { fixture } = setup();
    fixture.componentRef.setInput('categories', [
      { ...category, id: 8, expense_account_code: null, asset_account_code: null, depreciation_account_code: null },
    ]);
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Activo: Por defecto: 152405 · Equipo de oficina');
    expect(text).toContain('Gasto: Por defecto: 516015 · Equipo de computación');
    expect(text).toContain('Dep. acumulada: Por defecto: 159205 · Depreciación construcciones');
  });

  it('R4: con un mapeo bloqueado no ofrece su cuenta como default y avisa en rojo', () => {
    const blocked = defaultRows.map((r) => ({ ...r, account_status: 'meaning_mismatch' }));
    const { component, fixture } = setup(blocked);
    fixture.componentRef.setInput('categories', [
      { ...category, id: 8, expense_account_code: null, asset_account_code: null, depreciation_account_code: null },
    ]);
    component.showCreateForm();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');
    expect(text).not.toContain('Por defecto: 152405');
    expect(text).toContain('Activo: Por defecto: no sirve, va a Partidas por clasificar');
    expect(fixture.nativeElement.querySelectorAll('p.text-error[role="alert"]').length).toBe(3);
  });

  it('QUI-1246: en la lista, rojo solo en las cuentas por defecto que no sirven', () => {
    const rows = defaultRows.map((r, i) => (i === 0 ? { ...r, account_status: 'missing' } : r));
    const { fixture } = setup(rows);
    fixture.componentRef.setInput('categories', [
      { ...category, id: 8, expense_account_code: null, asset_account_code: null },
      category,
    ]);
    fixture.detectChanges();
    const red = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('span'))
      .filter((s) => getComputedStyle(s).color === 'rgb(239, 68, 68)')
      .map((s) => s.textContent!.trim());
    expect(red).toEqual(['Gasto: Por defecto: no sirve, va a Partidas por clasificar']);
  });
});
