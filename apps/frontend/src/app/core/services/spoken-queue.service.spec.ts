import { TestBed } from '@angular/core/testing';
import { BrowserSpeechService } from './browser-speech.service';
import { NotificationSoundPlayerService } from './notification-sound-player.service';
import { SpokenQueueService } from './spoken-queue.service';

const phrase = (text: string) => ({ text, voiceURI: null, rate: 1, volume: 80 });

describe('SpokenQueueService (QUI-1465)', () => {
  let log: string[];
  let speak: jasmine.Spy;
  let queue: SpokenQueueService;

  beforeEach(() => {
    log = [];
    speak = jasmine.createSpy('speak').and.callFake(async (text: string) => {
      log.push(`start ${text}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`end ${text}`);
      return { ok: true };
    });
    TestBed.configureTestingModule({
      providers: [
        { provide: BrowserSpeechService, useValue: { speak, isSpeaking: () => false } },
        { provide: NotificationSoundPlayerService, useValue: { holdForVoice: () => undefined } },
      ],
    });
    queue = TestBed.inject(SpokenQueueService);
  });

  it('says payments in a row one after another, in order', async () => {
    await Promise.all(['uno', 'dos', 'tres'].map((text) => queue.say('payments', phrase(text))));
    expect(log).toEqual(['start uno', 'end uno', 'start dos', 'end dos', 'start tres', 'end tres']);
  });

  it('a payment waits for the kitchen to finish instead of cutting it', async () => {
    let finish!: () => void;
    const kitchen = queue.turn('kitchen', () => new Promise<void>((resolve) => (finish = resolve)));
    const payment = queue.say('payments', phrase('pago'));
    await Promise.resolve();
    expect(queue.owner()).toBe('kitchen');
    expect(speak).not.toHaveBeenCalled();
    finish();
    await kitchen;
    expect(queue.owner()).toBe('payments');
    expect(await payment).toBe('spoken');
    expect(queue.owner()).toBeNull();
  });

  it('a payment enters between two phrases of Vex, and Vex goes on', async () => {
    const vex = (text: string) => queue.turn('vex', async () => void (await speak(text)));
    const first = vex('vex 1');
    const payment = queue.say('payments', phrase('pago'));
    await first;
    await Promise.all([payment, vex('vex 2')]);
    expect(log).toEqual(['start vex 1', 'end vex 1', 'start pago', 'end pago', 'start vex 2', 'end vex 2']);
  });

  it('a failed announcement leaves the turn to the next one', async () => {
    const broken = queue.turn('kitchen', () => Promise.reject(new Error('x')));
    const next = queue.say('payments', phrase('pago'));
    await expectAsync(broken).toBeRejected();
    expect(await next).toBe('spoken');
  });

  it('repeats a phrase another module cut', async () => {
    speak.and.returnValues(Promise.resolve({ ok: false, reason: 'cancelled' }), Promise.resolve({ ok: true }));
    expect(await queue.say('payments', phrase('pago'))).toBe('spoken');
    expect(speak).toHaveBeenCalledTimes(2);
  });

  it('does not say what expired while waiting', async () => {
    expect(await queue.say('payments', { ...phrase('pago'), expired: () => true })).toBe('expired');
    expect(speak).not.toHaveBeenCalled();
  });
});
