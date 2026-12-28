import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../store/auth/auth.facade';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { BrowserSpeechService } from '../browser-speech.service';
import { SpokenQueueService } from '../spoken-queue.service';
import { ChargedHereService } from './charged-here.service';
import { PaymentToneService } from './payment-tone.service';
import { PaymentVoicePreferencesService } from './payment-voice-preferences.service';
import { OPEN_REGISTER_DELAY_MS, PaymentVoiceService } from './payment-voice.service';
import { PAYMENT_VOICE_EVENT, type PaymentVoiceSignal } from './payment-voice.types';

const TEXT = 'Pago confirmado: cuarenta y cinco mil pesos';

const paid = (id: string, order_id: number | null = 900): PaymentVoiceSignal => ({
  type: PAYMENT_VOICE_EVENT,
  event_id: id,
  payment_ref: `order_payment:${id}`,
  order_id,
  cash_session_id: 5,
  created_by_user_id: 3,
});

const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

describe('PaymentVoiceService (QUI-1465)', () => {
  let http: HttpTestingController;
  let service: PaymentVoiceService;
  let say: jasmine.Spy;
  let toast: jasmine.SpyObj<ToastService>;
  let needsTouch: boolean;
  let charging: Promise<void> | null;
  let chargedHere: Array<number | string>;
  let mayListen: boolean;
  const preferences = signal({ enabled: true, announceAll: false, voiceURI: null, rate: 1, volume: 80 });

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-27T15:00:00Z'));
    needsTouch = false;
    charging = null;
    chargedHere = [900];
    mayListen = true;
    preferences.set({ enabled: true, announceAll: false, voiceURI: null, rate: 1, volume: 80 });
    say = jasmine.createSpy('say').and.resolveTo('spoken');
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['info', 'warning', 'show', 'dismiss']);
    toast.show.and.returnValue('aviso-1');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: BrowserSpeechService,
          useValue: { needsUserGesture: () => needsTouch, unlock: () => (needsTouch = false) },
        },
        { provide: SpokenQueueService, useValue: { say } },
        { provide: PaymentToneService, useValue: { unlock: () => undefined, play: () => Promise.resolve() } },
        {
          provide: ChargedHereService,
          useValue: {
            deviceId: () => 'equipo-1',
            settled: () => charging,
            wasChargedHere: (key: number | string | null) => key !== null && chargedHere.includes(key),
          },
        },
        {
          provide: AuthFacade,
          useValue: { userId: () => 3, hasPermission: (p: string) => mayListen && p === 'store:orders:read' },
        },
        { provide: PaymentVoicePreferencesService, useValue: { current: preferences.asReadonly() } },
        { provide: ToastService, useValue: toast },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    service = TestBed.inject(PaymentVoiceService);
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    http.verify();
  });

  const claim = async (as: string, data: object) => {
    await settle();
    const request = http.expectOne((r) => r.url.endsWith('/store/payment-voice/claim'));
    expect(request.request.body).toEqual(jasmine.objectContaining({ device_id: 'equipo-1', as }));
    request.flush({ data });
    await settle();
  };
  const win = { play: true, text: TEXT, tone: 'confirmed' };
  const lose = { play: false, text: null, tone: null };

  it('the device that charged claims right away and says it once', async () => {
    service.receive(paid('a'));
    await claim('origin', win);
    expect(say).toHaveBeenCalledOnceWith('payments', jasmine.objectContaining({ text: TEXT, volume: 80 }));
  });

  it('the tab that lost the claim stays quiet', async () => {
    service.receive(paid('a'));
    await claim('origin', lose);
    expect(say).not.toHaveBeenCalled();
  });

  it('the notice may arrive before the charge answers: it waits and claims as the one that charged', async () => {
    let answer!: () => void;
    charging = new Promise((resolve) => (answer = resolve));
    service.receive(paid('a', 950));
    await settle();
    http.expectNone(() => true);
    chargedHere.push(950);
    answer();
    await claim('origin', win);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it('says here what was confirmed at the table; a payment request of this person waits for the device that confirmed', async () => {
    chargedHere.push('order_payment:a');
    service.receive(paid('a', 950));
    await claim('origin', win);
    service.receive({ ...paid('b', null), payment_ref: 'payment_request:7' });
    await settle();
    http.expectNone(() => true);
    jasmine.clock().tick(OPEN_REGISTER_DELAY_MS);
    await claim('origin', win);
    chargedHere.push('payment_request:8');
    service.receive({ ...paid('d', null), payment_ref: 'payment_request:8' });
    await claim('origin', win);
    // Un pago de orden creada por esta persona no basta: pudo cobrarse en otro equipo.
    service.receive(paid('c', 951));
    await settle();
    http.expectNone(() => true);
    jasmine.clock().tick(OPEN_REGISTER_DELAY_MS);
    await claim('open_register', lose);
  });

  it('another register waits for the one that charged', async () => {
    service.receive(paid('a', 901));
    await settle();
    http.expectNone(() => true);
    jasmine.clock().tick(OPEN_REGISTER_DELAY_MS);
    await claim('open_register', win);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it('the device that announces everything also says online payments', async () => {
    preferences.update((p) => ({ ...p, announceAll: true }));
    service.receive(paid('a', null));
    await claim('announce_all', win);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it('a silenced device does not even ask', async () => {
    preferences.update((p) => ({ ...p, enabled: false }));
    service.receive(paid('a'));
    await settle();
    http.expectNone(() => true);
  });

  it('the first touch prepares the sound even while silenced, for when it is turned on', async () => {
    preferences.update((p) => ({ ...p, enabled: false }));
    needsTouch = true;
    document.body.click();
    expect(needsTouch).toBeFalse();
    preferences.update((p) => ({ ...p, enabled: true }));
    service.receive(paid('a'));
    await claim('origin', win);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it('payments in a row are claimed in order', async () => {
    service.receive(paid('a'));
    service.receive(paid('b'));
    await claim('origin', { ...win, text: 'uno' });
    await claim('origin', { ...win, text: 'dos' });
    expect(say.calls.allArgs().map(([, item]) => item.text)).toEqual(['uno', 'dos']);
  });

  it('a user who cannot claim payments neither asks nor is asked for a touch', async () => {
    mayListen = false;
    preferences.update((p) => ({ ...p, announceAll: true }));
    service.receive(paid('a'));
    needsTouch = true;
    service.prepare();
    service.receive(paid('b'));
    await settle();
    http.expectNone(() => true);
    expect(toast.show).not.toHaveBeenCalled();
  });

  it('a reloaded device that announces everything asks for the touch until it gets it', () => {
    needsTouch = true;
    service.prepare();
    expect(toast.show).not.toHaveBeenCalled();
    preferences.update((p) => ({ ...p, announceAll: true }));
    service.prepare();
    service.prepare();
    expect(toast.show).toHaveBeenCalledOnceWith(jasmine.objectContaining({ duration: 0 }));
    expect(toast.dismiss).not.toHaveBeenCalled();
    document.body.click();
    expect(toast.dismiss).toHaveBeenCalledOnceWith('aviso-1');
    // El navegador la volvió a bloquear: se pide otra vez.
    needsTouch = true;
    service.prepare();
    expect(toast.show).toHaveBeenCalledTimes(2);
    document.body.click();
  });

  for (const [name, session, asked] of [
    ['with an open register', { id: 5 }, 1],
    ['without one', null, 0],
  ] as const) {
    it(`with sound blocked, a device ${name} ${asked ? 'is' : 'is not'} asked for the touch`, async () => {
      needsTouch = true;
      service.receive(paid('a', 901));
      service.receive(paid('b', 902));
      await settle();
      http.expectOne((r) => r.url.endsWith('/store/cash-registers/sessions/active')).flush({ data: session });
      await settle();
      expect(toast.show).toHaveBeenCalledTimes(asked);
      // Deja sin oyente la página para las demás pruebas.
      document.body.click();
    });
  }

  it('with sound blocked it asks for one touch, once, and then says it', async () => {
    needsTouch = true;
    service.receive(paid('a'));
    service.receive(paid('b'));
    await settle();
    http.expectNone(() => true);
    expect(toast.show).toHaveBeenCalledTimes(1);
    document.body.click();
    expect(toast.dismiss).toHaveBeenCalledOnceWith('aviso-1');
    await claim('origin', win);
    await claim('origin', win);
    expect(say).toHaveBeenCalledTimes(2);
  });

  it('after a late touch it does not say old payments', async () => {
    needsTouch = true;
    service.receive(paid('a'));
    jasmine.clock().tick(121_000);
    document.body.click();
    await settle();
    http.expectNone(() => true);
    expect(say).not.toHaveBeenCalled();
  });

  it('without a Spanish voice the text stays on the screen', async () => {
    say.and.resolveTo('no_spanish_voice');
    service.receive(paid('a'));
    await claim('origin', win);
    expect(toast.info).toHaveBeenCalledWith(TEXT, undefined, jasmine.any(Number));
  });

  it('a repeated payment shows a warning and never the details', async () => {
    service.receive(paid('a'));
    await claim('origin', { play: true, text: 'Revisa el último pago', tone: 'review' });
    expect(toast.warning).toHaveBeenCalledWith('Revisa el último pago', undefined, jasmine.any(Number));
  });

  it('a failed claim stays quiet and does not stop the next payment', async () => {
    service.receive(paid('a'));
    service.receive(paid('b'));
    await settle();
    http.expectOne(() => true).flush(null, { status: 500, statusText: 'x' });
    await claim('origin', win);
    expect(say).toHaveBeenCalledTimes(1);
  });
});
