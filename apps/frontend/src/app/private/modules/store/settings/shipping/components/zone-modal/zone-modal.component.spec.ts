import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { City, CountryService, Department } from '../../../../../../../services/country.service';
import { ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ShippingZone } from '../../interfaces/shipping-zones.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import { ZoneModalComponent } from './zone-modal.component';

/**
 * QUI-1373 — la ventana de zona esperaba un catálogo externo antes de mostrar
 * lo guardado: con el catálogo lento o caído salía vacía y no dejaba guardar.
 */
describe('ZoneModalComponent', () => {
  const zone: ShippingZone = {
    id: 5,
    name: 'Centro',
    display_name: 'Zona centro',
    countries: ['CO'],
    regions: ['Antioquia'],
    cities: ['Medellín', 'Envigado'],
    zip_codes: [],
    is_active: true,
    is_system: false,
  };

  let shipping: jasmine.SpyObj<ShippingMethodsService>;
  let country: jasmine.SpyObj<CountryService>;
  let fixture: ComponentFixture<ZoneModalComponent>;

  function render(inputs: Record<string, unknown> = { mode: 'edit', zone }): ZoneModalComponent {
    TestBed.configureTestingModule({
      imports: [ZoneModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ShippingMethodsService, useValue: shipping },
        { provide: CountryService, useValue: country },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['show']) },
        // Lo pide `app-input`, que también sirve para dinero.
        { provide: CurrencyFormatService, useValue: { currencyFormatStyle: () => 'comma_dot', currencyDecimals: () => 0 } },
      ],
    });
    fixture = TestBed.createComponent(ZoneModalComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  const savedDto = () => shipping.updateZone.calls.mostRecent().args[1];

  beforeEach(() => {
    shipping = jasmine.createSpyObj<ShippingMethodsService>('ShippingMethodsService', ['updateZone', 'createZone']);
    shipping.updateZone.and.returnValue(of(zone));
    shipping.createZone.and.returnValue(of(zone));
    country = jasmine.createSpyObj<CountryService>('CountryService', ['getDepartments', 'getCitiesByDepartment']);
    country.getDepartments.and.resolveTo([{ id: 1, name: 'Antioquia' }, { id: 2, name: 'Valle del Cauca' }]);
    country.getCitiesByDepartment.and.resolveTo([
      { id: 1, name: 'Medellín', departmentId: 1 },
      { id: 2, name: 'Envigado', departmentId: 1 },
    ]);
  });

  it('muestra lo guardado y deja guardar aunque el catálogo no haya respondido', () => {
    country.getDepartments.and.returnValue(new Promise<Department[]>(() => undefined));
    const c = render();
    expect(c.form.value.name).toBe('Centro');
    expect(c.form.valid).toBeTrue();
    c.form.patchValue({ name: 'Centro y norte' });
    c.onSubmit();
    expect(savedDto()).toEqual(
      jasmine.objectContaining({
        name: 'Centro y norte',
        regions: ['Antioquia'],
        cities: ['Medellín', 'Envigado'],
      }),
    );
  });

  it('con el catálogo caído no pierde ciudades y ofrece reintentar', async () => {
    country.getDepartments.and.resolveTo([]);
    const c = render();
    await fixture.whenStable();
    expect(c.catalogFailed()).toBeTrue();
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Reintentar');
    expect(c.cityOptions().map((o) => o.value)).toEqual(['Medellín', 'Envigado']);

    c.form.patchValue({ departments: ['Antioquia', 'Valle del Cauca'] });
    await c.onDepartmentsChange(['Antioquia', 'Valle del Cauca']);
    c.onSubmit();
    expect(savedDto().cities).toEqual(['Medellín', 'Envigado']);
  });

  it('con ciudades y sin departamento dice qué cubre y deja quitarlas', async () => {
    const c = render({ mode: 'edit', zone: { ...zone, regions: [], cities: ['Medellín'] } });
    await fixture.whenStable();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent!;
    expect(text).toContain('Esta zona cubrirá Medellín.');
    expect(text).not.toContain('Todo Colombia');
    expect(text).not.toContain('Selecciona primero');
    expect(c.cityOptions().map((o) => o.value)).toEqual(['Medellín']);

    c.onCitiesChange([]);
    expect(c.coverageSummary()).toContain('Esta zona cubrirá todo Colombia');
  });

  it('al quitar un departamento quita sus ciudades', async () => {
    const c = render();
    await fixture.whenStable();
    country.getCitiesByDepartment.and.resolveTo([{ id: 9, name: 'Cali', departmentId: 2 }] as City[]);
    c.form.patchValue({ departments: ['Valle del Cauca'] });
    await c.onDepartmentsChange(['Valle del Cauca']);
    expect(c.selectedCities()).toEqual([]);
  });

  it('reconoce «Bogotá» y «Guajira» aunque el catálogo los escriba distinto', async () => {
    country.getDepartments.and.resolveTo([{ id: 3, name: 'Bogotá D.C.' }, { id: 4, name: 'La Guajira' }]);
    country.getCitiesByDepartment.and.callFake(async (id: number) =>
      id === 3
        ? [{ id: 30, name: 'Bogotá D.C.', departmentId: 3 }]
        : [{ id: 40, name: 'Riohacha', departmentId: 4 }],
    );
    const c = render({ mode: 'edit', zone: { ...zone, regions: ['Bogotá'], cities: ['Bogotá'] } });
    await fixture.whenStable();
    expect(c.catalogFailed()).toBeFalse();
    expect(c.departmentOptions().map((o) => o.value)).toEqual(['Bogotá', 'La Guajira']);
    expect(c.cityOptions().map((o) => o.value)).toEqual(['Bogotá']);

    c.form.patchValue({ departments: ['Bogotá', 'Guajira'] });
    await c.onDepartmentsChange(['Bogotá', 'Guajira']);
    expect(c.catalogFailed()).toBeFalse();
    expect(c.cityOptions().map((o) => o.value)).toEqual(['Bogotá', 'Riohacha']);
    c.onSubmit();
    expect(savedDto().cities).toEqual(['Bogotá']);
  });

  it('un departamento que no existe en el catálogo no pide reintentar para siempre', async () => {
    const c = render({ mode: 'edit', zone: { ...zone, regions: ['Antioquia', 'Inventado'] } });
    await fixture.whenStable();
    expect(c.catalogFailed()).toBeFalse();
    await c.onDepartmentsChange(['Antioquia', 'Inventado']);
    expect(c.selectedCities()).toEqual(['Medellín', 'Envigado']);
  });

  it('una zona de otro país no ofrece departamentos de Colombia', async () => {
    const c = render({ mode: 'edit', zone: { ...zone, countries: ['EC'], regions: [], cities: [] } });
    await fixture.whenStable();
    expect(country.getDepartments).not.toHaveBeenCalled();
    expect(c.departmentOptions()).toEqual([]);
    expect(c.catalogFailed()).toBeFalse();
  });

  it('vaciar el nombre para mostrar lo quita; el país de la zona se respeta', () => {
    const c = render({ mode: 'edit', zone: { ...zone, countries: ['EC'] } });
    c.form.patchValue({ display_name: '' });
    c.onSubmit();
    expect(savedDto().display_name).toBeNull();
    expect(savedDto().countries).toEqual(['EC']);
  });

  it('dice qué métodos usan la zona antes de cambiarla', () => {
    render({ mode: 'edit', zone, used_by: ['Domicilio', 'Moto'] });
    expect(document.body.textContent).toContain('Domicilio, Moto');
  });
});
