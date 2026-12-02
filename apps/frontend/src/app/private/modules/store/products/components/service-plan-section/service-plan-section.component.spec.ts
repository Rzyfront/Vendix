import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Component, input, model, provideZonelessChangeDetection, signal } from '@angular/core';
import { FormControl, FormGroup } from '@angular/forms';
import { of } from 'rxjs';
import { ServicePlanSectionComponent } from './service-plan-section.component';
import { ServicePlanItineraryComponent } from './service-plan-itinerary.component';
import { PlanDeparture, ServicePlan, ServicePlansService } from '../../services/service-plans.service';
import { ToastService } from '../../../../../../shared/components';

@Component({ selector: 'app-service-plan-itinerary', standalone: true, template: '' })
class ItineraryStubComponent {
  readonly productId = input<number>();
  readonly durationDays = input<number | null>(null);
  readonly activities = model<unknown[]>([]);
}

function planForm(values: Record<string, unknown> = {}): FormGroup {
  return new FormGroup({
    plan_duration_nights: new FormControl(values['plan_duration_nights'] ?? null),
    plan_price_mode: new FormControl(values['plan_price_mode'] ?? 'per_group'),
    plan_departure_mode: new FormControl(values['plan_departure_mode'] ?? null),
    plan_min_pax: new FormControl(values['plan_min_pax'] ?? null),
    plan_max_pax: new FormControl(values['plan_max_pax'] ?? null),
    plan_includes: new FormControl(''),
    plan_excludes: new FormControl(''),
    plan_recommendations: new FormControl(''),
  });
}

