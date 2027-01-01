import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { VoiceCueService } from './voice-cue.service';

describe('VoiceCueService (QUI-1539)', () => {
  const cues = signal(true);
  let vibrate: jasmine.Spy;
  let service: VoiceCueService;

  beforeEach(() => {
    cues.set(true);
    vibrate = spyOn(navigator, 'vibrate').and.returnValue(true);
    TestBed.configureTestingModule({
      providers: [{ provide: PanelVoicePreferencesService, useValue: { cues, volume: signal(80) } }],
    });
    service = TestBed.inject(VoiceCueService);
  });

  it('empezar y terminar se sienten distinto', () => {
    service.play('start');
    service.play('end');
    const [start, end] = vibrate.calls.allArgs();
    expect(start).not.toEqual(end);
  });

  it('apagado, ni suena ni vibra', () => {
    cues.set(false);
    service.unlock();
    service.play('start');
    expect(vibrate).not.toHaveBeenCalled();
  });
});
