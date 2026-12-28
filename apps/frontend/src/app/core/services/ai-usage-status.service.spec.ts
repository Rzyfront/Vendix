import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { aiPool, aiWindow } from '../../shared/components/ai-usage/ai-usage.fixtures';
import { AuthFacade } from '../store/auth/auth.facade';
import { AiUsageStatusService } from './ai-usage-status.service';
import { AiUsageReport, SubscriptionAccessService } from './subscription-access.service';

describe('QUI-1476 · AiUsageStatusService', () => {
  const later = () => new Date(Date.now() + 3_600_000).toISOString();
  const store = signal<{ id: number } | null>({ id: 1 });
  let read: jasmine.Spy<() => Promise<AiUsageReport>>;
  let service: AiUsageStatusService;

  const report = (percent: number, resets_at = later()): AiUsageReport => ({
    periodStart: '2026-12-01T00:00:00.000Z',
    consumption: null,
    ai_pool: aiPool([aiWindow('window', percent, 'ok', resets_at)]),
  });

  beforeEach(() => {
    store.set({ id: 1 });
    read = jasmine.createSpy('getAiUsageReport').and.resolveTo(report(38));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: SubscriptionAccessService, useValue: { getAiUsageReport: read } },
        {
          provide: AuthFacade,
          useValue: { userStore: store, isOwner: () => false, hasAnyRole: () => false },
        },
      ],
    });
    service = TestBed.inject(AiUsageStatusService);
  });

  it('lee una sola vez aunque la pidan varios a la vez o seguido', async () => {
    await Promise.all([service.ensure(), service.ensure()]);
    await service.ensure();
    expect(read).toHaveBeenCalledTimes(1);
    expect(service.pool()?.windows[0].percent).toBe(38);
  });

  it('vuelve a leer si una ventana ya se renovó', async () => {
    read.and.resolveTo(report(100, new Date(Date.now() - 1000).toISOString()));
    await service.ensure();
    await service.ensure();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('si la lectura falla conserva lo último; sin nada, lo dice', async () => {
    read.and.resolveTo({ periodStart: null, consumption: null });
    await service.refresh();
    expect(service.failed()).toBeTrue();
    expect(service.loaded()).toBeFalse();

    read.and.resolveTo(report(38));
    await service.refresh();
    expect(service.failed()).toBeFalse();
    read.and.resolveTo({ periodStart: null, consumption: null });
    await service.refresh();
    expect(service.failed()).toBeFalse();
    expect(service.pool()?.windows[0].percent).toBe(38);
  });

  it('si el servidor no pudo leer la IA, no dice que el plan no la incluye', async () => {
    const unread: AiUsageReport = { periodStart: '2026-12-01T00:00:00.000Z', consumption: null, ai_pool_unread: true };
    read.and.resolveTo(unread);
    await service.refresh();
    expect(service.loaded()).toBeFalse();
    expect(service.failed()).toBeTrue();

    read.and.resolveTo(report(38));
    await service.refresh();
    read.and.resolveTo(unread);
    await service.refresh();
    expect(service.pool()?.windows[0].percent).toBe(38);
  });

  it('una tienda sin suscripción no es una lectura fallida', async () => {
    read.and.resolveTo({ periodStart: '2026-12-01T00:00:00.000Z', consumption: null });
    await service.refresh();
    expect(service.loaded()).toBeTrue();
    expect(service.pool()).toBeNull();
  });

  it('al cambiar de tienda no muestra el uso de la anterior', async () => {
    await service.ensure();
    store.set({ id: 2 });
    expect(service.pool()).toBeNull();
    expect(service.loaded()).toBeFalse();
  });

  it('un plan sin IA no tiene uso que mostrar', async () => {
    read.and.resolveTo({ ...report(0), ai_pool: aiPool([], { tier: null }) });
    await service.ensure();
    expect(service.loaded()).toBeTrue();
    expect(service.pool()).toBeNull();
  });
});
