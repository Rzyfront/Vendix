import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { FiscalValidationStepComponent } from './fiscal-validation-step.component';
import { FiscalActivationWizardService } from '../../../../core/services/fiscal-activation-wizard.service';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import type { PendingItem } from '../../../../core/models/fiscal-pending.model';
import type { FiscalArea } from '../../../../core/models/fiscal-status.model';

/** F5-R13: Validación lista los pendientes por área y deja terminar siempre. */
describe('FiscalValidationStepComponent (F5 Validación sin candado)', () => {
  const items = signal<PendingItem[]>([]);
  const selectedAreas = signal<FiscalArea[]>(['invoicing']);
  let finalize: jasmine.Spy;
  let navigateByUrl: jasmine.Spy;

  const item = (over: Partial<PendingItem>): PendingItem => ({
    key: 'dian.certificate',
    label: 'Certificado digital',
    family: 'invoicing',
    blocks_emission: true,
    action_route: '/admin/invoicing/activation',
    ...over,
  });

  function render() {
    finalize = jasmine.createSpy('finalize').and.resolveTo({});
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: { navigateByUrl } },
        {
          provide: FiscalActivationWizardService,
          useValue: {
            selectedAreas,
            prefill: signal(null),
            completedSteps: signal([]),
            finalizeMissingSteps: signal({}),
            stepRefs: signal({}),
            effectiveSatisfiedSteps: signal([]),
            userScope: signal('store'),
            storeContext: () => ({}),
            loadPrefill: jasmine.createSpy('loadPrefill').and.resolveTo(null),
            goToStep: jasmine.createSpy('goToStep'),
            finalize,
          },
        },
        {
          provide: FiscalPendingService,
          useValue: {
            items,
            itemsFor: (families: readonly string[]) =>
              items().filter((i) => families.includes(i.family)),
            refresh: jasmine.createSpy('refresh').and.resolveTo(),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(FiscalValidationStepComponent);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    items.set([]);
    selectedAreas.set(['invoicing']);
  });

  it('lista los pendientes agrupados por área y «Ir a resolverlo» navega a action_route', async () => {
    items.set([
      item({}),
      item({ key: 'payroll.dian_config', label: 'Nómina electrónica', family: 'payroll', action_route: '/admin/payroll/settings' }),
    ]);
    selectedAreas.set(['invoicing', 'payroll']);
    const fixture = render();
    await fixture.whenStable();
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const titles = Array.from(host.querySelectorAll('h3')).map((h) => h.textContent?.trim());
    expect(titles).toEqual(['Facturación', 'Nómina']);
    const links = host.querySelectorAll<HTMLButtonElement>('[data-testid="fiscal-pending-resolve"] button');
    expect(links.length).toBe(2);
    links[1].click();
    expect(navigateByUrl).toHaveBeenCalledWith('/admin/payroll/settings');
  });

  // Fix P3-2: solo los pendientes de las áreas elegidas en este asistente.
  it('no muestra pendientes de áreas no elegidas', async () => {
    items.set([
      item({}),
      item({ key: 'payroll.dian_config', label: 'Nómina electrónica', family: 'payroll', action_route: '/admin/payroll/settings' }),
    ]);
    selectedAreas.set(['invoicing']);
    const fixture = render();
    await fixture.whenStable();
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Certificado digital');
    expect(text).not.toContain('Nómina electrónica');
  });

  // Fix P3-1: el encabezado alarmante solo cuando algo bloquea la emisión.
  it('encabezado: «Así no va a funcionar la emisión» solo con pendientes que bloquean', async () => {
    items.set([item({ key: 'legal_data.withholding_role', label: 'Agente de retención', blocks_emission: false })]);
    const fixture = render();
    await fixture.whenStable();
    fixture.detectChanges();
    const title = (fixture.nativeElement as HTMLElement).querySelector('.pending-block__title');
    expect(title?.textContent?.trim()).toBe('Te falta completar la configuración fiscal');

    items.set([item({})]);
    fixture.detectChanges();
    expect(title?.textContent?.trim()).toBe('Así no va a funcionar la emisión');
  });

  it('muestra el texto exacto «Puedes terminar ahora…» cuando queda algo pendiente', async () => {
    items.set([item({})]);
    const fixture = render();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(
      'Puedes terminar ahora. La emisión electrónica empieza a funcionar cuando completes lo pendiente.',
    );
  });

  it('el nombre de la tienda sale en el ítem, nunca su id', async () => {
    items.set([item({ store_id: 7, store_name: 'Tienda Norte' })]);
    const fixture = render();
    await fixture.whenStable();
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Tienda Norte');
    expect(text).not.toContain('7');
  });

  it('«Terminar» siempre habilitado: valid es true con pendientes y finaliza sin pre-chequeos', async () => {
    items.set([item({})]);
    const fixture = render();
    await fixture.whenStable();
    const cmp = fixture.componentInstance;
    expect(cmp.valid()).toBeTrue();
    const result = await cmp.submit();
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(result).not.toBeNull();
  });

  it('A1: sin áreas no llama a finalizar y avisa', async () => {
    selectedAreas.set([]);
    const fixture = render();
    const cmp = fixture.componentInstance;
    expect(await cmp.submit()).toBeNull();
    expect(finalize).not.toHaveBeenCalled();
    expect(cmp.localError()).toBe('Elige al menos un área para terminar el asistente.');
  });

  it('un bloqueo del backend (A1) se muestra con su mensaje y no termina', async () => {
    const fixture = render();
    finalize.and.rejectWith({
      error: {
        error_code: 'FISCAL_NIT_DUPLICATE',
        message: 'El NIT 900123456 ya está configurado en Tienda Norte.',
      },
    });
    const cmp = fixture.componentInstance;
    expect(await cmp.submit()).toBeNull();
    expect(cmp.localError()).toContain('Tienda Norte');
  });
});
