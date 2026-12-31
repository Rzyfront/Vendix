import { TestBed } from '@angular/core/testing';
import { HttpClientTestingModule, HttpTestingController } from '@angular/common/http/testing';
import { BrowserSpeechService } from './browser-speech.service';
import { SpokenQueueService } from './spoken-queue.service';
import { CLIP_TIMEOUT_MS, VexiVoicePipelineService, firstPauseEnd, speakableEnd } from './vexi-voice-pipeline.service';
import { VexiVoiceSafetyService } from './vexi-voice-safety.service';

class FakeAudio {
  static instances: FakeAudio[] = [];
  src = '';
  muted = false;
  currentTime = 0;
  paused = true;
  playedSrcs: string[] = [];
  preload = '';
  loads = 0;
  playImpl: () => Promise<void> = () => Promise.resolve();
  private listeners = new Map<string, Set<() => void>>();

  constructor(src?: string) {
    if (src) this.src = src;
    FakeAudio.instances.push(this);
  }

  addEventListener(event: string, cb: () => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(cb);
  }

  removeEventListener(event: string, cb: () => void): void {
    this.listeners.get(event)?.delete(cb);
  }

  emit(event: string): void {
    for (const cb of [...(this.listeners.get(event) ?? [])]) cb();
  }

  play(): Promise<void> {
    this.paused = false;
    this.playedSrcs.push(this.src);
    return this.playImpl();
  }

  pause(): void {
    this.paused = true;
  }

  removeAttribute(name: string): void {
    if (name === 'src') this.src = '';
  }

  load(): void {
    this.loads++;
    this.currentTime = 0;
  }
}

