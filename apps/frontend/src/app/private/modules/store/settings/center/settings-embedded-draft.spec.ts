import { CUSTOM_ELEMENTS_SCHEMA, type Type, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, NEVER, Subject, of } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { SubscriptionAccessService } from '../../../../../core/services/subscription-access.service';
import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import { PanelVoiceTestService } from '../../../../../core/services/panel-voice-test.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { EMBEDDED_FRAME } from '../../../../../shared/components/sticky-header/embedded-frame.token';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { AccountMappingsComponent } from '../../accounting/components/account-mappings/account-mappings.component';
import type { AccountMapping } from '../../accounting/interfaces/accounting.interface';
import { saveAccountMappingsSuccess } from '../../accounting/state/actions/accounting.actions';
import { selectAccountMappings } from '../../accounting/state/selectors/accounting.selectors';
import { InventoryService } from '../../inventory/services/inventory.service';
import type { ManufacturingSettings } from '../../manufacturing/interfaces';
import { ManufacturingPlantsService, ManufacturingSettingsService } from '../../manufacturing/services';
import { PlantSettingsPageComponent } from '../../manufacturing/settings/pages/plant-settings-page/plant-settings-page.component';
import { CostCentersCardComponent } from '../../payroll/components/payroll-settings/cost-centers-card/cost-centers-card.component';
import { PayrollSettingsComponent } from '../../payroll/components/payroll-settings/payroll-settings.component';
import { PayrollService } from '../../payroll/services/payroll.service';
import { AgentStatusService } from '../ai-agents/agent-status.service';
import { VexSettingsComponent } from '../ai-agents/vex-settings.component';
import { StoreSettingsService } from '../general/services/store-settings.service';
import { VexiSettingsComponent } from '../vexi/vexi-settings.component';
import { SettingsDraftService } from './settings-draft.service';

