import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type Type, provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { type Observable, Subject, of, throwError } from 'rxjs';

import { PRINT_FORMAT_LABELS, type StoreSettings } from '../../../../../core/models/store-settings.interface';
import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { EnvironmentContextService } from '../../../../../core/services/environment-context.service';
import { EnvironmentSwitchService } from '../../../../../core/services/environment-switch.service';
import { GlobalFacade } from '../../../../../core/store/global.facade';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CurrencyService } from '../../../../../services/currency.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { PanelUiModulesEditorComponent } from '../../../../../shared/components/panel-ui-modules-editor/panel-ui-modules-editor.component';
import { RECOMMENDED_PANEL_ORDER } from '../../../../../shared/constants/panel-order';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { WeeklyHoursEditorComponent } from '../../../../../shared/components/weekly-hours-editor/weekly-hours-editor.component';
import { PosCashRegisterService } from '../../pos/services/pos-cash-register.service';
import { PosTicketService } from '../../pos/services/pos-ticket.service';
import { InvoicingService } from '../../invoicing/services/invoicing.service';
import { FiscalOperationsService } from '../../../fiscal-operations/services/fiscal-operations.service';
import { StoreSettingsService } from '../general/services/store-settings.service';
import { SettingFieldComponent, parseSettingNumber } from './components/setting-field.component';
import { BrandEditor } from './editors/brand.editor';
import { NoticeRecipientsService } from '../general/services/notice-recipients.service';
import type { NotificationFlow, NotificationFlowsView } from '../general/components/notification-flows/notification-flows.interface';
import { NotificationFlowsService } from '../general/services/notification-flows.service';
import { CashRulesEditor } from './editors/cash-rules.editor';
import { FieldsEditor } from './editors/fields.editor';
import { HoursEditor } from './editors/hours.editor';
import { ModulesEditor } from './editors/modules.editor';
import { ReceiptsEditor } from './editors/receipts.editor';
import { StoreDataEditor } from './editors/store-data.editor';
import { SETTINGS_SECTIONS, type SettingsSectionDef } from './settings-catalog';
import { SettingsCenterService } from './settings-center.service';
import { SettingsDraftService } from './settings-draft.service';
import { SettingsEditorStore, writePath } from './settings-editor.store';
import { SETTINGS_FIELDS, type SettingsFieldsGroup } from './settings-fields';

const RECOMMENDED_KEYS = RECOMMENDED_PANEL_ORDER.map((node) => node.key);