/** QUI-1466 · La voz del dispositivo no espera a que termine la respuesta. */
describe('VexiVoicePipelineService · voz del dispositivo frase por frase', () => {
  const prefs = { voiceURI: null, rate: 1, volume: 80 };
  let service: VexiVoicePipelineService;
  let spoken: string[];
  let finish: Array<() => void>;
  let stop: jasmine.Spy;

  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  beforeEach(() => {
    spoken = [];
    finish = [];
    stop = jasmine.createSpy('stop');
    TestBed.configureTestingModule({
      imports: [HttpClientTestingModule],
      providers: [
        VexiVoicePipelineService,
        { provide: VexiVoiceSafetyService, useValue: { invalidate: () => undefined } },
        {
          provide: BrowserSpeechService,
          useValue: {
            unlock: () => undefined,
            stop,
            isSpeaking: () => false,
            speak: (text: string) => {
              spoken.push(text.trim());
              return new Promise((resolve) => finish.push(() => resolve({ ok: true })));
            },
          },
        },
      ],
    });
    service = TestBed.inject(VexiVoicePipelineService);
  });

  it('empieza con la primera frase completa y lee el resto en orden, sin repetir', async () => {
    service.startDeviceTurn('t1', prefs);
    service.pushDeviceText('t1', 'Vendiste diez');
    expect(spoken).toEqual([]);
    service.pushDeviceText('t1', 'Vendiste diez pedidos. Falta');
    expect(spoken).toEqual(['Vendiste diez pedidos.']);

    service.finishDeviceTurn('t1', 'Vendiste diez pedidos. Falta cobrar uno.');
    expect(spoken.length).toBe(1);
    finish[0]();
    await settle();
    expect(spoken).toEqual(['Vendiste diez pedidos.', 'Falta cobrar uno.']);
    finish[1]();
    await settle();
    expect(service.activeTurnId()).toBeNull();
    expect(service.state()).toBe('idle');
  });

  it('dice qué frase va leyendo, y cuál fue la anterior', async () => {
    expect(service.reading()).toBeNull();
    service.startDeviceTurn('t1', prefs);
    service.pushDeviceText('t1', 'Uno listo. ');
    service.finishDeviceTurn('t1', 'Uno listo. Dos listos.');
    expect(service.reading()).toEqual(jasmine.objectContaining({ text: 'Uno listo.', before: '' }));
    finish[0]();
    await settle();
    expect(service.reading()!.text!.trim()).toBe('Dos listos.');
    expect(service.reading()!.before).toBe('Uno listo.');
    service.interrupt();
    expect(service.reading()).toBeNull();
  });

  it('al detenerla no lee lo que faltaba', async () => {
    service.startDeviceTurn('t1', prefs);
    service.pushDeviceText('t1', 'Uno listo. Dos listos. ');
    service.interrupt();
    finish[0]?.();
    await settle();
    expect(spoken.length).toBe(1);
  });

  it('espera a que termine el anuncio de un pago y luego lee; empezar o callarla no corta el anuncio', async () => {
    let paid!: () => void;
    const payment = TestBed.inject(SpokenQueueService).turn('payments', () => new Promise<void>((done) => (paid = done)));
    service.startDeviceTurn('t1', prefs);
    service.pushDeviceText('t1', 'Uno listo. ');
    await settle();
    expect(spoken).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
    paid();
    await payment;
    await settle();
    expect(spoken).toEqual(['Uno listo.']);
    // Cuando habla Vex, callarla sí la corta.
    service.interrupt();
    expect(stop).toHaveBeenCalled();
  });

  it('si la callan mientras espera su turno, ya no habla', async () => {
    let paid!: () => void;
    const payment = TestBed.inject(SpokenQueueService).turn('payments', () => new Promise<void>((done) => (paid = done)));
    service.startDeviceTurn('t1', prefs);
    service.pushDeviceText('t1', 'Uno listo. ');
    service.interrupt();
    expect(stop).not.toHaveBeenCalled();
    paid();
    await payment;
    await settle();
    expect(spoken).toEqual([]);
  });

  it('una primera frase larga empieza por su primera pausa, nunca dentro de una cifra', async () => {
    const long = 'Este mes vendiste más que el mes pasado en casi todo, sobre todo';
    service.startDeviceTurn('t1', prefs);
    service.pushDeviceText('t1', long);
    expect(spoken).toEqual(['Este mes vendiste más que el mes pasado en casi todo,']);
    service.finishDeviceTurn('t1', `${long} en bebidas.`);
    finish[0]();
    await settle();
    expect(spoken[1]).toBe('sobre todo en bebidas.');
    expect(firstPauseEnd('Las ventas de este mes llegaron a un total de 1,5 millones')).toBe(0);
    expect(firstPauseEnd('Corta, sigue')).toBe(0);
  });

  it('no corta en decimales, números de lista ni dentro de un bloque de código', () => {
    expect(speakableEnd('Son $1.500 en total', 0)).toBe(0);
    expect(speakableEnd('1. Revisa el', 0)).toBe(0);
    expect(speakableEnd('Listo. Sigue', 0)).toBe(6);
    expect(speakableEnd('```\nHola. Mundo\n', 0)).toBe(0);
  });
});