/** Module screens inside Configuración: what they save and what stays pending. No templates, except the year of Nómina. */
describe('Pantallas de módulo con la barra de Configuración', () => {
  const toast = () => jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);

  function create<T>(component: Type<T>, providers: unknown[], embedded = true): T {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ToastService, useValue: toast() },
        { provide: EMBEDDED_FRAME, useValue: embedded },
        ...(providers as []),
      ],
    }).overrideComponent(component, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(component);
    fixture.detectChanges();
    return fixture.componentInstance;
  }
  const bar = () => TestBed.inject(SettingsDraftService);

  describe('Manufactura', () => {
    const stored: ManufacturingSettings = {
      default_input_location_id: 1,
      default_output_location_id: 2,
      cost_method: 'fifo',
      lot_required: false,
    } as ManufacturingSettings;

    it('lo que se cambia mientras guarda sigue en pantalla y pendiente', async () => {
      const answer = new Subject<ManufacturingSettings>();
      const page = create(PlantSettingsPageComponent, [
        { provide: ManufacturingSettingsService, useValue: { get: () => of(stored), update: () => answer } },
        { provide: ManufacturingPlantsService, useValue: { list: () => of([]) } },
        { provide: AuthFacade, useValue: { storeIndustries: signal(['manufacturing']) } },
        { provide: InventoryService, useValue: { getLocations: () => of({ data: [] }) } },
        { provide: DialogService, useValue: {} },
      ]);
      expect(bar().dirty()).toBeFalse();
      page.form.patchValue({ cost_method: 'cpp', lot_required: true });
      const saving = bar().save();
      page.form.patchValue({ lot_required: false, default_input_location_id: 9 });
      answer.next({ ...stored, cost_method: 'cpp', lot_required: true });
      answer.complete();

      expect(await saving).toBeFalse();
      expect(page.form.getRawValue()).toEqual({
        default_input_location_id: 9,
        default_output_location_id: 2,
        cost_method: 'cpp',
        lot_required: false,
      });
      expect(bar().dirty()).toBeTrue();
      bar().discard();
      expect(page.form.getRawValue().lot_required).toBeTrue();
    });
  });

  describe('Nómina', () => {
    const setup = (choice: 'confirm' | 'cancel' | 'dismiss' = 'dismiss', embedded = true) => {
      const answer = new Subject<{ data: Record<string, unknown> }>();
      const api = {
        getConfiguredYears: () => of({ data: { years: ['2025', '2026'], default_year: '2026' } }),
        getPayrollRules: jasmine
          .createSpy('getPayrollRules')
          .and.callFake((year: number) => of({ data: { minimum_wage: year, transport_subsidy: 100 } })),
        getAvailableUpdates: () => of({ data: [] }),
        updatePayrollRules: jasmine.createSpy('updatePayrollRules').and.returnValue(answer),
      };
      const dialog = { confirmChoice: jasmine.createSpy('confirmChoice').and.resolveTo(choice) };
      const page = create(
        PayrollSettingsComponent,
        [
          { provide: PayrollService, useValue: api },
          { provide: DialogService, useValue: dialog },
          { provide: CurrencyFormatService, useValue: {} },
        ],
        embedded,
      );
      return { page, api, dialog, answer };
    };
    const settled = () => new Promise((resolve) => setTimeout(resolve));

    it('lo que se cambia mientras guarda sigue en pantalla y pendiente', async () => {
      const { page, answer } = setup();
      page.form.patchValue({ minimum_wage: 3000 });
      const saving = bar().save();
      page.form.patchValue({ minimum_wage: 2026, transport_subsidy: 200 });
      answer.next({ data: { minimum_wage: 3000, transport_subsidy: 100 } });
      answer.complete();
      expect(await saving).toBeFalse();
      expect(page.form.value.minimum_wage).toBe(2026);
      expect([...page.modifiedKeys()].sort()).toEqual(['minimum_wage', 'transport_subsidy']);
    });

    it('cambiar de año con cambios pregunta; cerrar la pregunta deja todo igual', async () => {
      const { page, api, dialog } = setup('dismiss');
      page.form.patchValue({ minimum_wage: 3000 });
      page.yearControl.setValue('2025');
      await settled();
      expect(dialog.confirmChoice).toHaveBeenCalledTimes(1);
      expect(page.yearControl.value).toBe('2026');
      expect(page.selectedYear()).toBe('2026');
      expect(page.form.value.minimum_wage).toBe(3000);
      expect(api.getPayrollRules).toHaveBeenCalledTimes(1);
    });

    it('«Cambiar sin guardar» abre el otro año', async () => {
      const { page, api } = setup('cancel');
      page.form.patchValue({ minimum_wage: 3000 });
      page.yearControl.setValue('2025');
      await settled();
      expect(page.yearControl.value).toBe('2025');
      expect(page.form.value.minimum_wage).toBe(2025);
      expect(api.updatePayrollRules).not.toHaveBeenCalled();
    });

    it('«Guardar» guarda en el año que estaba abierto y luego abre el otro', async () => {
      const { page, api, answer } = setup('confirm');
      page.form.patchValue({ minimum_wage: 3000 });
      page.yearControl.setValue('2025');
      await settled();
      expect(api.updatePayrollRules).toHaveBeenCalledOnceWith(2026, { minimum_wage: 3000 });
      answer.next({ data: { minimum_wage: 3000, transport_subsidy: 100 } });
      answer.complete();
      await settled();
      expect(page.selectedYear()).toBe('2025');
      expect(page.form.value.minimum_wage).toBe(2025);
    });

    describe('con su plantilla: el selector dice el año que se edita', () => {
      const currency = {
        currencySymbol: signal('$'),
        currencyFormatStyle: signal('comma_dot'),
        currencyDecimals: signal(0),
        loadCurrency: () => Promise.resolve(),
        format: String,
      };
      const open = async (choice: 'confirm' | 'cancel' | 'dismiss') => {
        const answer = new Subject<{ data: Record<string, unknown> }>();
        const updatePayrollRules = jasmine.createSpy('updatePayrollRules').and.returnValue(answer);
        let decide: () => void = () => undefined;
        TestBed.configureTestingModule({
          providers: [
            provideZonelessChangeDetection(),
            { provide: ToastService, useValue: toast() },
            { provide: EMBEDDED_FRAME, useValue: true },
            { provide: CurrencyFormatService, useValue: currency },
            {
              provide: DialogService,
              useValue: { confirmChoice: () => new Promise((resolve) => (decide = () => resolve(choice))) },
            },
            {
              provide: PayrollService,
              useValue: {
                getConfiguredYears: () => of({ data: { years: ['2025', '2026'], default_year: '2026' } }),
                getPayrollRules: (year: number) => of({ data: { minimum_wage: year, transport_subsidy: 100 } }),
                getAvailableUpdates: () => of({ data: [] }),
                updatePayrollRules,
              },
            },
          ],
        }).overrideComponent(PayrollSettingsComponent, {
          remove: { imports: [CostCentersCardComponent] },
          add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
        });
        const fixture = TestBed.createComponent(PayrollSettingsComponent);
        const rest = async () => {
          await settled();
          await fixture.whenStable();
        };
        await rest();
        const select = (fixture.nativeElement as HTMLElement).querySelector('select')!;
        const shown = () => select.selectedOptions[0]?.textContent?.trim();
        expect(shown()).toBe('2026');
        const pick = async (year: string) => {
          select.value = Array.from(select.options).find((option) => option.textContent?.trim() === year)!.value;
          select.dispatchEvent(new Event('change'));
          await rest();
        };
        const page = fixture.componentInstance;
        page.form.patchValue({ minimum_wage: 3000 });
        return {
          page,
          answer,
          updatePayrollRules,
          shown,
          pick,
          rest,
          decide: async () => {
            decide();
            await rest();
          },
        };
      };

      it('al preguntar y al cerrar la pregunta, también la segunda vez', async () => {
        const { page, shown, pick, decide } = await open('dismiss');
        for (let attempt = 0; attempt < 2; attempt++) {
          await pick('2025');
          expect(shown()).toBe('2026');
          await decide();
          expect(shown()).toBe('2026');
          expect(page.selectedYear()).toBe('2026');
          expect(page.form.value.minimum_wage).toBe(3000);
        }
      });

      it('si «Guardar» falla', async () => {
        const { page, answer, updatePayrollRules, shown, pick, decide, rest } = await open('confirm');
        await pick('2025');
        await decide();
        expect(updatePayrollRules).toHaveBeenCalledOnceWith(2026, { minimum_wage: 3000 });
        answer.error(new Error('sin red'));
        await rest();
        expect(shown()).toBe('2026');
        expect(page.selectedYear()).toBe('2026');
      });

      it('si hay un campo inválido', async () => {
        const { page, updatePayrollRules, shown, pick, decide } = await open('confirm');
        page.form.patchValue({ minimum_wage: -1 });
        await pick('2025');
        await decide();
        expect(updatePayrollRules).not.toHaveBeenCalled();
        expect(shown()).toBe('2026');
        expect(page.selectedYear()).toBe('2026');
      });

      it('si se cambia mientras guarda', async () => {
        const { page, shown, pick } = await open('dismiss');
        void bar().save();
        await pick('2025');
        expect(shown()).toBe('2026');
        expect(page.selectedYear()).toBe('2026');
      });

      it('«Cambiar sin guardar» muestra y abre el otro', async () => {
        const { page, shown, pick, decide } = await open('cancel');
        await pick('2025');
        await decide();
        expect(shown()).toBe('2025');
        expect(page.selectedYear()).toBe('2025');
        expect(page.form.value.minimum_wage).toBe(2025);
      });
    });

    it('sin cambios, o en su módulo, no pregunta', async () => {
      const inCenter = setup();
      inCenter.page.yearControl.setValue('2025');
      expect(inCenter.page.selectedYear()).toBe('2025');
      expect(inCenter.dialog.confirmChoice).not.toHaveBeenCalled();
      TestBed.resetTestingModule();

      const inModule = setup('dismiss', false);
      inModule.page.form.patchValue({ minimum_wage: 3000 });
      inModule.page.yearControl.setValue('2025');
      expect(inModule.page.selectedYear()).toBe('2025');
      expect(inModule.dialog.confirmChoice).not.toHaveBeenCalled();
    });
  });

  it('Asientos automáticos: la cuenta elegida mientras guarda sigue pendiente al recargar la lista', async () => {
    const row = (mapping_key: string, account_id: number) =>
      ({ mapping_key, account_id, account_code: '1', description: '', source: 'store' }) as AccountMapping;
    const list = new BehaviorSubject([row('a', 1), row('b', 2)]);
    const actions = new Subject<unknown>();
    const page = create(AccountMappingsComponent, [
      {
        provide: Store,
        useValue: {
          select: (selector: unknown) => (selector === selectAccountMappings ? list : of(false)),
          dispatch: jasmine.createSpy('dispatch'),
        },
      },
      { provide: Actions, useValue: actions },
      { provide: HttpClient, useValue: { get: () => of({ data: [] }) } },
      { provide: TenantFacade, useValue: { currentEnvironment: signal(null) } },
      { provide: PlanPaywallService, useValue: {} },
      { provide: DialogService, useValue: {} },
      { provide: AuthFacade, useValue: { fiscalScope: signal('STORE') } },
    ]);
    page.onAccountSelected('a', 10);
    page.onAccountSelected('b', 20);
    const saving = bar().save();
    page.onAccountSelected('b', 2);
    actions.next(saveAccountMappingsSuccess());
    expect(await saving).toBeFalse();
    list.next([row('a', 10), row('b', 20)]);
    expect([...page.changed_mappings()]).toEqual([['b', 2]]);
    expect(bar().dirty()).toBeTrue();
  });

  describe('Agentes IA', () => {
    const setup = <T>(component: Type<T>, embedded = true) => {
      const settings = signal<Record<string, unknown>>({ vex: { enabled: true, floating_avatar: false } });
      const saveSettingsNow = jasmine.createSpy('saveSettingsNow').and.returnValue(of({}));
      const page = create(
        component,
        [
          { provide: StoreSettingsService, useValue: { saveSettingsNow } },
          {
            provide: StoreSettingsFacade,
            useValue: { settings, vexEnabled: signal(true), vexiPublicEnabled: signal(false) },
          },
          {
            provide: SubscriptionAccessService,
            useValue: { canUseAI: () => signal(true), aiBlockReason: () => signal(null) },
          },
          { provide: AgentStatusService, useValue: { loadFor: () => Promise.resolve(null) } },
          { provide: PanelVoicePreferencesService, useValue: {} },
          { provide: PanelVoiceTestService, useValue: {} },
        ],
        embedded,
      );
      return { page, saveSettingsNow };
    };

    it('Vex espera a «Guardar cambios» y envía solo lo que se movió', async () => {
      const { page, saveSettingsNow } = setup(VexSettingsComponent);
      await page.onToggle('floating_avatar', true);
      expect(saveSettingsNow).not.toHaveBeenCalled();
      expect(bar().dirty()).toBeTrue();
      await page.onToggle('floating_avatar', false);
      expect(bar().dirty()).toBeFalse();

      await page.onToggle('floating_avatar', true);
      expect(await bar().save()).toBeTrue();
      expect(saveSettingsNow).toHaveBeenCalledOnceWith({ vex: { floating_avatar: true } });
      expect(bar().dirty()).toBeFalse();
    });

    it('apagar Vex se lleva el avatar encendido sin guardar', async () => {
      const { page } = setup(VexSettingsComponent);
      await page.onToggle('floating_avatar', true);
      await page.onToggle('enabled', false);
      expect(page.floatingAvatar()).toBeFalse();
      await page.onToggle('enabled', true);
      expect(bar().dirty()).toBeFalse();
    });

    it('Vexi espera a «Guardar cambios»; «Descartar» lo devuelve', async () => {
      const { page, saveSettingsNow } = setup(VexiSettingsComponent);
      await page.onPublicToggle(true);
      expect(page.publicEnabled()).toBeTrue();
      bar().discard();
      expect(page.publicEnabled()).toBeFalse();
      expect(saveSettingsNow).not.toHaveBeenCalled();

      await page.onPublicToggle(true);
      expect(await bar().save()).toBeTrue();
      expect(saveSettingsNow).toHaveBeenCalledOnceWith({ vexi_public: { enabled: true } });
    });

    it('mientras guarda no se puede mover ni guardar otra vez', async () => {
      const { page, saveSettingsNow } = setup(VexiSettingsComponent);
      saveSettingsNow.and.returnValue(NEVER);
      await page.onPublicToggle(true);
      void bar().save();
      await page.onPublicToggle(false);
      expect(page.publicEnabled()).toBeTrue();
      expect(bar().canSave()).toBeFalse();
    });

    it('en su módulo guarda al instante, como siempre', async () => {
      const { page, saveSettingsNow } = setup(VexiSettingsComponent, false);
      await page.onPublicToggle(true);
      expect(saveSettingsNow).toHaveBeenCalledTimes(1);
      expect(bar().dirty()).toBeFalse();
    });
  });
});
