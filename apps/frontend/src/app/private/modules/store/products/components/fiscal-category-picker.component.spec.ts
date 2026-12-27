import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormControl, FormGroup } from '@angular/forms';
import { of, throwError } from 'rxjs';
import {
  OfficialTaxRateData,
  TaxTreatment,
} from '../../../../../shared/official-fiscal/official-fiscal.model';
import {
  FiscalCategorySuggestion,
  StoreOfficialFiscalService,
} from '../../../../../shared/official-fiscal/store-official-fiscal.service';
import { StoreTaxLike, TaxPrefill, withCreatedTax } from '../utils/fiscal-category.util';
import { FiscalCategoryPickerComponent } from './fiscal-category-picker.component';

const suggestion = (
  code: string,
  treatment: TaxTreatment,
  rate: number | null,
  tax_type: OfficialTaxRateData['tax_type'] = 'iva',
): FiscalCategorySuggestion => {
  const row = { id: 1, effective_from: '2026-01-01', source_ref: 'ET', source_url: null };
  return {
    category: { ...row, code, name: code, data: { tax_rate_code: 'X', examples: [], condition: null } },
    tax: { ...row, code: 'X', name: 'X', data: { tax_type, treatment, rate, detail: null } },
  };
};

const IVA19: StoreTaxLike = { id: 1, name: 'IVA', tax_type: 'iva', tax_rates: [{ rate: '0.19' }] };
const IVA5: StoreTaxLike = { id: 2, name: 'IVA 5', tax_type: null, tax_rates: [{ rate: '0.05' }] };
const IVA0: StoreTaxLike = { id: 3, name: 'IVA Exento', tax_type: 'iva', tax_rates: [{ rate: '0' }] };
const INC8: StoreTaxLike = { id: 4, name: 'INC', tax_type: 'inc', tax_rates: [{ rate: '0.08' }] };
const ICA: StoreTaxLike = { id: 9, name: 'ICA', tax_type: 'ica', tax_rates: [{ rate: '0.01' }] };