describe('VexiVoicePipelineService playback ordering and continuity', () => {
  let service: VexiVoicePipelineService;
  let originalAudio: typeof Audio;
  let blobCounter: number;

  beforeEach(() => {
    FakeAudio.instances = [];
    blobCounter = 0;
    originalAudio = globalThis.Audio;
    (globalThis as any).Audio = FakeAudio;
    spyOn(URL, 'createObjectURL').and.callFake(
      () => `blob:seg-${blobCounter++}`,
    );
    spyOn(URL, 'revokeObjectURL').and.stub();

    TestBed.configureTestingModule({
      imports: [HttpClientTestingModule],
      providers: [
        VexiVoicePipelineService,
        {
          provide: VexiVoiceSafetyService,
          useValue: { invalidate: jasmine.createSpy('invalidate') },
        },
      ],
    });
    service = TestBed.inject(VexiVoicePipelineService);
  });

  afterEach(() => {
    (globalThis as any).Audio = originalAudio;
  });

  const frame = (index: number, label: string, filler?: boolean) => ({
    index,
    audio_base64: btoa(label),
    content_type: 'audio/mpeg',
    ...(filler ? { filler: true } : {}),
  });

  /** El elemento que suena ahora: los dos se turnan. */
  const player = () => (service as unknown as { player: FakeAudio }).player;
  const standby = () => (service as unknown as { standby: FakeAudio }).standby;

  it('reuses two unlocked Audio elements and plays every segment in strict order until the end', () => {
    service.primeAudio();
    expect(FakeAudio.instances).toHaveSize(2);

    service.startTurn('turn-1');
    expect(service.activeTurnId()).toBe('turn-1');

    // Filler plays first (blob:seg-0).
    service.enqueue('turn-1', frame(0, 'filler', true));
    expect(service.speaking()).toBeTrue();
    expect(player().src).toBe('blob:seg-0');

    // Out-of-order content arrival: index 2 arrives before index 1.
    service.enqueue('turn-1', frame(2, 'part-2')); // blob:seg-1
    service.enqueue('turn-1', frame(1, 'part-1')); // blob:seg-2
    service.enqueue('turn-1', frame(3, 'part-3')); // blob:seg-3
    service.finishTurn('turn-1');

    // Finish filler -> must play index 1 (blob:seg-2), NOT index 2!
    player().emit('ended');
    expect(player().src).toBe('blob:seg-2');
    expect(service.speaking()).toBeTrue();

    // Finish index 1 -> plays index 2 (blob:seg-1).
    player().emit('ended');
    expect(player().src).toBe('blob:seg-1');

    // Finish index 2 -> plays index 3 (blob:seg-3).
    player().emit('ended');
    expect(player().src).toBe('blob:seg-3');

    // Finish index 3 -> turn complete, returns to idle and clears activeTurnId.
    player().emit('ended');
    expect(service.state()).toBe('idle');
    expect(service.activeTurnId()).toBeNull();
    // The same two elements for every segment.
    expect(FakeAudio.instances).toHaveSize(2);
  });

  it('cuenta lo que ha sonado de la respuesta, sin el relleno', () => {
    service.primeAudio();
    service.startTurn('turn-1');
    service.enqueue('turn-1', frame(0, 'filler', true));
    player().currentTime = 2;
    expect(service.reading()).toEqual(jasmine.objectContaining({ text: null, heard_ms: 0 }));
    service.enqueue('turn-1', frame(1, 'part-1'));
    service.enqueue('turn-1', frame(2, 'part-2'));
    player().emit('ended');
    player().currentTime = 3;
    player().emit('ended');
    player().currentTime = 1.5;
    expect(service.reading()!.heard_ms).toBe(4500);
    service.startTurn('turn-2');
    service.enqueue('turn-2', frame(0, 'part-0'));
    player().currentTime = 0;
    expect(service.reading()!.heard_ms).toBe(0);
  });

  it('«suena» solo mientras la voz se oye, no en las esperas', () => {
    service.primeAudio();
    service.startTurn('turn-1');
    service.enqueue('turn-1', frame(0, 'part-0'));
    expect(service.speaking()).toBeTrue();
    expect(service.sounding()).toBeFalse();
    player().currentTime = 0.3;
    expect(service.sounding()).toBeTrue();
    // Terminó un pedazo y el siguiente no ha llegado: sigue «hablando», callada.
    player().emit('ended');
    expect(service.speaking()).toBeTrue();
    expect(service.sounding()).toBeFalse();
  });

  it('un pedazo del modo en vivo sin respuesta falla como falta de conexión', async () => {
    jasmine.clock().install();
    try {
      const http = TestBed.inject(HttpTestingController);
      const text = service.transcribeClip(new Blob(['a']), { conversation_id: 7, agent_key: 'vex' });
      const failed = text.then(
        () => null,
        (error: unknown) => error,
      );
      const request = http.expectOne((req) => req.url.endsWith('/confirmations/transcribe'));
      jasmine.clock().tick(CLIP_TIMEOUT_MS + 1);
      expect(await failed).toEqual({ status: 0 });
      expect(request.cancelled).toBeTrue();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('does not double-advance when play() rejects and an error event also fires', async () => {
    service.primeAudio();

    service.startTurn('turn-2');
    let call = 0;
    for (const element of FakeAudio.instances)
      element.playImpl = () => {
        call++;
        if (call === 1) return Promise.reject(new Error('decode error'));
        return Promise.resolve();
      };

    service.enqueue('turn-2', frame(0, 'bad')); // blob:seg-0
    service.enqueue('turn-2', frame(1, 'good-1')); // blob:seg-1
    service.enqueue('turn-2', frame(2, 'good-2')); // blob:seg-2
    service.finishTurn('turn-2');

    // Both error event and rejected play() fire for segment 0.
    player().emit('error');
    await Promise.resolve();

    // Must land on segment 1 (blob:seg-1), NOT skip ahead to segment 2!
    expect(player().src).toBe('blob:seg-1');
    player().emit('ended');
    expect(player().src).toBe('blob:seg-2');
    player().emit('ended');
    expect(service.state()).toBe('idle');
  });

  it('transitions back to idle if finishTurn arrives when nothing is playing or queued', () => {
    service.primeAudio();

    service.startTurn('turn-3');
    service.enqueue('turn-3', frame(0, 'filler', true));
    player().emit('ended');
    // Still waiting on content before finishTurn.
    expect(service.state()).toBe('speaking');

    service.finishTurn('turn-3');
    expect(service.state()).toBe('idle');
    expect(service.activeTurnId()).toBeNull();
  });

  it('deja cargado el siguiente mientras suena el actual, y al terminar solo lo reproduce', () => {
    service.primeAudio();
    service.startTurn('turn-1');
    service.enqueue('turn-1', frame(0, 'part-0')); // blob:seg-0
    service.enqueue('turn-1', frame(1, 'part-1')); // blob:seg-1
    const next = standby();
    expect(next.src).toBe('blob:seg-1');
    const loads = next.loads;
    expect(next.playedSrcs).not.toContain('blob:seg-1');

    player().emit('ended');
    expect(player()).toBe(next);
    expect(next.playedSrcs).toContain('blob:seg-1');
    expect(next.loads).toBe(loads);
  });

  it('no repite ni desordena un pedazo que llega dos veces o tarde', () => {
    service.primeAudio();
    service.startTurn('turn-1');
    service.enqueue('turn-1', frame(0, 'part-0')); // blob:seg-0
    service.enqueue('turn-1', frame(0, 'part-0'));
    service.enqueue('turn-1', frame(2, 'part-2')); // blob:seg-1
    service.enqueue('turn-1', frame(2, 'part-2'));
    service.finishTurn('turn-1');
    player().emit('ended'); // el 1 no llegó
    expect(player().src).toBe('blob:seg-1');
    service.enqueue('turn-1', frame(1, 'tarde'));
    player().emit('ended');
    expect(service.state()).toBe('idle');
    expect(blobCounter).toBe(2);
  });

  it('un pedazo perdido no deja segundos de silencio', () => {
    jasmine.clock().install();
    try {
      service.primeAudio();
      service.startTurn('turn-1');
      service.enqueue('turn-1', frame(0, 'part-0')); // blob:seg-0
      service.enqueue('turn-1', frame(2, 'part-2')); // blob:seg-1
      player().emit('ended'); // el 1 se perdió y la respuesta sigue
      jasmine.clock().tick(301);
      expect(player().src).toBe('blob:seg-1');
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('mide el silencio entre pedazos, sin contar el relleno', () => {
    let now = 1000;
    spyOn(Date, 'now').and.callFake(() => now);
    service.primeAudio();
    service.startTurn('turn-1');
    service.enqueue('turn-1', frame(0, 'filler', true));
    service.enqueue('turn-1', frame(1, 'part-1'));
    service.enqueue('turn-1', frame(2, 'part-2'));
    player().emit('ended');
    now += 900;
    player().emit('playing');
    expect(service.marks().gapsMs).toBeUndefined();
    player().emit('ended');
    now += 30;
    player().emit('playing');
    expect(service.marks().gapsMs).toEqual([30]);
  });

  it('si Safari no autoriza el elemento de relevo, sigue con el que ya sonaba', async () => {
    service.primeAudio();
    service.startTurn('turn-1');
    service.enqueue('turn-1', frame(0, 'part-0'));
    service.enqueue('turn-1', frame(1, 'part-1')); // blob:seg-1
    const allowed = player();
    standby().playImpl = () => Promise.reject(new DOMException('', 'NotAllowedError'));
    player().emit('ended');
    await Promise.resolve();
    await Promise.resolve();
    expect(player()).toBe(allowed);
    expect(allowed.src).toBe('blob:seg-1');
    expect(service.blockedTurnId()).toBeNull();
    expect(service.speaking()).toBeTrue();
  });

  it('interrumpir calla ya, no deja nada pendiente y le avisa al servidor una sola vez', () => {
    const http = TestBed.inject(HttpTestingController);
    const stopped = () => http.match((req) => req.url.endsWith('/conversations/7/turn/voice/stop'));
    service.primeAudio();
    service.startTurn('stream-1', 7);
    service.enqueue('stream-1', frame(0, 'part-0'));
    service.enqueue('stream-1', frame(1, 'part-1'));
    service.interrupt();
    expect(player().paused).toBeTrue();
    expect(standby().src).toBe('');
    const calls = stopped();
    expect(calls.map((call) => call.request.body)).toEqual([{ stream_id: 'stream-1' }]);
    expect(service.wasSilenced('stream-1')).toBeTrue();
    service.enqueue('stream-1', frame(2, 'part-2'));
    expect(service.speaking()).toBeFalse();
    service.interrupt();
    expect(stopped()).toEqual([]);
  });

  it('cerrar o recargar la página mientras habla también le avisa al servidor', () => {
    const http = TestBed.inject(HttpTestingController);
    const stopped = () => http.match((req) => req.url.endsWith('/conversations/7/turn/voice/stop'));
    service.primeAudio();
    window.dispatchEvent(new Event('pagehide'));
    expect(stopped()).toEqual([]);
    service.startTurn('stream-1', 7);
    service.enqueue('stream-1', frame(0, 'part-0'));
    window.dispatchEvent(new Event('pagehide'));
    const calls = stopped();
    expect(calls.map((call) => call.request.body)).toEqual([{ stream_id: 'stream-1' }]);
    expect(calls[0].request.keepalive).toBeTrue();
    expect(service.speaking()).toBeFalse();
  });

  it('una respuesta que terminó de sonar, o que se reconecta, no se da por interrumpida', () => {
    const http = TestBed.inject(HttpTestingController);
    service.primeAudio();
    service.startTurn('stream-1', 7);
    service.startTurn('stream-1', 7);
    service.enqueue('stream-1', frame(0, 'part-0'));
    service.finishTurn('stream-1');
    player().emit('ended');
    service.interrupt();
    http.expectNone((req) => req.url.endsWith('/turn/voice/stop'));
    expect(service.wasSilenced('stream-1')).toBeFalse();
  });
});

/** QUI-1539 · Cuándo graba de verdad y por qué no salió un mensaje. */
describe('VexiVoicePipelineService · grabar un mensaje', () => {
  class FakeRecorder extends EventTarget {
    static last: FakeRecorder;
    static isTypeSupported = () => true;
    state = 'inactive';
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    constructor() {
      super();
      FakeRecorder.last = this;
    }
    start(): void {
      this.state = 'recording';
    }
    stop(): void {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob([new Uint8Array(4000)]) });
      this.dispatchEvent(new Event('stop'));
    }
  }
  const context = { conversation_id: 7, agent_key: 'vex' as const };
  const original = globalThis.MediaRecorder;
  let service: VexiVoicePipelineService;
  let http: HttpTestingController;
  let track: EventTarget & { stop: jasmine.Spy };
  let getUserMedia: jasmine.Spy;
  let now: number;

  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const begin = async () => {
    const started = service.startRecording(context);
    await settle();
    FakeRecorder.last.dispatchEvent(new Event('start'));
    return started;
  };
  const release = async () => {
    now += 2000;
    const text = service.stopRecording();
    await settle();
    return { text };
  };
  const transcription = () =>
    http.expectOne((req) => req.url.endsWith('/confirmations/transcribe'));

  beforeEach(() => {
    (globalThis as any).MediaRecorder = FakeRecorder;
    now = 1_000_000;
    spyOn(Date, 'now').and.callFake(() => now);
    track = Object.assign(new EventTarget(), { stop: jasmine.createSpy('stop') });
    getUserMedia = spyOn(navigator.mediaDevices, 'getUserMedia').and.callFake(() =>
      Promise.resolve({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream),
    );
    spyOn(navigator.permissions, 'query').and.resolveTo({ state: 'granted' } as PermissionStatus);
    TestBed.configureTestingModule({
      imports: [HttpClientTestingModule],
      providers: [
        VexiVoicePipelineService,
        { provide: VexiVoiceSafetyService, useValue: { invalidate: () => undefined } },
      ],
    });
    service = TestBed.inject(VexiVoicePipelineService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    service.cancelTurn();
    (globalThis as any).MediaRecorder = original;
  });

  it('dice que graba solo cuando la grabadora empezó; con el permiso ya dado sirve el primer toque', async () => {
    const started = service.startRecording(context);
    expect(service.state()).toBe('preparing');
    await settle();
    expect(service.state()).toBe('preparing');
    FakeRecorder.last.dispatchEvent(new Event('start'));
    expect(await started).toBeTrue();
    expect(service.state()).toBe('recording');
  });

  it('sin permiso previo gasta el toque en la pregunta y lo dice', async () => {
    (navigator.permissions.query as jasmine.Spy).and.resolveTo({ state: 'prompt' });
    expect(await service.startRecording(context)).toBeFalse();
    expect(service.issue()).toBe('permission_ready');
    expect(track.stop).toHaveBeenCalled();
  });

  it('permiso negado y sin micrófono son motivos distintos', async () => {
    getUserMedia.and.rejectWith(new DOMException('', 'NotAllowedError'));
    expect(await service.startRecording(context)).toBeFalse();
    expect(service.issue()).toBe('permission_denied');
    getUserMedia.and.rejectWith(new DOMException('', 'NotFoundError'));
    await service.startRecording(context);
    expect(service.issue()).toBe('no_microphone');
  });

  it('entrega el texto y deja el micrófono libre aunque nadie lea la respuesta', async () => {
    await begin();
    const { text } = await release();
    expect(service.state()).toBe('transcribing');
    transcription().flush({ data: { text: ' Hola ' } });
    expect(await text).toBe('Hola');
    expect(service.state()).toBe('idle');
  });

  it('distingue muy corto, sin voz, sin conexión y muy largo', async () => {
    await begin();
    expect(await service.stopRecording()).toBeNull();
    expect(service.issue()).toBe('too_short');

    await begin();
    let turn = await release();
    transcription().flush({ data: { text: '' } });
    expect(await turn.text).toBeNull();
    expect(service.issue()).toBe('no_speech');

    await begin();
    turn = await release();
    transcription().error(new ProgressEvent('error'));
    await turn.text;
    expect(service.issue()).toBe('offline');

    await begin();
    turn = await release();
    transcription().flush({ message: 'File too large' }, { status: 413, statusText: 'x' });
    await turn.text;
    expect(service.issue()).toBe('too_long');
  });

  it('cancelar mientras abre apaga el micrófono; mientras pasa a texto, descarta el texto', async () => {
    const started = service.startRecording(context);
    service.cancelTurn();
    expect(await started).toBeFalse();
    expect(service.state()).toBe('idle');
    expect(service.recording()).toBeFalse();

    await begin();
    const { text } = await release();
    service.cancelTurn();
    expect(service.state()).toBe('idle');
    transcription().flush({ data: { text: 'Tarde' } });
    expect(await text).toBeNull();
  });

  it('avisa si el micrófono se desconecta mientras graba', async () => {
    await begin();
    track.dispatchEvent(new Event('ended'));
    expect(service.state()).toBe('idle');
    expect(service.issue()).toBe('mic_lost');
  });
});
