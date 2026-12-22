import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { OfficialUvtComponent } from './official-uvt.component';
import { OfficialUvt, OfficialUvtService } from './official-uvt.service';

describe('OfficialUvtComponent (QUI-1207)', () => {
  const uvt2026: OfficialUvt = {
    id: 2,
    year: 2026,
    value_cop: 52374,
    effective_from: '2026-01-01T00:00:00.000Z',
    source_ref: 'Resolución DIAN 000238',
  };

  const setup = async () => {
    const api = jasmine.createSpyObj<OfficialUvtService>('OfficialUvtService', [
      'getAll',
      'create',
      'update',
    ]);
    api.getAll.and.returnValue(of({ values: [uvt2026], missing_years: [2027] }));
    api.create.and.returnValue(of({}));
    api.update.and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: OfficialUvtService, useValue: api },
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
    const fixture = TestBed.createComponent(OfficialUvtComponent);
    await fixture.whenStable();
    return { fixture, cmp: fixture.componentInstance, api };
  };

  it('avisa el año que falta y ofrece registrarlo', async () => {
    const { fixture } = await setup();
    const text: string = fixture.nativeElement.textContent;
    expect(text).toContain('Falta la UVT 2027');
    expect(text).toContain('Registrar UVT 2027');
  });

  it('registra el año nuevo, mostrando antes la variación frente al anterior', async () => {
    const { fixture, cmp, api } = await setup();
    cmp.openCreate(2027);
    expect(cmp.formStatus()).toBe('INVALID');
    cmp.form.patchValue({ value_cop: 55000 });
    await fixture.whenStable();
    expect(cmp.formYear()).toBe(2027);
    expect(cmp.variation()).toBe('Sube 5,01 % frente a 2026 (52374).');

    // El año máximo del formulario depende de la fecha real: se prueba 2026.
    cmp.form.patchValue({ year: 2026 });
    expect(cmp.formStatus()).toBe('VALID');
    cmp.save();
    expect(api.create).toHaveBeenCalledOnceWith({
      year: 2026,
      value_cop: 55000,
      source_ref: '',
    });
    expect(cmp.isModalOpen()).toBeFalse();
    expect(api.getAll).toHaveBeenCalledTimes(2);
  });

  it('editar corrige el valor del mismo año', async () => {
    const { cmp, api } = await setup();
    cmp.openEdit(uvt2026);
    cmp.form.patchValue({ value_cop: 52375 });
    cmp.save();
    expect(api.update).toHaveBeenCalledOnceWith({
      year: 2026,
      value_cop: 52375,
      source_ref: 'Resolución DIAN 000238',
    });
    expect(api.create).not.toHaveBeenCalled();
  });
});
