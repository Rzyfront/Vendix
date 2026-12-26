import { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ItemListComponent } from '../../../../../shared/components/item-list/item-list.component';
import { PanelUiModulesEditorComponent } from '../../../../../shared/components/panel-ui-modules-editor/panel-ui-modules-editor.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { SecurityAccessComponent } from './components/security-access.component';
import { SecurityAuditComponent } from './components/security-audit.component';
import { SecuritySessionsComponent } from './components/security-sessions.component';
import { StoreSecurityService } from './services/store-security.service';
import {
  AuditEntry,
  StaffSession,
  auditActionLabel,
  auditSubject,
  placeText,
} from './store-security.interface';

/** QUI-1228 — Configuración → Seguridad. */
describe('Seguridad de la tienda', () => {
  const row = (extra: Partial<StaffSession> = {}): StaffSession => ({
    id: 12,
    user_id: 3,
    user_name: 'Laura Gómez',
    roles: ['cashier'],
    device: 'Chrome · macOS',
    location: null,
    ip_address: '181.1.1.1',
    last_activity: '2026-12-23T10:00:00Z',
    is_current: false,
    can_close: true,
    ...extra,
  });

  let security: jasmine.SpyObj<StoreSecurityService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;

  function create<T>(component: Type<T>): T {
    TestBed.configureTestingModule({
      imports: [component],
      providers: [
        { provide: StoreSecurityService, useValue: security },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        {
          provide: StoreSettingsFacade,
          useValue: { timezone: () => 'America/Bogota' },
        },
      ],
    }).overrideComponent(component, { set: { template: '', imports: [] } });
    return TestBed.createComponent(component).componentInstance;
  }

  beforeEach(() => {
    security = jasmine.createSpyObj<StoreSecurityService>('security', [
      'sessions',
      'accessAttempts',
      'audit',
      'people',
      'closeSession',
      'closeUserSessions',
      'closeOtherSessions',
    ]);
    security.sessions.and.returnValue(
      of({ data: [row()], meta: { total: 1, may_close: true } }),
    );
    security.accessAttempts.and.returnValue(
      of({
        data: [],
        meta: { total: 0, lock_rule: { max_attempts: 5, lock_minutes: 30 } },
      }),
    );
    security.audit.and.returnValue(of({ data: [], meta: { total: 45 } }));
    security.people.and.returnValue(of([{ id: 3, name: 'Laura Gómez' }]));
    dialog = jasmine.createSpyObj<DialogService>('dialog', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('toast', ['success', 'error', 'info', 'warning']);
  });

  it('cancelar la confirmación no cierra nada', async () => {
    dialog.confirm.and.resolveTo(false);
    const page = create(SecuritySessionsComponent);
    await page.closeOne(row());
    expect(security.closeSession).not.toHaveBeenCalled();
  });

  it('cierra una sesión y vuelve a pedir la lista', async () => {
    dialog.confirm.and.resolveTo(true);
    security.closeSession.and.returnValue(of({ closed: 1, skipped: 0 }));
    const page = create(SecuritySessionsComponent);
    await page.closeOne(row());
    expect(security.closeSession).toHaveBeenCalledOnceWith(12);
    expect(security.sessions).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalledOnceWith('1 sesión cerrada');
  });

  it('cierra todas las de la persona', async () => {
    dialog.confirm.and.resolveTo(true);
    security.closeUserSessions.and.returnValue(of({ closed: 2, skipped: 0 }));
    const page = create(SecuritySessionsComponent);
    await page.closePerson(row());
    expect(security.closeUserSessions).toHaveBeenCalledOnceWith(3);
  });

  it('avisa si quedaron abiertas las de un rol superior', async () => {
    dialog.confirm.and.resolveTo(true);
    security.closeOtherSessions.and.returnValue(of({ closed: 2, skipped: 1 }));
    const page = create(SecuritySessionsComponent);
    await page.closeOthers();
    expect(toast.success).toHaveBeenCalledOnceWith(
      '2 sesiones cerradas. Sigue abierta 1 de alguien con un rol superior al tuyo.',
    );
  });

  it('dice cuántas inteligencias artificiales se desconectaron', async () => {
    dialog.confirm.and.resolveTo(true);
    const page = create(SecuritySessionsComponent);
    security.closeOtherSessions.and.returnValue(of({ closed: 0, skipped: 0, disconnected: 1 }));
    await page.closeOthers();
    expect(toast.success).toHaveBeenCalledWith('1 inteligencia artificial desconectada');
    security.closeOtherSessions.and.returnValue(of({ closed: 1, skipped: 0, disconnected: 2 }));
    await page.closeOthers();
    expect(toast.success).toHaveBeenCalledWith(
      '1 sesión cerrada y 2 inteligencias artificiales desconectadas',
    );
  });

  it('avisa si sigue conectada la inteligencia artificial de un rol superior', async () => {
    dialog.confirm.and.resolveTo(true);
    const page = create(SecuritySessionsComponent);
    security.closeOtherSessions.and.returnValue(
      of({ closed: 0, skipped: 0, disconnected: 0, still_connected: 1 }),
    );
    await page.closeOthers();
    expect(toast.warning).toHaveBeenCalledWith(
      'No se cerró nada. Sigue conectada la inteligencia artificial de 1 persona con un rol superior al tuyo.',
    );
    security.closeOtherSessions.and.returnValue(
      of({ closed: 2, skipped: 1, disconnected: 0, still_connected: 2 }),
    );
    await page.closeOthers();
    expect(toast.warning).toHaveBeenCalledWith(
      '2 sesiones cerradas. Sigue abierta 1 de alguien con un rol superior al tuyo. Siguen conectadas las inteligencias artificiales de 2 personas con un rol superior al tuyo.',
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('si no había nada que cerrar, lo dice y no sale en verde', async () => {
    dialog.confirm.and.resolveTo(true);
    security.closeOtherSessions.and.returnValue(
      of({ closed: 0, skipped: 0, disconnected: 0, still_connected: 0 }),
    );
    const page = create(SecuritySessionsComponent);
    await page.closeOthers();
    expect(toast.info).toHaveBeenCalledOnceWith('No había nada más que cerrar');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('las acciones salen solo donde el servidor deja cerrar', () => {
    const page = create(SecuritySessionsComponent);
    for (const action of page.actions) {
      expect(action.show?.(row())).toBeTrue();
      expect(action.show?.(row({ can_close: false }))).toBeFalse();
    }
  });

  it('sin permiso lo dice, no muestra una lista vacía', () => {
    security.sessions.and.returnValue(throwError(() => ({ status: 403 })));
    const page = create(SecuritySessionsComponent);
    expect(page.error()).toBe('No tienes permiso para ver esta información.');
    expect(page.mayClose()).toBeFalse();
  });

  it('muestra la regla de bloqueo que manda el servidor', () => {
    const page = create(SecurityAccessComponent);
    expect(page.meta().lock_rule).toEqual({ max_attempts: 5, lock_minutes: 30 });
  });

  it('filtrar la auditoría vuelve a la primera página con persona, acción y fechas', () => {
    const page = create(SecurityAuditComponent);
    page.onPageChange(3);
    page.onFilterChange({
      user_id: '3',
      action: 'UPDATE',
      date_from: '2026-12-01',
      date_to: null,
    });
    expect(security.audit.calls.mostRecent().args[0]).toEqual({
      page: 1,
      limit: 20,
      user_id: '3',
      action: 'UPDATE',
      date_from: '2026-12-01',
      date_to: undefined,
    });
  });

  it('no ofrece filtrar por acciones que no se guardan con la tienda', () => {
    const page = create(SecurityAuditComponent);
    const values = page
      .filterConfigs()
      .find(({ key }) => key === 'action')
      ?.options?.map(({ value }) => value);
    expect(values).toContain('SESSION_CLOSED');
    for (const action of ['LOGOUT', 'PASSWORD_CHANGE', 'PERMISSION_CHANGE']) {
      expect(values).not.toContain(action);
    }
  });

  it('las acciones de la inteligencia artificial se leen en palabras', () => {
    expect(auditActionLabel('MCP_CHANGE_APPROVED')).toBe(
      'Aprobó un cambio de su inteligencia artificial',
    );
    expect(auditActionLabel('MCP_CONNECTION_CREATED')).toBe(
      'Conectó una inteligencia artificial',
    );
  });

  it('sin lugar conocido muestra la IP', () => {
    expect(placeText({ location: null, ip_address: '1.1.1.1' })).toBe(
      'IP 1.1.1.1',
    );
    expect(placeText({ location: 'Medellín', ip_address: '1.1.1.1' })).toBe(
      'Medellín',
    );
    expect(placeText({ location: null, ip_address: null })).toBe('—');
  });

  it('la tarjeta del celular muestra la IP cuando no se conoce el lugar', () => {
    security.accessAttempts.and.returnValue(
      of({
        data: [
          {
            id: 1,
            user_name: 'Laura Gómez',
            action: 'LOGIN',
            device: 'Chrome · Android',
            location: null,
            ip_address: '190.2.2.2',
            created_at: '2026-12-23T10:00:00Z',
          },
        ],
        meta: { total: 1 },
      }),
    );
    for (const [component, ip] of [
      [SecuritySessionsComponent, 'IP 181.1.1.1'],
      [SecurityAccessComponent, 'IP 190.2.2.2'],
    ] as const) {
      const page = create<SecuritySessionsComponent | SecurityAccessComponent>(
        component,
      );
      const card = TestBed.createComponent(ItemListComponent);
      card.componentRef.setInput('data', page.rows());
      card.componentRef.setInput('cardConfig', page.cardConfig);
      card.detectChanges();
      expect(card.nativeElement.textContent).toContain(ip);
      TestBed.resetTestingModule();
    }
  });

  it('la última actividad reciente se dice en minutos', () => {
    const page = create(SecuritySessionsComponent);
    const activity = page.columns.find(({ key }) => key === 'last_activity');
    const ago = (minutes: number): string | undefined =>
      activity?.transform?.(
        new Date(Date.now() - minutes * 60_000 - 1_000).toISOString(),
      );
    expect(ago(1)).toBe('Ahora');
    expect(ago(4)).toBe('Hace 4 min');
    expect(ago(90)).not.toContain('min');
  });

  it('nombra lo auditado en español, sin códigos ni llaves internas', () => {
    const entry: AuditEntry = {
      id: 1,
      user_name: 'Laura',
      action: 'UPDATE',
      resource: 'products',
      has_resource: true,
      order_number: null,
      detail: null,
      ip_address: null,
      created_at: '',
    };
    expect(auditSubject(entry)).toBe('Productos');
    expect(auditSubject({ ...entry, detail: 'Pedro' })).toBe('Pedro');
    expect(
      auditSubject({
        ...entry,
        resource: 'payments',
        order_number: 'POS-2026-0674',
      }),
    ).toBe('Orden POS-2026-0674');
    expect(auditSubject({ ...entry, resource: 'new_table' })).toBe('Otro');
    expect(
      auditSubject({ ...entry, resource: 'bulk_inventory_session:ab-1' }),
    ).toBe('Ajustes de inventario');
  });

  it('un cobro se lee en español y un código desconocido queda neutro', () => {
    const label = (action: string, has_resource = true): string =>
      auditActionLabel(action, { has_resource });
    expect(label('payment.succeeded')).toBe('Cobró una venta');
    expect(label('payment.succeeded', false)).toBe('Guardó una venta sin cobro');
    expect(label('payment.pending')).toBe('Dejó una venta por cobrar');
    expect(label('PO_CREATED')).toBe('Creó');
    expect(label('some.new_code')).toBe('Otra acción');
  });

  it('el editor de módulos no ofrece Apariencia y conserva su valor', () => {
    const editor = TestBed.createComponent(PanelUiModulesEditorComponent);
    editor.componentRef.setInput('appType', 'STORE_ADMIN');
    editor.componentRef.setInput('value', { settings_appearance: false });
    editor.detectChanges();
    const card = (key: string) =>
      (editor.nativeElement as HTMLElement).querySelector(`[data-testid="panel-card-${key}"]`);
    card('settings')!.querySelector<HTMLButtonElement>('button.main')!.click();
    editor.detectChanges();
    expect(card('settings-settings_security')).not.toBeNull();
    expect(card('settings-settings_appearance')).toBeNull();

    let emitted: Record<string, boolean> = {};
    editor.componentInstance.valueChange.subscribe((v) => (emitted = v));
    card('settings-settings_security')!.querySelector<HTMLButtonElement>('app-toggle button')!.click();
    expect(emitted['settings_security']).toBeFalse();
    expect(emitted['settings_appearance']).toBeFalse();
  });
});
