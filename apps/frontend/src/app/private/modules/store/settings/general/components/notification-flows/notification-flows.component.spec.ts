import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Observable, Subject, of, throwError } from 'rxjs';

import { NotificationFlowsComponent } from './notification-flows.component';
import { NotificationFlowDetailComponent } from './notification-flow-detail.component';
import { NotificationFlowsService } from '../../services/notification-flows.service';
import { GeneralSettingsStore } from '../../services/general-settings.store';
import { MenuFilterService } from '../../../../../../../core/services/menu-filter.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../../shared/components/index';
import { NotificationSoundsCatalogService } from '../../../../../../../core/services/notification-sounds-catalog.service';
import { EmailTemplatesService } from '../../../../marketing/email-templates/email-templates.service';
import { WhatsappTemplatesService } from '../../../../customers/crm/whatsapp-templates/whatsapp-templates.service';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { StoreRolesService } from '../../../roles/services/store-roles.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import {
  NotificationFlow,
  NotificationFlowsBulkResult,
  NotificationFlowsView,
} from './notification-flows.interface';
import { savedRecipientsKey } from './notification-flow-state';

function makeFlow(overrides: Partial<NotificationFlow> = {}): NotificationFlow {
  return {
    key: 'new_order',
    audience: 'admin',
    module: 'sales',
    name: 'Nueva orden',
    description: 'Cuando entra una venta.',
    keywords: ['venta'],
    channels: { in_app: true, email: true, whatsapp: false },
    delivery: 'broadcast',
    default_recipients: 'all_staff',
    lock: null,
    module_keys: [],
    templates: true,
    template_source: 'flow',
    email_note: null,
    default_email: true,
    variables: [],
    required_tokens: [],
    params: [],
    enabled_setting: null,
    takes_sound: true,
    enabled: true,
    in_app: true,
    sound: 'default',
    email_enabled: false,
    email_template: null,
    whatsapp_enabled: false,
    whatsapp_template: null,
    whatsapp_variables: null,
    recipients: null,
    needs_attention: false,
    attention_reason: null,
    attention_since: null,
    ...overrides,
  };
}

function makeView(flows: NotificationFlow[], overrides: Partial<NotificationFlowsView> = {}): NotificationFlowsView {
  return {
    audience: 'admin',
    modules: [
      { key: 'sales', label: 'Ventas', module_keys: [] },
      { key: 'inventory', label: 'Inventario', module_keys: [] },
    ],
    flows,
    whatsapp_connected: false,
    default_sound_id: 'chime',
    ...overrides,
  };
}