describe('FiscalCategoryPickerComponent (QUI-1208)', () => {
  const setup = async (
    value: { tax?: number[]; code?: string | null; excluded?: boolean } = {},
    options: { taxes?: StoreTaxLike[]; vatBlocked?: boolean; table?: unknown } = {},
  ) => {
    const categories = [
      suggestion('EMBUTIDOS', 'gravado', 0.05),
      suggestion('HUEVOS', 'exento', 0),
      suggestion('FRUTAS', 'excluido', null),
      suggestion('RESTAURANTE', 'gravado', 0.08, 'inc'),
      suggestion('GASEOSA', 'gravado', null, 'ibua'),
    ];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: StoreOfficialFiscalService,
          useValue: {
            getTable: () => options.table ?? of({ on_date: '', tax_rates: [], categories }),
          },
        },
      ],
    });
    const form = new FormGroup({
      tax_category_ids: new FormControl(value.tax ?? []),
      fiscal_category_code: new FormControl(value.code ?? null),
      iva_excluded: new FormControl(value.excluded ?? false),
    });
    const fixture = TestBed.createComponent(FiscalCategoryPickerComponent);
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('taxCategories', options.taxes ?? [IVA19, IVA5, IVA0, INC8, ICA]);
    fixture.componentRef.setInput('vatBlocked', options.vatBlocked ?? false);
    await fixture.whenStable();
    return { fixture, form, cmp: fixture.componentInstance, host: fixture.nativeElement as HTMLElement };
  };

  it('elegir la categoría deja puesto el impuesto y conserva lo que no es IVA ni consumo', async () => {
    const { cmp, form } = await setup({ tax: [1, 9] });
    cmp.choose('EMBUTIDOS');
    expect(form.value).toEqual({
      tax_category_ids: [9, 2],
      fiscal_category_code: 'EMBUTIDOS',
      iva_excluded: false,
    });
    cmp.choose('RESTAURANTE');
    expect(form.value.tax_category_ids).toEqual([9, 4]);
  });

  it('exento asigna IVA 0 %; excluido quita el IVA y marca el producto', async () => {
    const { cmp, form } = await setup({ tax: [1] });
    cmp.choose('HUEVOS');
    expect(form.value).toEqual(
      jasmine.objectContaining({ tax_category_ids: [3], iva_excluded: false }),
    );
    cmp.choose('FRUTAS');
    expect(form.value).toEqual(
      jasmine.objectContaining({ tax_category_ids: [], iva_excluded: true }),
    );
  });

  it('de restaurante a una categoría excluida quita el consumo y conserva los demás', async () => {
    const { fixture, cmp, form, host } = await setup({ tax: [9] });
    cmp.choose('RESTAURANTE');
    expect(form.value.tax_category_ids).toEqual([9, 4]);
    cmp.choose('FRUTAS');
    await fixture.whenStable();
    expect(form.value).toEqual({
      tax_category_ids: [9],
      fiscal_category_code: 'FRUTAS',
      iva_excluded: true,
    });
    expect(host.textContent).toContain('Ya está puesto en este producto');
  });

  it('producto guardado con consumo en categoría excluida: no dice que ya está puesto', async () => {
    const { fixture, cmp, form, host } = await setup({ tax: [4], code: 'FRUTAS', excluded: true });
    expect(form.value.tax_category_ids).toEqual([4]);
    expect(host.textContent).not.toContain('Ya está puesto en este producto');
    cmp.apply();
    await fixture.whenStable();
    expect(form.value.tax_category_ids).toEqual([]);
    expect(host.textContent).toContain('Ya está puesto en este producto');
  });

  it('abrir un producto guardado no le cambia el impuesto; solo ofrece usarlo', async () => {
    const { form, host, cmp } = await setup({ tax: [1], code: 'EMBUTIDOS' });
    expect(form.value.tax_category_ids).toEqual([1]);
    expect(form.dirty).toBeFalse();
    expect(host.textContent).toContain('Usar este impuesto');
    cmp.apply();
    expect(form.value.tax_category_ids).toEqual([2]);
  });

  it('después de la propuesta la persona pone otro impuesto y se respeta', async () => {
    const { fixture, cmp, form } = await setup();
    cmp.choose('FRUTAS');
    form.patchValue({ tax_category_ids: [1] });
    await fixture.whenStable();
    expect(form.value.tax_category_ids).toEqual([1]);
    expect(form.value.iva_excluded).toBeFalse();
    expect(form.value.fiscal_category_code).toBe('FRUTAS');
  });

  it('marcar excluido a mano quita el IVA y conserva los demás, también el consumo', async () => {
    for (const [tax, kept] of [[[1, 9], [9]], [[4, 9], [4, 9]]]) {
      TestBed.resetTestingModule();
      const { fixture, cmp, form } = await setup({ tax });
      cmp.setExcluded(true);
      await fixture.whenStable();
      expect(form.value).toEqual(
        jasmine.objectContaining({ tax_category_ids: kept, iva_excluded: true }),
      );
    }
  });

  it('si la tienda no tiene el impuesto, no toca nada y ofrece crearlo', async () => {
    const { fixture, cmp, form, host } = await setup({ tax: [1] }, { taxes: [IVA19] });
    const asked: TaxPrefill[] = [];
    cmp.createTax.subscribe((prefill) => asked.push(prefill));
    cmp.choose('EMBUTIDOS');
    await fixture.whenStable();
    expect(form.value.tax_category_ids).toEqual([1]);
    expect(host.textContent).toContain('Crear impuesto');
    cmp.requestTax();
    expect(asked).toEqual([{ name: 'IVA 5 %', tax_type: 'iva', rate: 5 }]);
    // Al crearlo reemplaza al IVA anterior: el producto solo admite uno.
    expect(withCreatedTax([1, 9], IVA5, [IVA19, ICA])).toEqual([9, 2]);
  });

  it('de excluida a una categoría cuyo impuesto falta: quita la marca y no toca impuestos', async () => {
    for (const code of ['HUEVOS', 'EMBUTIDOS', 'RESTAURANTE']) {
      TestBed.resetTestingModule();
      const { cmp, form } = await setup({ tax: [9] }, { taxes: [IVA19, ICA] });
      cmp.choose('FRUTAS');
      expect(form.value.iva_excluded).toBeTrue();
      cmp.choose(code);
      expect(cmp.plan()?.status).toBe('missing');
      expect(form.value).toEqual({
        tax_category_ids: [9],
        fiscal_category_code: code,
        iva_excluded: false,
      });
    }
  });

  it('un IVA 0 % llamado «Excluido» no se toma como exento', async () => {
    const { cmp, form } = await setup({}, { taxes: [{ ...IVA0, name: 'Excluido' }] });
    cmp.choose('HUEVOS');
    expect(form.value.tax_category_ids).toEqual([]);
    expect(cmp.plan()).toEqual({
      status: 'missing',
      prefill: { name: 'IVA Exento', tax_type: 'iva', rate: 0 },
    });
  });

  it('no responsable de IVA: explica y no lo agrega; IBUA solo informa', async () => {
    const { fixture, cmp, form, host } = await setup({}, { vatBlocked: true });
    cmp.choose('EMBUTIDOS');
    await fixture.whenStable();
    expect(form.value.tax_category_ids).toEqual([]);
    expect(host.textContent).toContain('no es responsable de IVA');
    cmp.choose('GASEOSA');
    expect(cmp.plan()).toEqual({ status: 'informative' });
    expect(form.value.tax_category_ids).toEqual([]);
  });

  it('sin tabla activa o sin permiso el producto se edita igual y avisa del contador', async () => {
    const { host } = await setup({ tax: [1] }, { table: throwError(() => new Error('403')) });
    expect(host.querySelector('app-selector')).toBeNull();
    expect(host.textContent).toContain('la última palabra sobre el impuesto la tiene tu contador');
  });
});
