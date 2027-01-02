import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { DialogService, ToastService } from '../../../../../shared/components';
import { McpCreateModalComponent } from './mcp-create-modal.component';
import { McpModeModalComponent } from './mcp-mode-modal.component';
import { McpPanelComponent } from './mcp-panel.component';
import { type McpConnection, McpService, type McpSettings } from './mcp.service';

const SECRET = 'vdx_mcp_solo_una_vez';
const CONNECTION: McpConnection = {
  id: 1,
  name: 'Claude de Laura',
  prefix: 'vdx_mcp_abc',
  status: 'active',
  personal_data: false,
  can_propose: false,
  is_mine: true,
  user_name: 'Laura Gómez',
  last_used_at: null,
  last_used_ip: null,
  expires_at: '2027-03-25T12:00:00.000Z',
};

/**
 * QUI-1385 · Como dueño, quiero conectar mi tienda a una inteligencia
 * artificial, ver qué está conectado y desconectarlo.
 */
describe('Conectores › Inteligencia artificial (MCP)', () => {
  let api: jasmine.SpyObj<McpService>;
  let dialog: jasmine.SpyObj<DialogService>;

  async function mount(
    settings: Partial<McpSettings> = {},
    connections: McpConnection[] = [CONNECTION],
  ): Promise<ComponentFixture<McpPanelComponent>> {
    const all: McpSettings = {
      platform_enabled: true,
      enabled: true,
      blocked: false,
      can_manage: true,
      changes_enabled: false,
      consent: { version: '2026-12-25', text: 'Autorizo' },
      ...settings,
    };
    api = jasmine.createSpyObj<McpService>('McpService', [
      'settings', 'setEnabled', 'guide', 'connections', 'create', 'setMode', 'disconnect', 'activity',
    ]);
    api.settings.and.returnValue(of(all));
    api.setEnabled.and.callFake((enabled) => of({ ...all, enabled }));
    api.connections.and.returnValue(of(connections));
    api.guide.and.returnValue(
      of({
        programs: [{ id: 'claude', name: 'Claude', steps: [{ text: 'Pega la dirección', copy: 'https://x/api/mcp' }] }],
        tips: ['No compartas la llave'],
      }),
    );
    api.create.and.returnValue(of({ ...CONNECTION, secret: SECRET }));
    api.setMode.and.callFake((_id, can_propose) => of({ ...CONNECTION, can_propose }));
    api.disconnect.and.returnValue(of({}));
    api.activity.and.returnValue(
      of({ rows: [{ id: 1, title: 'Reporte de ventas', outcome: 'ok', change_status: null, created_at: '2026-12-25T12:00:00Z' }], total: 1 }),
    );
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      imports: [McpPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: McpService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: CurrencyFormatService, useValue: { currencyFormatStyle: () => 'comma_dot', currencyDecimals: () => 2 } },
      ],
    });
    const fixture = TestBed.createComponent(McpPanelComponent);
    await fixture.whenStable();
    return fixture;
  }

  const text = (f: ComponentFixture<unknown>) => (f.nativeElement as HTMLElement).textContent ?? '';

  it('encendida: conexiones, persona y guía', async () => {
    const f = await mount();
    expect(text(f)).toContain('Claude de Laura');
    expect(text(f)).toContain('Laura Gómez');
    expect(text(f)).toContain('Cómo conectarse');
    expect(f.componentInstance.connection()).toBe('connected');
  });

  it('quien no administra no ve el interruptor ni la columna de persona', async () => {
    const f = await mount({ can_manage: false });
    expect((f.nativeElement as HTMLElement).querySelector('app-toggle')).toBeNull();
    expect(text(f)).not.toContain('Laura Gómez');
  });

  for (const [name, settings] of [
    ['apagada en la tienda', { enabled: false }],
    ['sin habilitar en Vendix', { platform_enabled: false }],
    ['bloqueada por Vendix', { blocked: true }],
  ] as const) {
    it(`${name}: no se conecta ni se pide la guía, pero sí se ve lo que hay`, async () => {
      const f = await mount(settings);
      expect(text(f)).not.toContain('Conectar\n');
      expect(api.guide).not.toHaveBeenCalled();
      expect(text(f)).toContain('Claude de Laura');
      expect(f.componentInstance.connection()).toBe('disconnected');
    });
  }

  it('la llave se ve una vez y no queda en memoria al cerrar', async () => {
    const f = await mount();
    f.componentInstance.onCreated({ ...CONNECTION, secret: SECRET });
    await f.whenStable();
    expect(document.body.textContent).toContain(SECRET);
    const close = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Ya la guardé'));
    close?.click();
    await f.whenStable();
    expect(f.componentInstance.secret()).toBe('');
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('si no se pudo encender, el interruptor vuelve a su lugar', async () => {
    const f = await mount({ enabled: false });
    api.setEnabled.and.returnValue(throwError(() => new Error('red')));
    f.componentInstance.turn(true);
    expect(f.componentInstance.settings()?.enabled).toBeFalse();
  });

  it('desconectar pregunta antes', async () => {
    const f = await mount();
    dialog.confirm.and.resolveTo(false);
    await f.componentInstance.disconnect(CONNECTION);
    expect(api.disconnect).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await f.componentInstance.disconnect(CONNECTION);
    expect(api.disconnect).toHaveBeenCalledOnceWith(1);
    expect(api.connections).toHaveBeenCalledTimes(2);
  });

  it('la actividad dice qué consultó', async () => {
    const f = await mount();
    f.componentInstance.viewing.set(CONNECTION);
    await f.whenStable();
    expect(api.activity).toHaveBeenCalledOnceWith(1, 1, 20);
    expect(document.body.textContent).toContain('Reporte de ventas');
  });

  it('un cambio propuesto dice cómo quedó, no «Respondida»', async () => {
    const f = await mount();
    const row = { title: 'Propuso: Cambia el precio', outcome: 'ok', created_at: '2026-12-25T12:00:00Z' } as const;
    api.activity.and.returnValue(
      of({
        rows: [
          { ...row, id: 1, change_status: 'cancelled' },
          { ...row, id: 2, change_status: 'applied' },
          { ...row, id: 3, outcome: 'denied', change_status: null },
        ],
        total: 3,
      }),
    );
    f.componentInstance.viewing.set({ ...CONNECTION, is_mine: false, user_name: 'Pedro' });
    await f.whenStable();
    const labels = [...document.querySelectorAll('[data-testid="mcp-activity"] app-badge')].map((b) =>
      b.textContent?.trim(),
    );
    expect(labels).toEqual(['Descartado', 'Aplicado', 'No permitida']);
  });

  it('crear exige nombre, contraseña y aceptación; nace sin datos personales y por 90 días', async () => {
    const panel = await mount();
    panel.componentInstance.createOpen.set(true);
    await panel.whenStable();
    const f = TestBed.createComponent(McpCreateModalComponent);
    f.componentRef.setInput('consent', { version: '2026-12-25', text: 'Autorizo' });
    const modal = f.componentInstance;
    modal.isOpen.set(true);
    await f.whenStable();
    modal.name.set(' Claude ');
    modal.password.set('clave');
    modal.submit();
    expect(api.create).not.toHaveBeenCalled();
    modal.accepted.set(true);
    modal.submit();
    expect(api.create).toHaveBeenCalledOnceWith({
      name: 'Claude',
      personal_data: false,
      can_propose: false,
      expires_in_days: 90,
      password: 'clave',
      consent_version: '2026-12-25',
    });
    await f.whenStable();
    expect(modal.password()).toBe('');
  });

  it('proponer cambios: solo si la tienda lo permite, y nace sin marcar', async () => {
    await mount();
    const f = TestBed.createComponent(McpCreateModalComponent);
    f.componentRef.setInput('consent', { version: '2026-12-25', text: 'Autorizo' });
    const modal = f.componentInstance;
    const offered = () => document.body.textContent?.includes('También proponer cambios');
    modal.isOpen.set(true);
    await f.whenStable();
    expect(offered()).toBeFalse();
    f.componentRef.setInput('changesEnabled', true);
    await f.whenStable();
    expect(offered()).toBeTrue();
    expect(modal.canPropose()).toBeFalse();
    modal.canPropose.set(true);
    modal.name.set('Claude');
    modal.password.set('clave');
    modal.accepted.set(true);
    modal.submit();
    expect(api.create).toHaveBeenCalledOnceWith(jasmine.objectContaining({ can_propose: true }));
  });

  it('la lista de cambios se abre desde aquí y dice qué permite cada conexión', async () => {
    const f = await mount({ changes_enabled: true, can_manage: false }, [{ ...CONNECTION, can_propose: true }]);
    expect(text(f)).toContain('Cambios por aprobar');
    expect(text(f)).toContain('Consultar y proponer cambios');
    const go = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    f.componentInstance.openChanges();
    expect(go).toHaveBeenCalledOnceWith('/admin/integrations/mcp/cambios');
  });

  it('con los cambios apagados, quien no administra no ve esa lista', async () => {
    const f = await mount({ can_manage: false });
    expect(text(f)).not.toContain('Cambios por aprobar');
  });

  describe('cambiar el modo (QUI-1550)', () => {
    async function open(connection: McpConnection, changesEnabled = true) {
      await mount();
      const f = TestBed.createComponent(McpModeModalComponent);
      f.componentRef.setInput('changesEnabled', changesEnabled);
      f.componentInstance.connection.set(connection);
      await f.whenStable();
      return f;
    }
    const option = () => document.querySelector<HTMLInputElement>('[data-testid="mcp-mode-propose"]');

    it('se ofrece en las activas propias; en las ajenas, solo para bajarlas', async () => {
      const f = await mount();
      const show = f.componentInstance.actions.find(({ label }) => label === 'Cambiar modo')?.show;
      expect(show?.(CONNECTION)).toBeTrue();
      expect(show?.({ ...CONNECTION, status: 'revoked' })).toBeFalse();
      expect(show?.({ ...CONNECTION, is_mine: false })).toBeFalse();
      expect(show?.({ ...CONNECTION, is_mine: false, can_propose: true })).toBeTrue();
    });

    it('para proponer pide la contraseña, y no queda en memoria', async () => {
      const f = await open(CONNECTION);
      const modal = f.componentInstance;
      modal.submit();
      modal.canPropose.set(true);
      modal.submit();
      expect(api.setMode).not.toHaveBeenCalled();
      modal.password.set('clave');
      modal.submit();
      expect(api.setMode).toHaveBeenCalledOnceWith(1, true, 'clave');
      await f.whenStable();
      expect(modal.connection()).toBeNull();
      expect(modal.password()).toBe('');
    });

    it('volver a solo consultar no pide contraseña', async () => {
      const f = await open({ ...CONNECTION, can_propose: true }, false);
      f.componentInstance.canPropose.set(false);
      f.componentInstance.submit();
      expect(api.setMode).toHaveBeenCalledOnceWith(1, false, undefined);
    });

    it('con los cambios apagados en la tienda dice dónde se encienden', async () => {
      await open(CONNECTION, false);
      expect(option()?.disabled).toBeTrue();
      expect(document.body.textContent).toContain('los enciende en «Cambios por aprobar»');
    });

    it('un error se muestra y deja el modal abierto', async () => {
      const f = await open(CONNECTION);
      api.setMode.and.returnValue(throwError(() => new Error('red')));
      f.componentInstance.canPropose.set(true);
      f.componentInstance.password.set('mala');
      f.componentInstance.submit();
      await f.whenStable();
      expect(f.componentInstance.connection()).not.toBeNull();
      expect(document.querySelector('app-mcp-mode-modal [role="alert"], [role="alert"]')).not.toBeNull();
    });
  });
});