describe('NotificationFlowsComponent', () => {
  let api: jasmine.SpyObj<NotificationFlowsService>;
  let settingsStore: {
    settings: ReturnType<typeof signal>;
    setFlowsStale: jasmine.Spy;
    beginFlowSave: jasmine.Spy;
    endFlowSave: jasmine.Spy;
    syncPersistedSetting: jasmine.Spy;
    isSaving: ReturnType<typeof signal<boolean>>;
    setFlowDraftCount: jasmine.Spy;
  };
  let toast: jasmine.SpyObj<ToastService>;
  let activeKeys: Set<string>;
  let savedNotifications: ReturnType<typeof signal<{ sound_id: string | null; sound_muted?: boolean }>>;

  interface SetupOptions {
    /** Permissions the person holds; omitted means the store owner. */
    permissions?: string[];
    emailTemplates?: Observable<{ data: unknown[] }>;
  }

  let rolesApi: { listRoles: jasmine.Spy };
  let emailTemplatesApi: { list: jasmine.Spy };

  function setup(initialView: NotificationFlowsView, options: SetupOptions = {}) {
    const owner = options.permissions === undefined;
    const held = new Set(options.permissions ?? []);
    rolesApi = { listRoles: jasmine.createSpy('listRoles').and.returnValue(of([])) };
    emailTemplatesApi = {
      list: jasmine.createSpy('list').and.returnValue(options.emailTemplates ?? of({ data: [] })),
    };
    activeKeys = new Set(['sales', 'inventory']);
    savedNotifications = signal<{ sound_id: string | null; sound_muted?: boolean }>({ sound_id: 'chime' });
    api = jasmine.createSpyObj<NotificationFlowsService>('NotificationFlowsService', [
      'list',
      'update',
      'assignWhatsappVariables',
      'bulk',
      'test',
    ]);
    api.list.and.returnValue(of(initialView));

    settingsStore = {
      settings: signal({ notifications: { sound_volume: 70, sound_muted: false } }),
      setFlowsStale: jasmine.createSpy('setFlowsStale'),
      beginFlowSave: jasmine.createSpy('beginFlowSave'),
      endFlowSave: jasmine.createSpy('endFlowSave'),
      syncPersistedSetting: jasmine.createSpy('syncPersistedSetting'),
      isSaving: signal(false),
      setFlowDraftCount: jasmine.createSpy('setFlowDraftCount'),
    };
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning', 'info']);

    TestBed.configureTestingModule({
      imports: [NotificationFlowsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: NotificationFlowsService, useValue: api },
        { provide: GeneralSettingsStore, useValue: settingsStore },
        {
          provide: MenuFilterService,
          useValue: { isKeyActiveForStore: (key: string) => activeKeys.has(key) },
        },
        {
          provide: StoreSettingsFacade,
          useValue: { notifications: savedNotifications },
        },
        { provide: ToastService, useValue: toast },
        {
          provide: NotificationSoundsCatalogService,
          useValue: { getCatalog: () => of([{ id: 'chime', name: 'Campana', url: '/chime.mp3' }]) },
        },
        { provide: EmailTemplatesService, useValue: emailTemplatesApi },
        { provide: WhatsappTemplatesService, useValue: { list: () => of([]) } },
        { provide: StoreRolesService, useValue: rolesApi },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => owner,
            hasAnyPermission: (permissions: string[]) => permissions.some((p) => held.has(p)),
          },
        },
      ],
    });

    const fixture = TestBed.createComponent(NotificationFlowsComponent);
    fixture.componentRef.setInput('audience', initialView.audience);
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance };
  }

  it('highlights the search in the name and description, and the keywords when they explain the match', () => {
    const flow = makeFlow({ key: 'new_order', name: 'Nueva venta', description: 'Cuando entra una venta.', keywords: ['venta', 'pedido'] });
    const { fixture, component } = setup(makeView([flow]));
    const shownMarks = () =>
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('mark')).map((mark) => mark.textContent);

    component.criteria.set({ search: 'venta' });
    fixture.detectChanges();
    const marks = component.searchMarks().get('new_order')!;
    expect(marks.name.filter((part) => part.hit).map((part) => part.text)).toEqual(['venta']);
    expect(marks.description.filter((part) => part.hit).map((part) => part.text)).toEqual(['venta']);
    expect(marks.keywords).toEqual([]);
    expect(shownMarks()).toEqual(['venta', 'venta']);

    // Only a keyword explains the match: it is shown highlighted.
    component.criteria.set({ search: 'pedido' });
    fixture.detectChanges();
    expect(component.searchMarks().get('new_order')!.keywords.map((hit) => hit.keyword)).toEqual(['pedido']);
    expect(shownMarks()).toEqual(['pedido']);

    component.criteria.set({});
    fixture.detectChanges();
    expect(shownMarks()).toEqual([]);
  });

  it('while «Guardar Cambios» of the page is saving, flow writes and group actions wait', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { component } = setup(makeView([flow]));
    api.update.and.returnValue(of(flow));
    api.bulk.and.returnValue(of({ updated: ['new_order'], skipped: [] } as NotificationFlowsBulkResult));

    settingsStore.isSaving.set(true);
    expect(component.isBusy(flow)).toBe(true);
    component.setEnabled(flow, false);
    component.applyBulk({
      module: 'sales',
      patch: { enabled: false },
      flow_keys: ['new_order'],
      message: 'Desactivar todo',
      danger: true,
    });

    expect(api.update).not.toHaveBeenCalled();
    expect(api.bulk).not.toHaveBeenCalled();
    expect(settingsStore.beginFlowSave).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(component.view()?.flows[0].enabled).toBe(true);

    settingsStore.isSaving.set(false);
    expect(component.isBusy(flow)).toBe(false);
    component.setEnabled(flow, false);
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('reports its unsaved flow drafts to the page, so leaving asks first', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { fixture, component } = setup(makeView([flow]));
    const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;

    component.onBeforeUnload(event);
    expect(event.defaultPrevented).toBe(false);
    expect(settingsStore.setFlowDraftCount).toHaveBeenCalledWith('admin', 0);

    component.setFlowDraft(flow.key, {
      recipients: { savedKey: savedRecipientsKey(flow), role_ids: [2], user_ids: [] },
    });
    fixture.detectChanges();
    expect(component.unsavedDraftCount()).toBe(1);
    expect(settingsStore.setFlowDraftCount).toHaveBeenCalledWith('admin', 1);
    component.onBeforeUnload(event);
    expect(event.defaultPrevented).toBe(true);

    fixture.destroy();
    expect(settingsStore.setFlowDraftCount).toHaveBeenCalledWith('admin', 0);
  });

  it('reverts from server and tracks in-flight saves when persist fails', () => {
    const original = makeFlow({ key: 'new_order', enabled: true });
    const serverAfterError = makeFlow({ key: 'new_order', enabled: true, sound: 'chime' });
    const { component } = setup(makeView([original]));

    const update$ = new Subject<NotificationFlow>();
    const refresh$ = new Subject<NotificationFlowsView>();
    api.update.and.returnValue(update$);
    api.list.and.returnValue(refresh$);

    component.setEnabled(original, false);
    // Optimistic update shown at once; in-flight counter incremented.
    expect(component.view()?.flows[0].enabled).toBe(false);
    expect(component.isBusy(original)).toBe(true);
    expect(settingsStore.beginFlowSave).toHaveBeenCalledTimes(1);
    expect(settingsStore.endFlowSave).not.toHaveBeenCalled();

    // Update fails: row stays busy and in-flight until the server re-read ends.
    update$.error({ error: { message: 'Fallo al guardar' } });
    expect(toast.error).toHaveBeenCalled();
    expect(component.isBusy(original)).toBe(true);
    expect(settingsStore.endFlowSave).not.toHaveBeenCalled();

    refresh$.next(makeView([serverAfterError]));
    refresh$.complete();

    expect(component.view()?.flows[0]).toEqual(serverAfterError);
    expect(component.isBusy(original)).toBe(false);
    expect(settingsStore.endFlowSave).toHaveBeenCalledTimes(1);
    expect(component.stale()).toBe(false);
  });

  it('marks stale and restores previous copy when both persist and refresh fail', () => {
    const original = makeFlow({ key: 'new_order', enabled: true });
    const { component } = setup(makeView([original]));

    api.update.and.returnValue(throwError(() => new Error('boom')));
    api.list.and.returnValue(throwError(() => new Error('offline')));

    component.setEnabled(original, false);

    expect(component.view()?.flows[0].enabled).toBe(true);
    expect(component.stale()).toBe(true);
    expect(settingsStore.beginFlowSave).toHaveBeenCalledTimes(1);
    expect(settingsStore.endFlowSave).toHaveBeenCalledTimes(1);
  });

  it('askBulk scopes to active flows in the group and applyBulk holds the save counter until reload ends', () => {
    const f1 = makeFlow({ key: 'new_order', module: 'sales', name: 'Nueva orden' });
    const f2 = makeFlow({ key: 'order_cancelled', module: 'sales', name: 'Orden cancelada' });
    const fInactive = makeFlow({
      key: 'scheduled_reminder',
      module: 'sales',
      name: 'Recordatorio',
      module_keys: ['scheduled_orders'],
    });
    const fOther = makeFlow({ key: 'low_stock', module: 'inventory', name: 'Stock bajo' });
    const { component } = setup(makeView([f1, f2, fInactive, fOther]));

    // Without filters, none of the active flows of «Ventas» are hidden.
    component.setBulkAction('sales', 'disable');
    const salesGroup = component.groups().find((g) => g.key === 'sales')!;
    component.askBulk(salesGroup);

    const pending = component.pendingBulk();
    expect(pending).toBeTruthy();
    expect(pending!.flow_keys).toEqual(['new_order', 'order_cancelled']);
    expect(pending!.danger).toBe(true);
    expect(pending!.message).toContain('a los 2 avisos de «Ventas» que cambian.');
    expect(pending!.message).not.toContain('ocultan la búsqueda');
    expect(pending!.message).toContain('El aviso de un módulo no activo en la tienda no cambia.');

    // r20 H9: with a search hiding one active flow of the group, only the
    // visible one changes and the confirmation says the hidden one does not.
    component.criteria.set({ search: 'cancelada' });
    const filteredSales = component.groups().find((g) => g.key === 'sales')!;
    component.askBulk(filteredSales);
    expect(component.pendingBulk()!.flow_keys).toEqual(['order_cancelled']);
    expect(component.pendingBulk()!.message).toContain('al único aviso de «Ventas» que cambia.');
    expect(component.pendingBulk()!.message).toContain('Un aviso que ocultan la búsqueda o los filtros no cambia.');

    // applyBulk sends only the visible active flow keys of the group and keeps the in-flight counter until reload ends.
    const bulk$ = new Subject<NotificationFlowsBulkResult>();
    const reload$ = new Subject<NotificationFlowsView>();
    api.bulk.and.returnValue(bulk$);
    api.list.and.returnValue(reload$);

    component.applyBulk(component.pendingBulk()!);
    expect(api.bulk).toHaveBeenCalledWith(
      'admin',
      'sales',
      { enabled: false },
      ['order_cancelled'],
    );
    expect(component.busyGroup()).toBe('sales');
    expect(settingsStore.beginFlowSave).toHaveBeenCalledTimes(1);
    expect(settingsStore.endFlowSave).not.toHaveBeenCalled();

    bulk$.next({ updated: ['new_order'], skipped: ['order_cancelled'] });
    bulk$.complete();
    expect(toast.success).toHaveBeenCalledWith('1 aviso actualizado; 1 sin cambio (candado o sin ese canal)');
    expect(settingsStore.endFlowSave).not.toHaveBeenCalled();

    reload$.next(makeView([{ ...f1, enabled: false }, f2, fInactive, fOther]));
    reload$.complete();
    expect(component.busyGroup()).toBeNull();
    expect(settingsStore.endFlowSave).toHaveBeenCalledTimes(1);
  });

  it('keeps unsaved per-flow drafts when folding a row, collapsing all, or filtering out the row', () => {
    const f1 = makeFlow({ key: 'new_order', module: 'sales', name: 'Nueva orden' });
    const { component } = setup(makeView([f1]));

    component.toggleGroup('sales');
    component.toggleFlow(f1);
    expect(component.isFlowOpen('new_order')).toBe(true);

    const draft = {
      recipients: { savedKey: 'new_order||', role_ids: [4], user_ids: [] },
    };
    component.setFlowDraft('new_order', draft);
    expect(component.hasUnsavedDraft(f1)).toBe(true);

    // Folding the row preserves the draft.
    component.toggleFlow(f1);
    expect(component.isFlowOpen('new_order')).toBe(false);
    expect(component.flowDraft('new_order')).toEqual(draft);

    // Collapsing all preserves the draft.
    component.collapseAll();
    expect(component.flowDraft('new_order')).toEqual(draft);

    // Filtering out the row preserves the draft.
    component.criteria.set({ search: 'termino-inexistente' });
    expect(component.groups().length).toBe(0);
    expect(component.flowDraft('new_order')).toEqual(draft);
    expect(component.hasUnsavedDraft(f1)).toBe(true);
  });
  it('a failed save of recipients keeps what the person typed', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { component } = setup(makeView([flow]));
    const draft = { recipients: { savedKey: savedRecipientsKey(flow), role_ids: [4], user_ids: [] } };
    component.setFlowDraft(flow.key, draft);

    api.update.and.returnValue(throwError(() => ({ error: { message: 'Fallo al guardar' } })));
    api.list.and.returnValue(of(makeView([flow])));
    component.save(flow, { recipients: { role_ids: [4], user_ids: [] } });

    expect(toast.error).toHaveBeenCalled();
    expect(component.flowDraft(flow.key)).toEqual(draft);
    expect(component.hasUnsavedDraft(flow)).toBeTrue();
  });

  it('a failed save keeps the draft even when the server cannot be read again', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { component } = setup(makeView([flow]));
    const draft = { recipients: { savedKey: savedRecipientsKey(flow), role_ids: [4], user_ids: [] } };
    component.setFlowDraft(flow.key, draft);

    api.update.and.returnValue(throwError(() => new Error('boom')));
    api.list.and.returnValue(throwError(() => new Error('offline')));
    component.save(flow, { recipients: { role_ids: [4], user_ids: [] } });

    expect(component.stale()).toBeTrue();
    expect(component.flowDraft(flow.key)).toEqual(draft);
  });

  it('a successful save drops the draft it saved', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { component } = setup(makeView([flow]));
    component.setFlowDraft(flow.key, {
      recipients: { savedKey: savedRecipientsKey(flow), role_ids: [4], user_ids: [] },
    });
    const saved = makeFlow({ key: 'new_order', module: 'sales', recipients: { role_ids: [4], user_ids: [] } });
    api.update.and.returnValue(of(saved));
    component.save(flow, { recipients: { role_ids: [4], user_ids: [] } });
    expect(component.flowDraft(flow.key)).toBeNull();
  });

  it('a sound gone from the catalog shows what the bell plays: the default, or silence without one', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales', sound: 'gone' });
    const { component } = setup(makeView([flow]));
    savedNotifications.set({ sound_id: 'chime', sound_muted: false });
    expect(component.silent(flow)).toBeFalse();
    expect(component.inAppTooltip(flow)).toBe('Campana con sonido');

    // The store default is gone too: nothing plays.
    savedNotifications.set({ sound_id: 'also-gone', sound_muted: false });
    expect(component.silent(flow)).toBeTrue();
    expect(component.inAppTooltip(flow)).toBe('Campana, sin sonido');
  });

  it('«Sin sonido» follows the saved mute, not an unsaved switch of the page', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { component } = setup(makeView([flow]));
    settingsStore.settings.set({ notifications: { sound_volume: 70, sound_muted: true } });
    expect(component.silent(flow)).toBeFalse();
    expect(component.inAppTooltip(flow)).toBe('Campana con sonido');

    savedNotifications.set({ sound_id: 'chime', sound_muted: true });
    expect(component.silent(flow)).toBeTrue();
    expect(component.inAppTooltip(flow)).toBe('Campana, sin sonido');
  });

  it('each row reads one view worked out once per change (state, indicators, tooltips)', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales', email_enabled: true });
    const { component } = setup(makeView([flow]));
    const row = component.rowViews().get('new_order')!;
    expect(row).toEqual(
      jasmine.objectContaining({
        in_app_on: true,
        email_on: true,
        bell_icon: 'bell',
        in_app_tooltip: 'Campana con sonido',
        email_tooltip: 'Correo por defecto',
      }),
    );
    expect(row.attention_tooltip).toBe('WhatsApp dejó de cumplir los requisitos para enviar.');

    savedNotifications.set({ sound_id: 'chime', sound_muted: true });
    const muted = component.rowViews().get('new_order')!;
    expect([muted.bell_icon, muted.in_app_tooltip]).toEqual(['bell-off', 'Campana, sin sonido']);
  });

  it('«Reintentar» of the load error reads the flows again', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { fixture, component } = setup(makeView([flow]));
    api.list.and.returnValue(throwError(() => new Error('network down')));
    component.load();
    fixture.detectChanges();
    expect(component.loadError()).not.toBeNull();

    api.list.and.returnValue(of(makeView([flow])));
    const retry = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Reintentar'),
    );
    expect(retry).withContext('Reintentar button').toBeDefined();
    retry!.click();
    fixture.detectChanges();
    expect(api.list).toHaveBeenCalledTimes(3);
    expect(component.loadError()).toBeNull();
  });

  it('«Limpiar filtros» of «Sin resultados» clears the search and the filters', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales', name: 'Nueva venta' });
    const { fixture, component } = setup(makeView([flow]));
    component.criteria.set({ search: 'no existe ningun aviso asi' });
    fixture.detectChanges();
    const clear = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Limpiar filtros'),
    );
    expect(clear).withContext('Limpiar filtros button').toBeDefined();
    clear!.click();
    fixture.detectChanges();
    expect(component.criteria()).toEqual({});
  });

  it('«Requiere atención» on the row says the reason the detail shows', () => {
    const flow = makeFlow({
      key: 'order_paid',
      channels: { in_app: false, email: true, whatsapp: true },
      needs_attention: true,
      attention_reason: 'template_variables_unassigned',
    });
    const { fixture, component } = setup(makeView([flow], { audience: 'customer', whatsapp_connected: true }));
    expect(component.rowViews().get('order_paid')!.attention_tooltip).toBe(
      'A la plantilla de WhatsApp le faltan datos del aviso en sus variables (alguien las cambió).',
    );
    component.expandAll();
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('A la plantilla de WhatsApp le faltan datos del aviso');
    expect(text).not.toContain('WhatsApp dejó de enviarse');
  });

  it('each row has one keyboard stop that reads every indicator; the icons themselves take no focus', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales', email_enabled: true });
    const { fixture, component } = setup(makeView([flow]));
    component.expandAll();
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    // The row renders its indicators twice (beside the name from sm: up, under
    // it below; CSS shows one): one stop in each, never one per icon.
    const stops = Array.from(root.querySelectorAll('[role="img"][tabindex="0"]'));
    expect(stops.length).toBe(2);
    expect(new Set(stops.map((el) => el.getAttribute('aria-label'))).size).toBe(1);
    const label = stops[0].getAttribute('aria-label') ?? '';
    expect(label).toContain('Campana con sonido');
    expect(label).toContain('Correo por defecto');
    expect(root.querySelectorAll('span[aria-hidden="true"][tabindex]').length).toBe(0);
  });

  it('hiding the inactive modules again drops a module filter on one of them', () => {
    const active = makeFlow({ key: 'new_order', module: 'sales', name: 'Nueva venta' });
    const hidden = makeFlow({ key: 'payroll_ready', module: 'payroll', name: 'Nómina lista', module_keys: ['payroll'] });
    const { component } = setup(
      makeView([active, hidden], {
        modules: [
          { key: 'sales', label: 'Ventas', module_keys: [] },
          { key: 'payroll', label: 'Nómina', module_keys: ['payroll'] },
        ],
      }),
    );
    component.setShowInactiveModules(true);
    component.criteria.set({ module: 'payroll', search: 'lista' });
    expect(component.resultCount()).toBe(1);

    component.setShowInactiveModules(false);
    expect(component.criteria()).toEqual({ search: 'lista' });

    // A filter on an active module stays.
    component.criteria.set({ module: 'sales' });
    component.setShowInactiveModules(true);
    component.setShowInactiveModules(false);
    expect(component.criteria()).toEqual({ module: 'sales' });
  });

  it('the WhatsApp indicator says why it is off', () => {
    const on = makeFlow({
      key: 'order_created',
      channels: { in_app: false, email: true, whatsapp: true },
      whatsapp_enabled: true,
    });
    const off = makeFlow({
      key: 'order_paid',
      channels: { in_app: false, email: true, whatsapp: true },
      whatsapp_enabled: false,
    });
    const disconnected = setup(makeView([on, off], { audience: 'customer', whatsapp_connected: false }));
    expect(disconnected.component.whatsappTooltip(on)).toBe('WhatsApp no conectado');
    expect(disconnected.component.whatsappTooltip(off)).toBe('WhatsApp apagado');
    TestBed.resetTestingModule();

    const connected = setup(makeView([on], { audience: 'customer', whatsapp_connected: true }));
    expect(connected.component.whatsappTooltip(on)).toBe('WhatsApp activo');
  });

  it('a list the person cannot read is not requested and the detail says so without «Reintentar»', () => {
    const { fixture, component } = setup(makeView([makeFlow()]), { permissions: ['store:settings:read'] });
    fixture.detectChanges();

    // The email templates list asks for `store:email_templates:read`, not the settings one.
    expect(rolesApi.listRoles).not.toHaveBeenCalled();
    expect(emailTemplatesApi.list).not.toHaveBeenCalled();
    expect(component.forbiddenLists()).toEqual({ email: true, whatsapp: false, roles: true });
    expect(component.choiceFailed('roles')).toBeTrue();

    // «Reintentar» has nothing to read again: a missing permission does not change by retrying.
    component.retryChoices();
    expect(rolesApi.listRoles).not.toHaveBeenCalled();
  });

  it('the email templates list is read with its own permission', () => {
    const { component } = setup(makeView([makeFlow()]), {
      permissions: ['store:settings:read', 'store:email_templates:read'],
    });
    expect(emailTemplatesApi.list).toHaveBeenCalledTimes(1);
    expect(component.forbiddenLists().email).toBeFalse();
  });

  it('without permission to edit, the screen is read only: no switches, no group actions, and it says so', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { fixture, component } = setup(makeView([flow]), { permissions: ['store:settings:read'] });
    component.toggleGroup('sales');
    component.toggleFlow(flow);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    expect(component.canEdit()).toBeFalse();
    expect(el.textContent).toContain('Solo lectura');
    expect(el.querySelector('[id^="bulk-action-"]')).toBeNull();
    const detail = fixture.debugElement.query(By.directive(NotificationFlowDetailComponent));
    expect(detail.componentInstance.readOnly()).toBeTrue();
    expect(detail.componentInstance.blocked()).toBeTrue();
  });

  it('with permission to edit, the group action selectors have an accessible name', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { fixture, component } = setup(makeView([flow]));
    component.toggleGroup('sales');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const select = el.querySelector<HTMLSelectElement>('select[id^="bulk-action-"]')!;
    expect(select).not.toBeNull();
    expect(el.querySelector(`label[for="${select.id}"]`)?.textContent?.trim()).toBe('Acción para todo el grupo');
  });

  it('a row whose module is off inside an active group says why it is locked', () => {
    const on = makeFlow({ key: 'new_order', module: 'sales' });
    const off = makeFlow({ key: 'scheduled_order_reminder', module: 'sales', module_keys: ['scheduled_orders'] });
    const { fixture, component } = setup(makeView([on, off]));
    component.setShowInactiveModules(true);
    component.toggleGroup('sales');
    fixture.detectChanges();
    const badges = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('app-badge')).map((b) =>
      b.textContent?.trim(),
    );
    expect(badges.filter((text) => text === 'Módulo no activo').length).toBeGreaterThan(0);
  });

  it('«Volver a cargar» superseded by a group action does not leave the spinner on', () => {
    const flow = makeFlow({ key: 'new_order', module: 'sales' });
    const { component } = setup(makeView([flow]));
    const firstRead$ = new Subject<NotificationFlowsView>();
    api.list.and.returnValue(firstRead$);
    component.load();
    expect(component.loading()).toBeTrue();

    api.list.and.returnValue(of(makeView([flow])));
    (component as unknown as { reloadAfterBulk(m: string, u: ReadonlySet<string>): void }).reloadAfterBulk(
      'sales',
      new Set(),
    );
    expect(component.loading()).toBeFalse();
    expect(component.loadError()).toBeNull();
  });

  it('a 403 marks the list as not readable instead of failed', () => {
    const { component } = setup(makeView([makeFlow()]), {
      emailTemplates: throwError(() => ({ status: 403 })),
    });

    expect(component.forbiddenLists().email).toBeTrue();
    expect(component.choiceFailed('email')).toBeTrue();
    component.retryChoices();
    expect(emailTemplatesApi.list).toHaveBeenCalledTimes(1);
  });

  it('the owner reads every list', () => {
    setup(makeView([makeFlow()]));
    expect(rolesApi.listRoles).toHaveBeenCalledTimes(1);
    expect(emailTemplatesApi.list).toHaveBeenCalledTimes(1);
  });

  it('a locked flow cannot be turned off from the row, but one that is off can be turned back on', () => {
    const lock = { kind: 'critical' as const, reason: 'Aviso crítico.' };
    const on = makeFlow({ key: 'on_locked', name: 'Encendido', module: 'sales', enabled: true, lock });
    const off = makeFlow({ key: 'off_locked', name: 'Apagado', module: 'sales', enabled: false, lock });
    const { fixture, component } = setup(makeView([on, off]));
    component.toggleGroup('sales');
    fixture.detectChanges();

    const toggle = (label: string) =>
      fixture.debugElement
        .queryAll(By.directive(ToggleComponent))
        .map((d) => d.componentInstance as ToggleComponent)
        .find((t) => t.ariaLabel() === label)!;
    expect(toggle('Desactivar Encendido').disabled()).toBeTrue();
    expect(toggle('Activar Apagado').disabled()).toBeFalse();
  });
});
