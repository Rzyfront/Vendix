import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Component, input, model, provideZonelessChangeDetection, signal } from '@angular/core';
import { FormControl, FormGroup } from '@angular/forms';
import { of } from 'rxjs';
import { ServicePlanSectionComponent } from './service-plan-section.component';
import { ServicePlanItineraryComponent } from './service-plan-itinerary.component';
import { ServicePlan, ServicePlansService } from '../../services/service-plans.service';
import { ToastService } from '../../../../../../shared/components';

@Component({ selector: 'app-service-plan-itinerary', standalone: true, template: '' })
class ItineraryStubComponent {
  readonly productId = input<number>();
  readonly durationDays = input<number | null>(null);
  readonly activities = model<unknown[]>([]);
}

function planForm(values: Record<string, unknown> = {}): FormGroup {
  return new FormGroup({
    plan_duration_days: new FormControl(values['plan_duration_days'] ?? null),
    plan_duration_nights: new FormControl(values['plan_duration_nights'] ?? null),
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
      'replacePaxPrices',
      'createDeparture',
      'updateDeparture',
    ]);
    plans.get.and.returnValue(
      of({
        pax_prices: [{ min_pax: 1, max_pax: 2, price: 400000 }],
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
            format: (v: number) => String(v),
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

  it('F3: shows the package days locked to the service duration, without asking them again', async () => {
    const el = await create({ productId: null, derivedDays: 2 });
    expect(el.textContent).toContain('Sale de la duración del servicio');
    const daysInput = el.querySelector<HTMLInputElement>('input[type="number"]');
    expect(daysInput?.disabled).toBeTrue();
    expect(fixture.componentInstance.effectiveDays()).toBe(2);
  });

  it('F3: without service duration the days stay editable with a warning', async () => {
    const el = await create({ productId: null, derivedDays: null });
    expect(el.textContent).toContain('Define la duración del servicio');
    expect(el.textContent).not.toContain('Sale de la duración del servicio');
  });

  it('F3: nights cannot exceed the package days', async () => {
    const form = planForm({ plan_duration_nights: 3 });
    await create({ productId: null, derivedDays: 2 }, form);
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

  it('F5: shows price per person, the base-price rule and the totals preview', async () => {
    const el = await create({ productId: 7, basePrice: 100000, packageUnsaved: false }, planForm({ plan_max_pax: 4 }));
    const text = el.textContent ?? '';
    expect(text).toContain('Si no hay tramos, se cobra el precio base del servicio');
    expect(text).toContain('por persona');
    expect(fixture.componentInstance.preview().map((r) => r.pax)).toEqual([1, 2, 4]);
    expect(text).toContain('Vista previa');
  });

  it('F6: with the package unsaved it warns, blocks events and tiers and never loads the plan', async () => {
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

  it('F6: a saved package loads its plan normally', async () => {
    await create({ productId: 7, packageUnsaved: false });
    expect(plans.get).toHaveBeenCalledWith(7);
  });
});
