import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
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
  function setup() {
    const service = {
      createFixedAssetCategory: jasmine.createSpy('create').and.returnValue(of({})),
      updateFixedAssetCategory: jasmine.createSpy('update').and.returnValue(of({})),
      deleteFixedAssetCategory: jasmine.createSpy('delete').and.returnValue(of({})),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AccountingService, useValue: service },
        { provide: ToastService, useValue: { show: jasmine.createSpy('show') } },
      ],
    });
    TestBed.overrideComponent(FixedAssetCategoriesModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(FixedAssetCategoriesModalComponent);
    return { component: fixture.componentInstance, service };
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
});
