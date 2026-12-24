import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { ToastService } from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { OfficialFiscalAdminService, OfficialVersion } from '../official-fiscal.service';
import {
  OfficialVersionFormModalComponent,
  OfficialVersionFormRequest,
} from './official-version-form-modal.component';

describe('OfficialVersionFormModalComponent (QUI-1208)', () => {
  const compras: OfficialVersion = {
    id: 7,
    kind: 'withholding',
    code: 'COMPRAS',
    name: 'Compras generales',
    data: {
      rate: 0.025,
      min_uvt_threshold: 0,
      withholding_type: 'retefuente',
      applies_to: 'purchase',
      supplier_type_filter: 'any',
    },
    effective_from: '2025-06-01',
    state: 'current',
    needs_review: false,
    source_ref: 'Decreto 572 de 2025',
    source_url: 'https://dian',
    notes: null,
  };

  const setup = async (request: OfficialVersionFormRequest) => {
    const api = jasmine.createSpyObj<OfficialFiscalAdminService>('OfficialFiscalAdminService', [
      'createVersion',
      'updateVersion',
    ]);
    api.createVersion.and.returnValue(of({}));
    api.updateVersion.and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: OfficialFiscalAdminService, useValue: api },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => {},
            format: (v: number) => String(v),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(OfficialVersionFormModalComponent);
    fixture.componentRef.setInput('request', request);
    fixture.componentRef.setInput('versions', [compras]);
    await fixture.whenStable();
    return { cmp: fixture.componentInstance, api };
  };

  it('una versión nueva pide su fecha y su norma, no hereda las de la ley anterior', async () => {
    const { cmp, api } = await setup({ mode: 'version', kind: 'withholding', source: compras });
    expect(cmp.form.controls.effective_from.value).toBe('');
    expect(cmp.form.controls.source_ref.value).toBe('');
    expect(cmp.form.controls.min_uvt_threshold.value).toBe('0');
    cmp.save();
    expect(api.createVersion).not.toHaveBeenCalled();

    cmp.form.patchValue({ effective_from: '2027-01-01', rate: '3.5' });
    cmp.save();
    expect(api.createVersion).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({
        code: 'COMPRAS',
        effective_from: '2027-01-01',
        source_url: null,
        data: {
          rate: 0.035,
          min_uvt_threshold: 0,
          withholding_type: 'retefuente',
          applies_to: 'purchase',
          supplier_type_filter: 'any',
        },
      }),
    );
  });

  it('exento guarda tarifa 0 y excluido guarda «sin tarifa»', async () => {
    const { cmp, api } = await setup({ mode: 'create', kind: 'tax_rate', source: null });
    cmp.form.patchValue({ name: 'Prueba', code: 'prueba', effective_from: '2027-01-01', rate: '19' });
    cmp.form.patchValue({ treatment: 'exento' });
    cmp.save();
    cmp.form.patchValue({ treatment: 'excluido' });
    cmp.save();
    const data = api.createVersion.calls.allArgs().map(([dto]) => dto.data);
    expect(data).toEqual([
      { tax_type: 'iva', treatment: 'exento', rate: 0, detail: null },
      { tax_type: 'iva', treatment: 'excluido', rate: null, detail: null },
    ]);
  });

  it('los rangos de salarios quedan seguidos, sin huecos', async () => {
    const { cmp, api } = await setup({ mode: 'create', kind: 'salary_table', source: null });
    cmp.addBracket();
    cmp.brackets.patchValue([
      { to_uvt: '95', rate: '0', add_uvt: '0' },
      { rate: '19', add_uvt: '0' },
    ]);
    cmp.form.patchValue({ name: 'Artículo 383', effective_from: '2027-01-01' });
    cmp.save();
    expect(api.createVersion.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({
        code: 'ART_383',
        data: {
          brackets: [
            { from_uvt: 0, to_uvt: 95, marginal_rate: 0, add_uvt: 0 },
            { from_uvt: 95, to_uvt: null, marginal_rate: 0.19, add_uvt: 0 },
          ],
        },
      }),
    );
  });
});
