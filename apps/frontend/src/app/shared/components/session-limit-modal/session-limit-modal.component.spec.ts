import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';

import { SessionLimitModalComponent } from './session-limit-modal.component';
import { readOwnerSessionPrompt } from '../../../core/utils/session-limit';

/**
 * QUI-1093 — aviso al owner con la lista de sesiones activas (usuario, equipo,
 * última actividad) para elegir cuál cerrar y entrar.
 */
describe('SessionLimitModalComponent (QUI-1093)', () => {
  const sessions = [
    {
      id: 5,
      user_id: 2,
      user_name: 'Ana Caja',
      user_email: 'ana@tienda.co',
      device: 'Chrome · Windows',
      ip_address: '10.0.0.1',
      last_activity: new Date().toISOString(),
    },
    {
      id: 6,
      user_id: 3,
      user_name: 'Luis Bodega',
      user_email: null,
      device: 'Safari · iOS',
      ip_address: null,
      last_activity: null,
    },
  ];

  function render(sessionsToClose = 1) {
    TestBed.configureTestingModule({
      imports: [SessionLimitModalComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(SessionLimitModalComponent);
    fixture.componentRef.setInput(
      'message',
      'Ya hay 2 sesiones activas y el límite de tu plan es 2. ¿Quieres cerrar una para entrar?',
    );
    fixture.componentRef.setInput('sessions', sessions);
    fixture.componentRef.setInput('sessionsToClose', sessionsToClose);
    fixture.detectChanges();
    return fixture;
  }

  it('muestra cada sesión con usuario, equipo y última actividad', async () => {
    const fixture = render();
    await fixture.whenStable();
    const text = (document.body.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('Ya hay 2 sesiones activas y el límite de tu plan es 2');
    expect(text).toContain('Ana Caja');
    expect(text).toContain('Chrome · Windows');
    expect(text).toContain('Última actividad: hace un momento');
    expect(text).toContain('Luis Bodega');
    expect(text).toContain('Última actividad: sin registro');
    fixture.destroy();
  });

  it('confirma con la sesión elegida y no deja elegir más de las necesarias', () => {
    const fixture = render(1);
    const component = fixture.componentInstance;
    const confirmed: number[][] = [];
    component.confirm.subscribe((ids) => confirmed.push(ids));

    expect(component.canConfirm()).toBeFalse();
    component.toggle(5);
    component.toggle(6);
    expect(component.isSelected(5)).toBeTrue();
    expect(component.isSelected(6)).toBeFalse();

    component.onConfirm();
    expect(confirmed).toEqual([[5]]);
    expect(component.isOpen()).toBeFalse();
    fixture.destroy();
  });

  it('cerrar sin confirmar emite cancelar', () => {
    const fixture = render(1);
    const component = fixture.componentInstance;
    let cancelled = false;
    component.cancel.subscribe(() => (cancelled = true));
    component.onClosed();
    expect(cancelled).toBeTrue();
    fixture.destroy();
  });

  it('lee el aviso del owner desde el error del backend', () => {
    const prompt = readOwnerSessionPrompt({
      error: {
        error_code: 'AUTH_SESSION_LIMIT_OWNER_001',
        message: 'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
        details: { limit: 1, sessions_to_close: 1, sessions: [sessions[0]] },
      },
    });
    expect(prompt).toEqual({
      message: 'Ya hay una sesión activa y el límite de tu plan es 1. ¿Quieres cerrarla para entrar?',
      limit: 1,
      sessionsToClose: 1,
      sessions: [sessions[0]],
    });
    expect(
      readOwnerSessionPrompt({ error: { error_code: 'AUTH_SESSION_LIMIT_001' } }),
    ).toBeNull();
  });
});
