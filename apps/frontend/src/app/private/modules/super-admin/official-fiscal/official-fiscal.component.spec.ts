import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { ApiErrorService } from '../../../../core/services/api-error.service';
import { DialogService, ToastService } from '../../../../shared/components/index';
import { OfficialFiscalComponent } from './official-fiscal.component';
import { OfficialFiscalAdminService, OfficialVersion } from './official-fiscal.service';

const version = (over: Partial<OfficialVersion>): OfficialVersion => ({
  id: 1,
  kind: 'withholding',
  code: 'COMPRAS',
  name: 'Compras generales',
  data: {
    rate: 0.025,
    min_uvt_threshold: 10,
    withholding_type: 'retefuente',
    applies_to: 'purchase',
    supplier_type_filter: 'any',
  },
  effective_from: '2025-06-01',
  state: 'draft',
  needs_review: false,
  source_ref: 'Decreto 572 de 2025',
  source_url: 'https://dian',
  notes: null,
  ...over,
});

describe('OfficialFiscalComponent (QUI-1208)', () => {
  const setup = async (versions: OfficialVersion[], confirmed = true, tab?: string) => {
    const api = jasmine.createSpyObj<OfficialFiscalAdminService>('OfficialFiscalAdminService', [
      'getVersions',
      'activate',
      'activateConfirmed',
      'withdraw',
    ]);
    api.getVersions.and.returnValue(of(versions));
    api.activate.and.returnValue(of({}));
    api.activateConfirmed.and.returnValue(of({ activated: 1, skipped: [] }));
    api.withdraw.and.returnValue(of({}));
    const params = convertToParamMap(tab ? { tab } : {});
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { queryParamMap: of(params), snapshot: { queryParamMap: params } } },
        { provide: OfficialFiscalAdminService, useValue: api },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(confirmed), prompt: () => Promise.resolve(confirmed ? ' Tarifa mal ' : undefined) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
      ],
    });
    const fixture = TestBed.createComponent(OfficialFiscalComponent);
    await fixture.whenStable();
    const dialog = TestBed.inject(DialogService);
    return { cmp: fixture.componentInstance, api, dialog, host: fixture.nativeElement as HTMLElement };
  };

  it('separa lo que falta validar con el contador de lo confirmado', async () => {
    const { cmp, host } = await setup([
      version({}),
      version({ id: 2, name: 'Software', needs_review: true }),
      version({ id: 3, name: 'Arroz', kind: 'product_category', data: { tax_rate_code: 'EXENTO', examples: [], condition: null } }),
    ]);
    expect(host.textContent).toContain('Para validar con el contador (1)');
    expect(cmp.confirmedCount()).toBe(1);
    cmp.filter.set('review');
    expect(cmp.rows().map((row) => row.name)).toEqual(['Software']);
    expect(cmp.rows()[0].summary).toBe('2,5 % desde 10 UVT · Compras');
  });

  it('la categoría muestra la tarifa vigente aunque haya un borrador más nuevo', async () => {
    const rate = (id: number, value: number, state: OfficialVersion['state']) =>
      version({
        id,
        kind: 'tax_rate',
        code: 'IVA_REDUCIDO',
        state,
        data: { tax_type: 'iva', treatment: 'gravado', rate: value, detail: null },
      });
    const { cmp } = await setup([
      rate(3, 0.06, 'draft'),
      rate(2, 0.05, 'current'),
      version({ id: 4, kind: 'product_category', data: { tax_rate_code: 'IVA_REDUCIDO', examples: [], condition: null } }),
    ], true, 'product_category');
    expect(cmp.rows()[0].summary).toBe('IVA 5 %');
  });

  it('no activa nada sin la confirmación de que se validó', async () => {
    const { cmp, api } = await setup([version({})], false);
    await cmp.activate(version({}));
    await cmp.activateConfirmed();
    expect(api.activate).not.toHaveBeenCalled();
    expect(api.activateConfirmed).not.toHaveBeenCalled();
  });

  it('activa el lote de la pestaña cuando se confirma', async () => {
    const { cmp, api } = await setup([version({})]);
    await cmp.activateConfirmed();
    expect(api.activateConfirmed).toHaveBeenCalledOnceWith('withholding');
    expect(api.getVersions).toHaveBeenCalledTimes(2);
  });

  it('lo vigente no se edita ni se activa otra vez: solo admite versión nueva o retirarla', async () => {
    const { cmp } = await setup([version({ state: 'current' })]);
    const visible = cmp.actions
      .filter((action) => !action.show || (action.show as (i: unknown) => boolean)(cmp.rows()[0]))
      .map((action) => action.label);
    expect(visible).toEqual(['Nueva versión', 'Ver la norma', 'Retirar por error']);
  });

  it('retira la vigente con su motivo, y nada si se cancela', async () => {
    const { cmp, api, dialog } = await setup([version({ state: 'current' })]);
    const prompt = spyOn(dialog, 'prompt').and.callThrough();
    await cmp.withdraw(version({ state: 'current' }));
    expect(api.withdraw).toHaveBeenCalledOnceWith(1, 'Tarifa mal');
    expect(api.getVersions).toHaveBeenCalledTimes(2);
    expect(prompt.calls.mostRecent().args[0].message).toContain('la seguirá usando hasta que actives la corregida');

    TestBed.resetTestingModule();
    const cancelled = await setup([version({ state: 'current' })], false);
    await cancelled.cmp.withdraw(version({ state: 'current' }));
    expect(cancelled.api.withdraw).not.toHaveBeenCalled();
  });
});
