import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import type { AiPoolStatusView } from '../../../../../../core/services/subscription-access.service';
import {
  aiPool,
  aiWindow,
} from '../../../../../../shared/components/ai-usage/ai-usage.fixtures';
import { VexChatStore } from '../../state/vex-chat.store';
import { VexUsageBarComponent } from './vex-usage-bar.component';

describe('QUI-1476 · barrita de uso en Vex', () => {
  const pool = signal<AiPoolStatusView | null>(null);
  const typing = signal(false);
  const canManagePlan = signal(true);
  const status = {
    pool,
    canManagePlan,
    loaded: () => true,
    failed: () => false,
    ensure: jasmine.createSpy('ensure').and.resolveTo(),
    refresh: jasmine.createSpy('refresh').and.resolveTo(),
  };
  let fixture: ComponentFixture<VexUsageBarComponent>;
  const bar = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-testid="vex-usage-bar"]');
  const text = () => bar()?.textContent?.trim().replace(/\s+/g, ' ');

  beforeEach(async () => {
    pool.set(aiPool([aiWindow('window', 38), aiWindow('week', 42), aiWindow('month', 31)]));
    typing.set(false);
    canManagePlan.set(true);
    status.refresh.calls.reset();
    TestBed.configureTestingModule({
      imports: [VexUsageBarComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AiUsageStatusService, useValue: status },
        { provide: VexChatStore, useValue: { is_agent_typing: typing } },
      ],
    });
    fixture = TestBed.createComponent(VexUsageBarComponent);
    await fixture.whenStable();
  });

  it('en calma solo dice el porcentaje de las 5 horas', () => {
    expect(text()).toBe('38 %');
    expect(bar()!.getAttribute('aria-label')).toContain('5 horas: 38 %');
    expect(bar()!.getAttribute('aria-label')).toContain('se renueva');
  });

  it('cerca del tope cambia de color y dice cuándo se renueva', async () => {
    pool.set(aiPool([aiWindow('window', 91, 'warning')], { level: 'warning' }));
    await fixture.whenStable();
    expect(text()).toMatch(/^91 % · se renueva 4:20/);
    expect(bar()!.querySelector('.fill--warning')).not.toBeNull();
    // En celular comparte renglón con el estado de Vex: queda solo la hora.
    const words = bar()!.querySelector('[data-testid="vex-usage-bar-words"]')!;
    expect(words.textContent!.trim()).toBe('se renueva');
    expect(words.className).toBe('hidden sm:inline');
  });

  it('si la que para la IA es la semana, la nombra', async () => {
    pool.set(
      aiPool([aiWindow('window', 5), aiWindow('week', 100, 'paused', '2100-01-01T09:00:00')], {
        level: 'paused',
      }),
    );
    await fixture.whenStable();
    expect(text()).toBe('Semana 100 % · se renueva vie.');
    expect(bar()!.querySelector('.fill--paused')).not.toBeNull();
  });

  it('con recarga no parece en pausa', async () => {
    pool.set(aiPool([aiWindow('window', 100, 'paused')], { level: 'paused', source: 'topup' }));
    await fixture.whenStable();
    expect(text()).toBe('100 % · con tu recarga');
    expect(bar()!.querySelector('.fill--paused')).toBeNull();

    // Quien no administra el plan no lee nada de recargas.
    canManagePlan.set(false);
    await fixture.whenStable();
    expect(text()).toMatch(/^100 % · se renueva/);
    expect(bar()!.getAttribute('aria-label')).not.toContain('recarga');
  });

  it('abierta mucho rato vuelve a leer cada 6 horas, aunque una lectura no traiga nada nuevo', async () => {
    const six_hours = 6 * 60 * 60_000;
    jasmine.clock().install();
    try {
      jasmine.clock().mockDate(new Date('2026-12-28T12:00:00'));
      pool.set(aiPool([aiWindow('window', 5), aiWindow('week', 100, 'paused', '2026-12-31T09:00:00')]));
      TestBed.tick();
      jasmine.clock().tick(six_hours - 1);
      expect(status.refresh).not.toHaveBeenCalled();
      jasmine.clock().tick(1);
      expect(status.refresh).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 5; i++) await Promise.resolve();
      TestBed.tick();
      jasmine.clock().tick(six_hours);
      expect(status.refresh).toHaveBeenCalledTimes(2);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('sin IA en el plan no dibuja nada', async () => {
    pool.set(null);
    await fixture.whenStable();
    expect(bar()).toBeNull();
  });

  it('al tocarla muestra 5 horas, semana y mes, con el enlace al detalle', async () => {
    bar()!.click();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(Array.from(el.querySelectorAll('[data-window]')).map((w) => w.getAttribute('data-window'))).toEqual([
      'window',
      'week',
      'month',
    ]);
    expect(el.querySelector('a')!.getAttribute('href')).toBe('/admin/ai-usage');
  });

  it('vuelve a leer cuando Vex termina de responder', async () => {
    typing.set(true);
    await fixture.whenStable();
    expect(status.refresh).not.toHaveBeenCalled();
    typing.set(false);
    await fixture.whenStable();
    expect(status.refresh).toHaveBeenCalledTimes(1);
  });
});