describe('ServicePlanSectionComponent (QUI-1090)', () => {
  let fixture: ComponentFixture<ServicePlanSectionComponent>;
  let plans: jasmine.SpyObj<ServicePlansService>;

  async function create(inputs: Record<string, unknown>, form = planForm()): Promise<HTMLElement> {
    fixture = TestBed.createComponent(ServicePlanSectionComponent);
    fixture.componentRef.setInput('form', form);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    plans = jasmine.createSpyObj<ServicePlansService>('ServicePlansService', [
      'get',
      'createDeparture',
      'updateDeparture',
    ]);
    plans.get.and.returnValue(
      of({
        departures: [],
        activities: [],
      } as unknown as ServicePlan),
    );
    TestBed.configureTestingModule({
      imports: [ServicePlanSectionComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: (v: number) => `$${v.toLocaleString('es-CO')}`,
          },
        },
        { provide: ServicePlansService, useValue: plans },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    // The itinerary has its own spec; keep it out of this one.
    TestBed.overrideComponent(ServicePlanSectionComponent, {
      remove: { imports: [ServicePlanItineraryComponent] },
      add: { imports: [ItineraryStubComponent] },
    });
  });

  it('S9: does not ask for the days nor warn about the duration; the duration decides them', async () => {
    const el = await create({ productId: null, packageDays: 2 });
    const text = el.textContent ?? '';
    expect(text).not.toContain('Duración (días)');
    expect(text).not.toContain('Define la duración del servicio');
    expect(text).not.toContain('Sale de la duración del servicio');
  });

  it('S9: nights only exist for a multi-day package', async () => {
    let el = await create({ productId: null, packageDays: 2 });
    expect(el.textContent).toContain('Noches');
    fixture.destroy();
    el = await create({ productId: null, packageDays: null, hourly: true });
    expect(el.textContent).not.toContain('Noches');
  });

  it('F3: nights cannot exceed the package days', async () => {
    const form = planForm({ plan_duration_nights: 3 });
    await create({ productId: null, packageDays: 2 }, form);
    expect(fixture.componentInstance.nightsError()).toBe('Las noches no pueden superar los días del paquete.');
    form.get('plan_duration_nights')!.setValue(1);
    expect(fixture.componentInstance.nightsError()).toBeNull();
  });

  it('F4: explains every events option in plain words', async () => {
    const el = await create({ productId: null });
    const text = el.textContent ?? '';
    expect(text).toContain('Fechas fijas: el paquete sale en fechas que tú defines, con cupo.');
    expect(text).toContain('Fecha libre: el cliente elige el día.');
    expect(text).toContain('Ambos: fechas fijas y también fecha libre.');
    expect(text).not.toContain('on_demand');
  });

  it('S9: no tiers UI nor tier calls: the price comes from the service price', async () => {
    const el = await create({ productId: 7, basePrice: 850000, packageUnsaved: false }, planForm({ plan_max_pax: 10 }));
    const text = el.textContent ?? '';
    expect(text).not.toContain('tramo');
    expect(text).not.toContain('Precio por tamaño de grupo');
    expect(text).toContain('Vista previa');
    expect(fixture.componentInstance.preview().map((r) => r.pax)).toEqual([1, 2, 4, 10]);
  });

  it('S9: «¿Cómo se cobra el plan?» offers both modes and writes plan_price_mode', async () => {
    const form = planForm({ plan_min_pax: 2, plan_max_pax: 10 });
    const el = await create({ productId: null, basePrice: 850000 }, form);
    expect(el.textContent).toContain('¿Cómo se cobra el plan?');
    const options = fixture.componentInstance.priceModeOptions();
    expect(options.map((o) => o.label)).toEqual([
      'Precio por persona',
      'Precio por paquete completo (mismo valor de 2 a 10 personas)',
    ]);
    expect(options.map((o) => o.value)).toEqual(['per_person', 'per_group']);
    expect(form.get('plan_price_mode')!.value).toBe('per_group');
  });

  it('S9: the live example follows the price mode and the service price', async () => {
    const form = planForm({ plan_min_pax: 2, plan_max_pax: 10, plan_price_mode: 'per_group' });
    const el = await create({ productId: null, basePrice: 850000 }, form);
    expect(el.querySelector('[data-test="price-example"]')?.textContent).toContain('De 2 a 10 personas: $850.000');
    form.get('plan_price_mode')!.setValue('per_person');
    fixture.detectChanges();
    expect(fixture.componentInstance.priceExample()).toBe('4 personas × $850.000 = $3.400.000');
  });

  it('S9: without a service price the example asks for it instead of showing $0', async () => {
    await create({ productId: null, basePrice: null });
    expect(fixture.componentInstance.priceExample()).toContain('Define el precio del servicio');
  });

  it('S9: an hourly package asks the departure time of each fixed date; a multi-day one does not', async () => {
    plans.get.and.returnValue(of({ departures: [], activities: [] } as unknown as ServicePlan));
    let el = await create({ productId: 7, hourly: true, packageDays: null }, planForm({ plan_departure_mode: 'fixed' }));
    expect(el.textContent).toContain('Hora de salida');
    expect(fixture.componentInstance.itineraryDays()).toBe(1);
    el = await create({ productId: 7, hourly: false, packageDays: 2 }, planForm({ plan_departure_mode: 'fixed' }));
    expect(el.textContent).not.toContain('Hora de salida');
    expect(fixture.componentInstance.itineraryDays()).toBe(2);
  });

  it('S9: an hourly departure cannot be added without its time and sends departure_time', async () => {
    plans.get.and.returnValue(of({ departures: [], activities: [] } as unknown as ServicePlan));
    plans.createDeparture.and.returnValue(of({ id: 1, departure_date: '2027-01-10', departure_time: '08:30' } as unknown as PlanDeparture));
    await create({ productId: 7, hourly: true }, planForm({ plan_departure_mode: 'fixed' }));
    const cmp = fixture.componentInstance;
    cmp.newDate.set('2027-01-10');
    cmp.newCapacity.set(5);
    expect(cmp.canAddDeparture()).toBeFalse();
    cmp.newTime.set('08:30');
    expect(cmp.canAddDeparture()).toBeTrue();
    cmp.addDeparture();
    expect(plans.createDeparture).toHaveBeenCalledWith(
      7,
      jasmine.objectContaining({ departure_date: '2027-01-10', capacity: 5, departure_time: '08:30' }),
    );
  });

  it('F6: with the package unsaved it warns, blocks events and never loads the plan', async () => {
    const el = await create({
      productId: 7,
      packageUnsaved: true,
      hasUnsavedChanges: true,
    }, planForm({ plan_departure_mode: 'fixed' }));
    expect(plans.get).not.toHaveBeenCalled();
    const text = el.textContent ?? '';
    expect(text).toContain('Cambios sin guardar');
    expect(text).toContain('Guardar servicio');

    const buttons = Array.from(el.querySelectorAll('button'));
    const addEvent = buttons.find((b) => b.textContent?.includes('Agregar evento'));
    expect(addEvent?.disabled).toBeTrue();

    let requested = false;
    fixture.componentInstance.saveRequested.subscribe(() => (requested = true));
    buttons.find((b) => b.textContent?.includes('Guardar servicio'))?.click();
    expect(requested).toBeTrue();
    expect(plans.createDeparture).not.toHaveBeenCalled();
  });

  it('r2 P2-2: legacy group-size prices show a notice that they are no longer used', async () => {
    plans.get.and.returnValue(
      of({
        departures: [],
        activities: [],
        pax_prices: [{ id: 1, min_pax: 1, max_pax: 4, price: 900000 }, { id: 2, min_pax: 5, max_pax: 8, price: 1500000 }],
      } as unknown as ServicePlan),
    );
    const el = await create({ productId: 7, basePrice: 850000, packageUnsaved: false });
    const notice = el.querySelector('[data-test="legacy-tiers"]');
    expect(notice?.textContent).toContain('Este plan tenía precios por tamaño de grupo (2');
    expect(notice?.textContent).toContain('tramos) que ya no se usan');
  });

  it('r2 P2-2: without legacy prices there is no notice', async () => {
    const el = await create({ productId: 7, basePrice: 850000, packageUnsaved: false });
    expect(el.querySelector('[data-test="legacy-tiers"]')).toBeNull();
  });

  it('F6: a saved package loads its plan normally', async () => {
    await create({ productId: 7, packageUnsaved: false });
    expect(plans.get).toHaveBeenCalledWith(7);
  });
});
