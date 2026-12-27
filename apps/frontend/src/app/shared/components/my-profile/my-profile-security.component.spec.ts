import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';

import { AuthService, OwnSession } from '../../../core/services/auth.service';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { DialogService } from '../dialog/dialog.service';
import { ToastService } from '../toast/toast.service';
import { MyProfileSecurityComponent, lastSeen } from './my-profile-security.component';

const session = (id: number, more: Partial<OwnSession> = {}): OwnSession => ({
  id,
  deviceName: `Chrome · Equipo ${id}`,
  device: { type: 'Desktop' },
  lastUsed: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
  created_at: null,
  isCurrentSession: false,
  ...more,
});

describe('QUI-1394 · «Seguridad» de Mi perfil', () => {
  let fixture: ComponentFixture<MyProfileSecurityComponent>;
  const auth = { getOwnSessions: jasmine.createSpy(), closeOwnSession: jasmine.createSpy(), changePassword: jasmine.createSpy() };
  const confirm = jasmine.createSpy();
  const toast = { success: jasmine.createSpy(), error: jasmine.createSpy() };

  async function render(sessions: Observable<OwnSession[]>): Promise<HTMLElement> {
    auth.getOwnSessions.and.returnValue(sessions);
    TestBed.configureTestingModule({
      imports: [MyProfileSecurityComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthService, useValue: auth },
        { provide: DialogService, useValue: { confirm } },
        { provide: ToastService, useValue: toast },
      ],
    });
    fixture = TestBed.createComponent(MyProfileSecurityComponent);
    await fixture.whenStable();
    return fixture.nativeElement;
  }

  const rows = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLElement>('[data-testid="own-session"]'));
  const button = (host: Element, text: string) =>
    Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === text)!;

  beforeEach(() => {
    [auth.getOwnSessions, auth.closeOwnSession, auth.changePassword, confirm, toast.success, toast.error].forEach((spy) =>
      spy.calls.reset(),
    );
    confirm.and.resolveTo(true);
  });

  it('la sesión de este equipo va primero, marcada y sin botón de cerrar', async () => {
    const host = await render(of([session(1), session(2, { isCurrentSession: true })]));
    expect(rows(host).length).toBe(2);
    expect(rows(host)[0].textContent).toContain('Esta sesión');
    expect(rows(host)[0].querySelector('button')).toBeNull();
    expect(rows(host)[1].textContent).toContain('Hace 3 h');
  });

  it('cierra una sesión tras confirmar y la quita de la lista', async () => {
    auth.closeOwnSession.and.returnValue(of(undefined));
    const host = await render(of([session(1), session(2)]));
    button(rows(host)[0], 'Cerrar').click();
    await fixture.whenStable();
    expect(auth.closeOwnSession).toHaveBeenCalledOnceWith(1);
    expect(rows(host).length).toBe(1);
    expect(rows(host)[0].textContent).toContain('Equipo 2');
  });

  it('si no se pudo cerrar lo dice y la sesión sigue en la lista', async () => {
    auth.closeOwnSession.and.returnValue(throwError(() => new Error('x')));
    const host = await render(of([session(1)]));
    button(rows(host)[0], 'Cerrar').click();
    await fixture.whenStable();
    expect(toast.error).toHaveBeenCalled();
    expect(rows(host).length).toBe(1);
  });

  it('con muchas sesiones muestra cinco y deja ver el resto', async () => {
    const host = await render(of([1, 2, 3, 4, 5, 6, 7].map((id) => session(id))));
    expect(rows(host).length).toBe(5);
    button(host, 'Ver los 7').click();
    await fixture.whenStable();
    expect(rows(host).length).toBe(7);
  });

  it('una contraseña actual equivocada (HTTP 200 con success:false) no se da por cambiada', async () => {
    auth.changePassword.and.returnValue(of({ success: false, message: 'x' }));
    const host = await render(of([]));
    button(host, 'Cambiar contraseña').click();
    await fixture.whenStable();
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeFalse();
    const form = (fixture.componentInstance as unknown as { form: { setValue(v: object): void } }).form;
    form.setValue({ current_password: 'mala', new_password: 'Nueva#Clave2026', confirm_password: 'Nueva#Clave2026' });
    expect(fixture.componentInstance.hasUnsavedChanges()).toBeTrue();
    host.querySelector('form')!.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    expect(auth.changePassword).toHaveBeenCalledOnceWith('mala', 'Nueva#Clave2026');
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();

    auth.changePassword.and.returnValue(of({ success: true }));
    host.querySelector('form')!.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    expect(toast.success).toHaveBeenCalledWith('Contraseña actualizada');
    expect(host.querySelector('form')).toBeNull();
    // The server closed them all, this one included.
    expect(host.textContent).toContain('tendrán que volver a entrar con la contraseña nueva, también este');
    expect(host.textContent).not.toContain('No hay otras sesiones abiertas');
  });

  it('dice hace cuánto se usó cada una', () => {
    const now = Date.parse('2026-12-25T12:00:00Z');
    const at = (lastUsed: string) => lastSeen(session(1, { lastUsed }), now);
    expect(at('2026-12-25T11:59:10Z')).toBe('Ahora');
    expect(at('2026-12-25T11:40:00Z')).toBe('Hace 20 min');
    expect(at('2026-12-25T07:00:00Z')).toBe('Hace 5 h');
    expect(at('2026-12-20T12:00:00Z')).toContain('2026');
    expect(lastSeen(session(1, { lastUsed: null }), now)).toBe('');
  });
});