/** QUI-1228 (T5) · Editing here saves what the person changed and nothing else. */
describe('Configuración · editores de General', () => {
  const userContext = signal<{ organization: { account_type: string } } | null>(null);
  const sections = signal<readonly SettingsSectionDef[]>([]);
  const upgradeAccountType = jasmine.createSpy('upgradeAccountType');
  const performEnvironmentSwitch = jasmine.createSpy('performEnvironmentSwitch');
  let server: Record<string, unknown>;
  let sent: Record<string, unknown>[];
  let api: jasmine.SpyObj<StoreSettingsService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let openSessions: () => Observable<{ data: { register: { name: string } }[]; meta: unknown }>;
  let fields: SettingsFieldsGroup;
  let invoices: boolean;
  let flows: jasmine.SpyObj<NotificationFlowsService>;
  let recipients: jasmine.SpyObj<NoticeRecipientsService>;

  const drafts = (): SettingsDraftService => TestBed.inject(SettingsDraftService);

  beforeEach(() => {
    fields = 'propinas';
    invoices = false;
    sent = [];
    openSessions = () => of({ data: [], meta: {} });
    server = {
      store_slug: 'tienda-central',
      general: { name: 'Tienda Central', logo_url: 'https://cdn/panel.png', timezone: 'America/Lima', currency: 'USD' },
      // As in the server: the name of the brand can be older than the one of the store.
      app: { name: 'Vendix', primary_color: '#112233', logo_url: 'https://cdn/panel.png', favicon_url: null },
      ecommerce: { branding: { logo_url: 'https://cdn/linea.png' } },
      invoicing: { pos: { auto_emit: true, on_failure: 'queue' }, resolution: 'secreta' },
      pos: {
        allow_anonymous_sales: false,
        tips: { enabled: true, suggested_enabled: true, suggested_type: 'percentage', suggested_value: 12 },
        cash_register: { enabled: true, blind_close: true },
        business_hours: { monday: { open: '08:00', close: '18:00' } },
        schedule_mode: 'continuous',
      },
    };
    api = jasmine.createSpyObj<StoreSettingsService>('StoreSettingsService', [
      'getSettings', 'saveSettingsNow', 'uploadStoreLogo', 'uploadStoreFavicon', 'checkSlugAvailability',
    ]);
    const response = () =>
      of({ success: true, data: structuredClone(server) as unknown as StoreSettings, message: '' });
    api.getSettings.and.callFake(() => response() as ReturnType<StoreSettingsService['getSettings']>);
    api.saveSettingsNow.and.callFake((payload) => {
      sent.push(structuredClone(payload) as Record<string, unknown>);
      server = { ...server, ...(structuredClone(payload) as Record<string, unknown>) };
      return response() as ReturnType<StoreSettingsService['saveSettingsNow']>;
    });
    api.uploadStoreLogo.and.returnValue(of({ key: 'stores/1/logo.jpg', url: 'https://cdn/nuevo.png' }));
    api.uploadStoreFavicon.and.returnValue(of({ key: 'stores/1/icono.jpg', url: 'https://cdn/icono.png' }));
    api.checkSlugAvailability.and.returnValue(of({ available: true }));
    flows = jasmine.createSpyObj<NotificationFlowsService>('NotificationFlowsService', ['list', 'update']);
    flows.list.and.returnValue(
      of({ flows: [{ key: 'cash_close_report', enabled: false }] } as unknown as NotificationFlowsView),
    );
    flows.update.and.callFake((key, patch) => of({ key, ...patch } as unknown as NotificationFlow));
    recipients = jasmine.createSpyObj<NoticeRecipientsService>('NoticeRecipientsService', ['list']);
    recipients.list.and.returnValue(
      of({
        flow_key: 'cash_close_report', recipients: [], max_recipients: 20, filter_options: {},
        whatsapp: { state: 'not_connected', templates: [] },
      }),
    );
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    userContext.set(null);
    sections.set([]);
    upgradeAccountType.calls.reset();
    performEnvironmentSwitch.calls.reset();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ActivatedRoute, useFactory: () => ({ snapshot: { data: { fields } }, queryParamMap: of(new Map()) }) },
        { provide: StoreSettingsService, useValue: api },
        { provide: SettingsCenterService, useValue: { sections } },
        {
          provide: FiscalOperationsService,
          useValue: { getStoreRnt: () => of({ success: true, data: { rnt_number: '12345', is_tourism: false } }) },
        },
        { provide: DialogService, useValue: dialog },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, currencyFormatStyle: signal('dot_comma'), currencyDecimals: signal(0), currencySymbol: signal('$') },
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: CurrencyService, useValue: { getActiveCurrencies: () => Promise.resolve([]) } },
        { provide: InvoicingService, useValue: { getDianEmissionStatus: () => of({ data: { is_live: invoices } }) } },
        { provide: PosTicketService, useValue: { buildSampleTicketHTML: () => Promise.resolve('<p>Muestra</p>') } },
        { provide: PosCashRegisterService, useValue: { getSessionHistory: () => openSessions() } },
        { provide: NotificationFlowsService, useValue: flows },
        { provide: GlobalFacade, useValue: { userContext } },
        { provide: EnvironmentContextService, useValue: { upgradeAccountType } },
        { provide: EnvironmentSwitchService, useValue: { performEnvironmentSwitch } },
        { provide: NoticeRecipientsService, useValue: recipients },
        {
          provide: AuthFacade,
          useValue: {
            isRestaurant: signal(false), isOwner: signal(true), userStoreType: signal(null), isAdmin: signal(false), hasAnyRole: () => false, hasAnyPermission: () => false,
            updateStoreLogo: () => undefined, updateStoreSlug: () => undefined,
            storeSettings: signal({}), updateStoreSettings: () => undefined,
          },
        },
      ],
    });
  });

  it('solo el dueño de una cuenta de una tienda puede convertirla en organización', async () => {
    const none = await open(StoreDataEditor);
    expect(none.el.textContent).not.toContain('Convertir en organización');
    none.fixture.destroy();

    userContext.set({ organization: { account_type: 'SINGLE_STORE' } });
    upgradeAccountType.and.returnValue(of({}));
    performEnvironmentSwitch.and.resolveTo(true);
    dialog.confirm.and.resolveTo(false);
    const { fixture, el } = await open(StoreDataEditor);
    const button = () => row(el, 'Más tiendas').querySelector('button')!;
    button().click();
    await settle(fixture);
    expect(upgradeAccountType).not.toHaveBeenCalled();

    dialog.confirm.and.resolveTo(true);
    button().click();
    await settle(fixture);
    expect(upgradeAccountType).toHaveBeenCalledTimes(1);
    expect(performEnvironmentSwitch).toHaveBeenCalledOnceWith('ORG_ADMIN');
  });

  async function open<T>(type: Type<T>): Promise<{ fixture: ComponentFixture<T>; store: SettingsEditorStore; el: HTMLElement }> {
    const fixture = TestBed.createComponent(type);
    await settle(fixture);
    return { fixture, store: fixture.debugElement.injector.get(SettingsEditorStore), el: fixture.nativeElement };
  }

  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    for (let turn = 0; turn < 3; turn++) {
      await fixture.whenStable();
      await Promise.resolve();
      fixture.detectChanges();
    }
  }

  const row = (el: HTMLElement, name: string): HTMLElement =>
    Array.from(el.querySelectorAll<HTMLElement>('app-setting-row')).find((item) => item.textContent?.includes(name))!;

  it('abrir cualquier pestaña no deja cambios ni guarda nada', async () => {
    for (const group of Object.keys(SETTINGS_FIELDS) as SettingsFieldsGroup[]) {
      fields = group;
      TestBed.inject(ActivatedRoute).snapshot.data = { fields: group };
      const { fixture } = await open(FieldsEditor);
      expect(drafts().dirty()).withContext(group).toBeFalse();
      fixture.destroy();
    }
    for (const editor of [StoreDataEditor, HoursEditor, BrandEditor, ModulesEditor, CashRulesEditor] as Type<unknown>[]) {
      const { fixture } = await open(editor);
      expect(drafts().dirty()).withContext(editor.name).toBeFalse();
      fixture.destroy();
    }
    expect(sent).toEqual([]);
  });

  it('guarda el valor cambiado y conserva el resto, también lo que otra pantalla guardó entretanto', async () => {
    const { store, el, fixture } = await open(FieldsEditor);
    row(el, 'Registrar propinas').querySelector('button')!.click();
    await settle(fixture);
    expect(drafts().dirty()).toBeTrue();
    server = writePath(server, 'pos.allow_alias_sales', true) as Record<string, unknown>;

    expect(await drafts().save()).toBeTrue();
    expect(sent).toEqual([
      {
        pos: {
          allow_anonymous_sales: false,
          allow_alias_sales: true,
          tips: { enabled: false, suggested_enabled: true, suggested_type: 'percentage', suggested_value: 12 },
          cash_register: { enabled: true, blind_close: true },
          business_hours: { monday: { open: '08:00', close: '18:00' } },
          schedule_mode: 'continuous',
        },
      },
    ]);
    expect(store.dirty()).toBeFalse();
  });

  it('si el guardado falla, el cambio sigue ahí; Descartar vuelve a lo guardado', async () => {
    const { store } = await open(FieldsEditor);
    store.set('pos.tips.enabled', false);
    api.saveSettingsNow.and.returnValue(throwError(() => new Error('sin conexión')));
    expect(await store.save()).toBeFalse();
    expect(store.value<boolean>('pos.tips.enabled')).toBeFalse();
    store.discard();
    expect(store.value<boolean>('pos.tips.enabled')).toBeTrue();
    expect(store.dirty()).toBeFalse();
  });

  it('de Facturación envía solo lo cambiado', async () => {
    const { store } = await open(FieldsEditor);
    store.set('invoicing.pos.on_failure', 'ignore');
    await store.save();
    expect(sent).toEqual([{ invoicing: { pos: { on_failure: 'ignore' } } }]);
  });

  it('QUI-1511 · Documentos soporte viene apagado, respeta lo guardado y envía solo su valor', async () => {
    fields = 'emision';
    TestBed.inject(ActivatedRoute).snapshot.data = { fields };
    const toggle = (el: HTMLElement) =>
      row(el, 'Documentos soporte').querySelector<HTMLButtonElement>('app-toggle button')!;

    const { fixture, el, store } = await open(FieldsEditor);
    expect(toggle(el).getAttribute('aria-pressed')).toBe('false');
    toggle(el).click();
    await settle(fixture);
    await store.save();
    expect(sent).toEqual([{ invoicing: { support_document: { auto_emit: true } } }]);
    fixture.destroy();

    const again = await open(FieldsEditor);
    expect(toggle(again.el).getAttribute('aria-pressed')).toBe('true');
    expect(drafts().dirty()).toBeFalse();
  });

  it('un número fuera de límites se queda escrito, avisa y no se guarda', async () => {
    const { store, el, fixture } = await open(FieldsEditor);
    const input = row(el, 'Porcentaje sugerido').querySelector('input')!;
    input.value = '140';
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
    expect(row(el, 'Porcentaje sugerido').textContent).toContain('Entre 0 y 100');
    expect(drafts().canSave()).toBeFalse();
    store.discard();
    await settle(fixture);
    expect(row(el, 'Porcentaje sugerido').querySelector('input')!.value).toBe('12');
    expect(drafts().dirty()).toBeFalse();
  });

  it('acepta coma y punto, y rechaza lo que no es un número', () => {
    const field = { kind: 'number', setting: 'x', path: 'x', min: 0, max: 100, step: 0.5 } as const;
    expect(parseSettingNumber('12,5', field).value).toBe(12.5);
    expect(parseSettingNumber(' 12.5 ', field).value).toBe(12.5);
    for (const bad of ['', 'diez', '-1', '1.2.3', '101', '1,234']) {
      expect(parseSettingNumber(bad, field).value).withContext(bad).toBeNull();
    }
    expect(parseSettingNumber('1,5', { ...field, step: undefined }).error).toBe('Sin decimales');
  });

  it('cada campo pertenece a un ajuste del buscador de su pestaña', () => {
    const groups = new Map(SETTINGS_SECTIONS.flatMap((section) => section.groups).map((group) => [group.id, group]));
    for (const [id, list] of Object.entries(SETTINGS_FIELDS)) {
      // The formats of «Recibos» and «Enviar cada cierre» are rows of their editor, not fields.
      const settings = (groups.get(id)?.settings ?? [])
        .map(({ id: setting }) => setting)
        .filter((setting) => !['formato-recibo', 'enviar-cierre'].includes(setting));
      expect([...new Set<string>(list.map((field) => field.setting))].sort()).withContext(id).toEqual([...settings].sort());
    }
  });

  it('cambiar el logo del negocio no toca el de la tienda en línea (P4)', async () => {
    const { store } = await open(BrandEditor);
    store.setImage('logo', { file: new File(['x'], 'logo.jpg'), preview: 'data:image/png;base64,eA==' });
    expect(await store.save()).toBeTrue();
    expect(sent.length).toBe(1);
    expect(Object.keys(sent[0]).sort()).toEqual(['app', 'general']);
    expect(sent[0]['app']).toEqual({ logo_url: 'stores/1/logo.jpg' });
    expect(sent[0]['general']).toEqual(jasmine.objectContaining({ name: 'Tienda Central', logo_url: 'stores/1/logo.jpg' }));
  });

  it('cambiar un color o el ícono no toca el nombre de la tienda ni los logos', async () => {
    const { store } = await open(BrandEditor);
    store.set('app.primary_color', '#445566');
    await store.save();
    store.setImage('favicon', { file: new File(['x'], 'icono.jpg'), preview: 'data:image/png;base64,eA==' });
    await store.save();
    expect(sent).toEqual([
      { app: { primary_color: '#445566' } },
      { app: { favicon_url: 'stores/1/icono.jpg' } },
    ]);
  });

  it('la moneda y la zona horaria guardadas se ven aunque no estén en la lista, y no cambian', async () => {
    server = writePath(server, 'general.timezone', 'Asia/Tokyo') as Record<string, unknown>;
    const { store, el } = await open(StoreDataEditor);
    expect(row(el, 'Zona horaria').textContent).toContain('Asia/Tokyo');
    store.set('general.name', 'Otra');
    await store.save();
    expect(sent[0]['general']).toEqual(jasmine.objectContaining({ name: 'Otra', timezone: 'Asia/Tokyo', currency: 'USD' }));
  });

  it('QUI-1441 · Datos de la tienda muestra el RNT solo a quien puede verlo', async () => {
    const closed = await open(StoreDataEditor);
    expect(closed.el.querySelector('app-store-rnt-card')).toBeNull();
    closed.fixture.destroy();

    sections.set(SETTINGS_SECTIONS);
    const { el } = await open(StoreDataEditor);
    expect(row(el, 'RNT (Registro').querySelector('input')!.value).toBe('12345');
    expect(drafts().dirty()).toBeFalse();
  });

  it('servicio a domicilio sin guardar se lee como «sí», igual que en las reservas', async () => {
    const { el, store } = await open(StoreDataEditor);
    expect(row(el, 'Servicio a domicilio').querySelector('button')!.getAttribute('aria-pressed')).toBe('true');
    store.set('services.offer_home_service', false, true);
    await store.save();
    expect(sent).toEqual([{ services: { offer_home_service: false } }]);
  });

  it('cambiar la dirección web se verifica y pregunta; cancelar no guarda', async () => {
    const { store, el, fixture } = await open(StoreDataEditor);
    const input = row(el, 'Dirección web').querySelector('input')!;
    input.value = 'tienda-nueva';
    input.dispatchEvent(new Event('input'));
    await settle(fixture);
    expect(drafts().canSave()).toBeFalse();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await settle(fixture);
    expect(row(el, 'Dirección web').textContent).toContain('Disponible');

    dialog.confirm.and.resolveTo(false);
    expect(await drafts().save()).toBeFalse();
    expect(sent).toEqual([]);
    expect(store.dirty()).toBeTrue();

    dialog.confirm.and.resolveTo(true);
    expect(await drafts().save()).toBeTrue();
    expect((sent[0]['general'] as { slug: string }).slug).toBe('tienda-nueva');
  });

  it('el horario guarda la semana y su modo juntos', async () => {
    const { fixture, store } = await open(HoursEditor);
    const editor = fixture.debugElement.query((el) => el.componentInstance instanceof WeeklyHoursEditorComponent)
      .componentInstance as WeeklyHoursEditorComponent;
    const week = structuredClone(editor.days());
    editor.days.set(week.map((day, index) => (index === 0 ? { ...day, is_active: !day.is_active } : day)));
    await settle(fixture);
    expect(store.dirty()).toBeTrue();
    editor.days.set(week);
    await settle(fixture);
    expect(store.dirty()).toBeFalse();
  });

  it('una semana inválida bloquea el guardado y avisa al salir, aunque cambie otra fila', async () => {
    const { fixture, store, el } = await open(HoursEditor);
    const editor = fixture.debugElement.query((item) => item.componentInstance instanceof WeeklyHoursEditorComponent)
      .componentInstance as WeeklyHoursEditorComponent;
    const week = structuredClone(editor.days());
    editor.days.set(week.map((day) => ({ ...day, blocks: day.blocks.map((block) => ({ ...block, end_time: block.start_time })) })));
    await settle(fixture);
    expect(drafts().dirty()).toBeTrue();
    expect(drafts().canSave()).toBeFalse();

    row(el, 'Vender solo en horario').querySelector('button')!.click();
    await settle(fixture);
    expect(drafts().canSave()).toBeFalse();
    expect(await drafts().save()).toBeFalse();
    expect(sent).toEqual([]);

    store.discard();
    await settle(fixture);
    expect(drafts().dirty()).toBeFalse();
    expect(editor.days()).toEqual(week);
  });

  it('si no puede releer los ajustes, no guarda y conserva el cambio', async () => {
    const { store } = await open(FieldsEditor);
    store.set('pos.tips.enabled', false);
    api.getSettings.and.callFake((options) => {
      expect(options).toEqual({ forceRefresh: true, allowStale: false });
      return throwError(() => new Error('sin conexión'));
    });
    expect(await store.save()).toBeFalse();
    expect(sent).toEqual([]);
    expect(store.value<boolean>('pos.tips.enabled')).toBeFalse();
    expect(store.dirty()).toBeTrue();
  });

  it('mientras guarda no se puede cambiar nada, y el aviso de éxito sale una sola vez', async () => {
    const { store, el, fixture } = await open(FieldsEditor);
    const card = el.querySelector<HTMLElement>('app-settings-editor')!;
    const answer = new Subject<{ success: boolean; data: StoreSettings; message: string }>();
    api.saveSettingsNow.and.returnValue(answer as unknown as ReturnType<StoreSettingsService['saveSettingsNow']>);
    store.set('pos.tips.enabled', false);
    const saved = store.save();
    await settle(fixture);
    expect(card.inert).toBeTrue();
    answer.next({ success: true, data: server as unknown as StoreSettings, message: '' });
    expect(await saved).toBeTrue();
    await settle(fixture);
    expect(card.inert).toBeFalse();
    // «Ajustes guardados» comes with the save itself, as in General.
    expect(TestBed.inject(ToastService).success).not.toHaveBeenCalled();
  });

  it('cambiar el costeo advierte de la contabilidad; volver al guardado quita el aviso', async () => {
    TestBed.inject(ActivatedRoute).snapshot.data = { fields: 'costeo' };
    const { store, el, fixture } = await open(FieldsEditor);
    expect(el.textContent).not.toContain('contador');
    store.set('inventory.costing_method', 'fifo', 'cpp');
    await settle(fixture);
    expect(el.textContent).toContain('Consulta a tu contador');
    store.set('inventory.costing_method', 'cpp', 'cpp');
    await settle(fixture);
    expect(el.textContent).not.toContain('contador');
  });

  it('con una caja abierta no deja apagar las cajas y ofrece ir a cerrarla', async () => {
    openSessions = () => of({ data: [{ register: { name: 'Caja 1' } }], meta: {} });
    dialog.confirm.and.resolveTo(false);
    const { fixture, store, el } = await open(CashRulesEditor);
    row(el, 'Usar cajas').querySelector('button')!.click();
    await settle(fixture);
    expect(dialog.confirm).toHaveBeenCalledOnceWith(jasmine.objectContaining({ title: 'Hay caja abierta' }));
    expect(store.value<boolean>('pos.cash_register.enabled')).toBeTrue();
    expect(store.dirty()).toBeFalse();
  });

  it('«Enviar cada cierre» se guarda al tocarlo y abre a quién le llega', async () => {
    const { fixture, store, el } = await open(CashRulesEditor);
    expect(el.querySelector('app-notice-recipients')).toBeNull();
    row(el, 'Enviar cada cierre').querySelector('button')!.click();
    await settle(fixture);
    expect(flows.update).toHaveBeenCalledOnceWith('cash_close_report', { enabled: true });
    expect(el.querySelector('app-notice-recipients')!.textContent).toContain('Aún no hay destinatarios');
    expect(store.dirty()).toBeFalse();
  });

  it('«Recibo por correo» no aparece si la tienda ya factura electrónicamente', async () => {
    const first = await open(ReceiptsEditor);
    expect(row(first.el, 'Recibo por correo')).toBeDefined();
    first.fixture.destroy();
    invoices = true;
    const { el } = await open(ReceiptsEditor);
    expect(row(el, 'Recibo por correo')).toBeUndefined();
    expect(row(el, 'Pie de página')).toBeDefined();
  });

  it('Recibos dice el formato que se imprime; el de la factura, solo si la tienda ya factura', async () => {
    server = writePath(server, 'receipts.printing', { pos_ticket: { format: 'thermal_58' } }) as Record<string, unknown>;
    const first = await open(ReceiptsEditor);
    expect(row(first.el, 'Formato del tiquete').textContent).toContain(PRINT_FORMAT_LABELS.thermal_58);
    expect(row(first.el, 'Formato del tiquete').querySelector('a')!.getAttribute('href')).toContain('/admin/settings/templates/print');
    expect(row(first.el, 'Formato de la factura')).toBeUndefined();
    first.fixture.destroy();
    invoices = true;
    const { el } = await open(ReceiptsEditor);
    expect(row(el, 'Formato de la factura')).toBeDefined();
    expect(sent).toEqual([]);
  });

  it('apagar y volver a encender un módulo no deja cambios', async () => {
    const { fixture, store } = await open(ModulesEditor);
    const list = fixture.debugElement.query(By.directive(PanelUiModulesEditorComponent));
    list.triggerEventHandler('valueChange', { pos: false, customers: true });
    expect(store.dirty()).toBeTrue();
    list.triggerEventHandler('valueChange', { pos: true, customers: true });
    expect(store.dirty()).toBeFalse();
  });

  it('guardar módulos conserva lo apagado en los de otra industria', async () => {
    server = writePath(server, 'panel_ui.STORE_ADMIN', { restaurant_ops: false, pos: true }) as Record<string, unknown>;
    const { fixture, store } = await open(ModulesEditor);
    fixture.debugElement
      .query(By.directive(PanelUiModulesEditorComponent))
      .triggerEventHandler('valueChange', { pos: true, customers: false });
    await store.save();
    const saved = (sent[0]['panel_ui'] as Record<string, unknown>)['STORE_ADMIN'];
    expect(saved).toEqual({ restaurant_ops: false, customers: false });
  });

  it('la vista previa respeta el tipo de tienda, y avisa que el dueño conserva Configuración (QUI-1392)', async () => {
    server = writePath(server, 'general.store_type', 'physical') as Record<string, unknown>;
    server = writePath(server, 'panel_ui.STORE_ADMIN', { ecommerce: false }) as Record<string, unknown>;
    const { fixture, store, el } = await open(ModulesEditor);
    const card = (key: string) => el.querySelector<HTMLElement>(`[data-testid="panel-card-${key}"]`)!;
    const preview = () => [...el.querySelectorAll('.preview li')].map((item) => item.textContent!.trim());
    expect(card('ecommerce').textContent).toContain('Tipo de tienda');
    expect(card('ecommerce').querySelector<HTMLButtonElement>('app-toggle button')!.disabled).toBeTrue();
    expect(preview()).not.toContain('Tienda en línea');
    expect(preview()).toContain('Punto de Venta');

    expect(card('settings').textContent).not.toContain('Visible para el dueño');
    card('settings').querySelector<HTMLButtonElement>('app-toggle button')!.click();
    await settle(fixture);
    expect(card('settings').textContent).toContain('Visible para el dueño');
    expect(card('settings').querySelector<HTMLButtonElement>('app-toggle button')!.disabled).toBeFalse();
    // Lo que el tipo de tienda bloquea conserva lo que tenía guardado.
    expect(store.value<Record<string, boolean>>('panel_ui.STORE_ADMIN')).toEqual(
      jasmine.objectContaining({ ecommerce: false, settings: false }),
    );
  });

  it('«Así se verá el menú» ofrece Documentos y Flujos solo con la industria Administración, como el menú', async () => {
    server = writePath(server, 'panel_ui.STORE_ADMIN', { flows_inbox: false }) as Record<string, unknown>;
    const { fixture, store, el } = await open(ModulesEditor);
    const preview = () => [...el.querySelectorAll('.preview li')].map((item) => item.textContent!.trim());
    const card = (key: string) => el.querySelector<HTMLElement>(`[data-testid="panel-card-${key}"]`)!;
    expect(preview()).toContain('Punto de Venta');
    for (const [key, label] of [['documents', 'Documentos'], ['flows', 'Flujos']]) {
      expect(preview()).not.toContain(label);
      expect(card(key).textContent).toContain('Industria');
      expect(card(key).querySelector<HTMLButtonElement>('app-toggle button')!.disabled).toBeTrue();
    }

    // Lo que la industria cierra conserva lo que tenía guardado.
    expect(store.dirty()).toBeFalse();
    card('pos').querySelector<HTMLButtonElement>('app-toggle button')!.click();
    await settle(fixture);
    expect(store.value<Record<string, boolean>>('panel_ui.STORE_ADMIN')).toEqual({ flows_inbox: false, pos: false });

    store.set('general.industries', ['retail', 'administration']);
    await settle(fixture);
    expect(preview()).toEqual(jasmine.arrayContaining(['Documentos', 'Flujos']));
  });

  it('la vista previa sigue el modo del control de acceso, como el menú', async () => {
    const { fixture, el } = await open(ModulesEditor);
    const preview = () => [...el.querySelectorAll('.preview li')].map((item) => item.textContent!.trim());
    const before = preview();
    TestBed.inject(AccessGateService).mode.set('enforce');
    await settle(fixture);
    expect(preview()).toEqual(before);
    const editor = fixture.debugElement.query(By.directive(PanelUiModulesEditorComponent))
      .componentInstance as PanelUiModulesEditorComponent;
    expect(editor.hiddenByIndustry()).toContain('restaurant_ops_recipes');
  });

  it('con cocina física, «Comandas» se ve apagada y conserva lo guardado (QUI-1392)', async () => {
    server = writePath(server, 'general.industries', ['restaurant']) as Record<string, unknown>;
    server = writePath(server, 'restaurant.kitchen_mode', 'physical') as Record<string, unknown>;
    const { fixture, store, el } = await open(ModulesEditor);
    const card = (key: string) => el.querySelector<HTMLElement>(`[data-testid="panel-card-${key}"]`)!;
    card('restaurant_ops').querySelector<HTMLButtonElement>('button.main')!.click();
    await settle(fixture);
    expect(card('restaurant_ops-restaurant_ops_kds').textContent).toContain('Cocina física');
    expect(card('restaurant_ops-restaurant_ops_kds').querySelector<HTMLButtonElement>('app-toggle button')!.disabled).toBeTrue();
    card('restaurant_ops').querySelector<HTMLButtonElement>('app-toggle button')!.click();
    await settle(fixture);
    const next = store.value<Record<string, boolean>>('panel_ui.STORE_ADMIN');
    expect(next['restaurant_ops']).toBeFalse();
    expect('restaurant_ops_kds' in next).toBeFalse();
  });

  it('el orden de los módulos va en el mismo «Guardar cambios» y, si falla, no se pierde', async () => {
    const { fixture } = await open(ModulesEditor);
    const http = TestBed.inject(HttpTestingController);
    const list = fixture.debugElement.query(By.directive(PanelUiModulesEditorComponent));
    const first = () =>
      (fixture.nativeElement as HTMLElement).querySelector('app-panel-cards .cards app-module-card .name')!.textContent;
    const recommended = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('[data-testid="recommended-order"] button')!;
    expect(first()).toBe('Panel Principal');
    expect(recommended().disabled).toBeTrue();

    list.triggerEventHandler('orderChange', { module: null, keys: ['products', ...RECOMMENDED_KEYS.filter((key) => key !== 'products')] });
    await settle(fixture);
    expect(first()).toBe('Productos');
    expect(drafts().dirty()).toBeTrue();

    const failed = drafts().save();
    http.expectOne((request) => request.url.endsWith('/store/settings/panel-order')).flush({ success: false, message: 'x' });
    expect(await failed).toBeFalse();
    await settle(fixture);
    expect(first()).toBe('Productos');
    expect(drafts().dirty()).toBeTrue();

    const saved = drafts().save();
    const request = http.expectOne((candidate) => candidate.url.endsWith('/store/settings/panel-order'));
    expect(request.request.body.modules[0]).toBe('products');
    expect(request.request.body.submodules).toEqual({});
    request.flush({ success: true, data: { panel_order: { STORE_ADMIN: request.request.body } } });
    expect(await saved).toBeTrue();
    expect(drafts().dirty()).toBeFalse();
    expect(sent).toEqual([]);

    await settle(fixture);
    recommended().click();
    await settle(fixture);
    expect(first()).toBe('Panel Principal');
    expect([...fixture.nativeElement.querySelectorAll('.cards > app-module-card')].map((item: Element) =>
      item.getAttribute('data-testid')?.replace('panel-card-', ''),
    )).toEqual(RECOMMENDED_KEYS);
    expect(drafts().dirty()).toBeTrue();
  });

  it('cambiar el tipo de tienda avisa qué sale del menú; el guardado no avisa', async () => {
    server = writePath(server, 'general.store_type', 'physical') as Record<string, unknown>;
    const { store, el, fixture } = await open(StoreDataEditor);
    expect(el.textContent).not.toContain('Quita del menú');
    store.set('general.store_type', 'online');
    await settle(fixture);
    expect(el.textContent).toContain('Quita del menú Punto de venta y Cajas');
    store.set('general.store_type', 'physical');
    await settle(fixture);
    expect(el.textContent).not.toContain('Quita del menú');
  });

  it('si no se puede cargar, lo dice y no muestra valores inventados', async () => {
    api.getSettings.and.returnValue(throwError(() => new Error('caído')));
    const { el, fixture } = await open(FieldsEditor);
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    expect(fixture.debugElement.queryAll((item) => item.componentInstance instanceof SettingFieldComponent).length).toBe(0);
  });
});
