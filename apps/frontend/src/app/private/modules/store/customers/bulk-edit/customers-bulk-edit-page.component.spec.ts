import { provideZonelessChangeDetection } from '@angular/core';
import { FormGroup } from '@angular/forms';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/index';
import { ListUrlStateService } from '../../../../../shared/services/list-url-state.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { PanelHistoryService } from '../../../../../shared/services/panel-history.service';
import { PriceTiersService } from '../../price-tiers/services/price-tiers.service';
import { BulkCustomerFieldControlComponent } from './bulk-customer-field-control.component';
import {
  EMPTY_BULK_CUSTOMER_FILTERS,
  EMPTY_BULK_CUSTOMER_OPTIONS,
  type BulkCustomerPage,
} from './bulk-edit-customers.interface';
import {
  findBulkCustomerField,
  type BulkCustomerFieldKey,
} from './bulk-editable-customer-fields.constant';
import {
  buildChangesForm,
  coerceCustomerFieldValue,
  CustomersBulkEditPageComponent,
} from './customers-bulk-edit-page.component';
import { CustomersBulkEditService } from './customers-bulk-edit.service';

describe('CustomersBulkEditPageComponent (QUI-1411)', () => {
  const setup = (options: object = {}) => {
    const pages: Subject<BulkCustomerPage>[] = [];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CustomersBulkEditService,
          useValue: {
            getPage: () => {
              const page = new Subject<BulkCustomerPage>();
              pages.push(page);
              return page;
            },
            getOptions: () => of({ ...EMPTY_BULK_CUSTOMER_OPTIONS, ...options }),
            getByIds: () => of([]),
          },
        },
        { provide: PriceTiersService, useValue: { list: () => of([]) } },
        { provide: AuthFacade, useValue: { isOwner: () => true } },
        { provide: ToastService, useValue: {} },
        { provide: PanelHistoryService, useValue: {} },
        { provide: ListUrlStateService, useValue: {} },
      ],
    });
    const page = TestBed.runInInjectionContext(
      () => new CustomersBulkEditPageComponent(),
    );
    return { page, pages };
  };

  it('una respuesta atrasada no pisa la del último filtro', () => {
    const { page, pages } = setup();
    page.onFiltersChanged({ ...EMPTY_BULK_CUSTOMER_FILTERS, tag_ids: [1] });

    pages[1].next({ data: [], total: 7 });
    pages[0].next({ data: [], total: 99 });

    expect(page.totalItems()).toBe(7);
    expect(page.fetching()).toBeFalse();
  });

  it('un texto activado y en blanco no deja aplicar', () => {
    const { page } = setup();
    page.selectedIds.set(new Set([1]));
    page.activeFields.set(new Set<BulkCustomerFieldKey>(['phone']));

    expect(page.canApply()).toBeFalse();
    expect(page.incompleteReason()).toContain('Borrar en todos');

    page.changesForm.get('phone')?.setValue('3001112233');
    expect(page.canApply()).toBeTrue();
  });

  it('sin permiso para manejar segmentos no se ofrece moverlos', () => {
    expect(setup().page.hiddenFields()).toContain('segment_action');
    TestBed.resetTestingModule();
    expect(
      setup({ can_manage_segments: true }).page.hiddenFields(),
    ).not.toContain('segment_action');
  });
});

describe('«Borrar en todos» (QUI-1411)', () => {
  const render = async (key: BulkCustomerFieldKey, form: FormGroup) => {
    TestBed.configureTestingModule({
      imports: [BulkCustomerFieldControlComponent],
      // `app-input` la inyecta, y ella pide HttpClient y la tienda.
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(BulkCustomerFieldControlComponent);
    fixture.componentRef.setInput('field', findBulkCustomerField(key));
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('active', true);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const press = async (label: string) => {
      Array.from(element.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === label)!
        .click();
      await fixture.whenStable();
    };
    return { element, press };
  };

  for (const [key, empty] of [
    ['phone', null],
    ['fiscal_responsibilities', []],
  ] as const) {
    it(`${key}: se elige a propósito y se puede deshacer`, async () => {
      const field = findBulkCustomerField(key)!;
      const form = buildChangesForm();
      const { element, press } = await render(key, form);
      const sent = () => coerceCustomerFieldValue(field, form.get(key)?.value);

      expect(sent()).toBeUndefined();
      await press('Borrar en todos');
      expect(sent()).toEqual(empty);
      expect(element.textContent).toContain('Se borrará en todos');

      await press('No borrar');
      expect(sent()).toBeUndefined();
      expect(element.textContent).not.toContain('Se borrará en todos');
    });
  }
});
