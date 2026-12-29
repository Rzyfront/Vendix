import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { ToastService } from '../../shared/components/toast/toast.service';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { VoiceMoveNoticeService } from './voice-move-notice.service';
import { type VoiceUsage, VoiceUsageService } from './voice-usage.service';

/** QUI-1466 · A quien heredó la Voz de Vendix se le avisa una sola vez. */
describe('VoiceMoveNoticeService', () => {
  const setup = (usage: VoiceUsage | null) => {
    const moved = signal(true);
    const setMode = jasmine.createSpy('setMode');
    const show = jasmine.createSpy('show');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ToastService, useValue: { show, toasts: signal([]), dismiss: () => undefined } },
        { provide: VoiceUsageService, useValue: { load: () => Promise.resolve(usage) } },
        {
          provide: PanelVoicePreferencesService,
          useValue: { moved, acknowledgeMove: () => moved.set(false), setMode },
        },
      ],
    });
    return { service: TestBed.inject(VoiceMoveNoticeService), show, setMode };
  };

  it('avisa una vez, con el gasto a la vista, y deja volver con un toque', async () => {
    const { service, show, setMode } = setup({ enabled: true, used: 0, balance: { tokens: 6_400_000, from: 'window', paused: null }, minuteTokens: 320_000 });
    await service.tellOnce();
    await service.tellOnce();
    expect(show).toHaveBeenCalledTimes(1);
    const notice = show.calls.mostRecent().args[0];
    expect(notice.description).toContain('unos 32 mensajes, que alcanza para 20 min de voz');
    expect(setMode).not.toHaveBeenCalled();
    notice.action.onClick();
    expect(setMode).toHaveBeenCalledOnceWith('vendix');
  });

  it('sin saldo no ofrece la voz que gasta', async () => {
    const { service, show } = setup({ enabled: true, used: 1800, balance: { tokens: 0, from: 'window', paused: 'La IA de tu tienda vuelve en 2 h.' }, minuteTokens: 320_000 });
    await service.tellOnce();
    expect(show.calls.mostRecent().args[0].action).toBeUndefined();
  });
});
