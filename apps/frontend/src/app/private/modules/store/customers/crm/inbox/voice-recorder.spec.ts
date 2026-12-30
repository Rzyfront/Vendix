import { TestBed } from '@angular/core/testing';
import {
  OPUS_RECORDER_LOADER,
  VOICE_NOTE_MAX_SECONDS,
  VoiceRecorder,
} from './voice-recorder';

/** Microphone, audio clock and encoder of the browser, in memory. */
function setup() {
  const track = Object.assign(new EventTarget(), { stop: jasmine.createSpy('track.stop') });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const context = {
    currentTime: 0,
    state: 'running',
    createMediaStreamSource: () => ({}),
    close: jasmine.createSpy('context.close').and.callFake(async () => {
      context.state = 'closed';
    }),
  };
  const encoder = {
    config: null as Record<string, unknown> | null,
    ondataavailable: (_file: Uint8Array<ArrayBuffer>) => undefined as void,
    start: jasmine.createSpy('encoder.start').and.resolveTo(),
    stop: jasmine.createSpy('encoder.stop').and.callFake(async () => {
      encoder.ondataavailable(new Uint8Array([79, 103, 103, 83]));
    }),
    close: jasmine.createSpy('encoder.close').and.resolveTo(),
  };
  spyOn(window, 'AudioContext').and.returnValue(context as unknown as AudioContext);
  const getUserMedia = spyOn(navigator.mediaDevices, 'getUserMedia').and.resolveTo(
    stream as unknown as MediaStream,
  );
  TestBed.configureTestingModule({
    providers: [
      VoiceRecorder,
      {
        provide: OPUS_RECORDER_LOADER,
        useValue: async () =>
          function (config: Record<string, unknown>) {
            encoder.config = config;
            return encoder;
          },
      },
    ],
  });
  const voice = TestBed.inject(VoiceRecorder);
  /** Moves the audio clock and lets the timer read it. */
  const at = (seconds: number) => {
    context.currentTime = seconds;
    jasmine.clock().tick(200);
  };
  return { voice, track, context, encoder, getUserMedia, at };
}

describe('VoiceRecorder (QUI-1524)', () => {
  beforeEach(() => jasmine.clock().install());
  afterEach(() => jasmine.clock().uninstall());

  it('records in mono Opus, shows the time and hands one OGG file', async () => {
    const { voice, track, context, encoder, at } = setup();
    expect(await voice.start()).toBeNull();
    expect(voice.state()).toBe('recording');
    expect(encoder.config).toEqual(
      jasmine.objectContaining({ numberOfChannels: 1, encoderPath: '/opus/encoderWorker.min.js' }),
    );

    at(0.6);
    expect(voice.longEnough()).toBeFalse();
    expect(await voice.finish()).toBeNull();
    expect(voice.state()).toBe('recording');

    at(7.4);
    expect(voice.seconds()).toBe(7.4);
    const file = await voice.finish();
    expect(file?.name).toBe('nota-de-voz.ogg');
    expect(file?.type).toBe('audio/ogg');
    expect(file?.size).toBe(4);
    expect(voice.state()).toBe('idle');
    expect(track.stop).toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledTimes(1);
  });

  it('cancelling turns the microphone off and never asks for the file', async () => {
    const { voice, track, context, encoder, at } = setup();
    await voice.start();
    at(3);
    voice.cancel();
    expect(voice.active()).toBeFalse();
    expect(voice.seconds()).toBe(0);
    expect(track.stop).toHaveBeenCalled();
    expect(context.close).toHaveBeenCalled();
    expect(encoder.stop).not.toHaveBeenCalled();
    expect(await voice.finish()).toBeNull();
  });

  it('cancelling while the browser asks for the permission leaves the microphone off', async () => {
    const { voice, track, encoder, getUserMedia } = setup();
    let allow!: (stream: MediaStream) => void;
    getUserMedia.and.returnValue(new Promise((resolve) => (allow = resolve)));
    const started = voice.start();
    expect(voice.state()).toBe('starting');
    voice.cancel();
    allow({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream);
    expect(await started).toBeNull();
    expect(voice.active()).toBeFalse();
    expect(track.stop).toHaveBeenCalled();
    expect(encoder.start).not.toHaveBeenCalled();
  });

  it('stops asking for the permission once it is granted, while the recorder loads', async () => {
    const { voice, encoder } = setup();
    let ready!: () => void;
    encoder.start.and.returnValue(new Promise<void>((resolve) => (ready = resolve)));
    const started = voice.start();
    expect(voice.state()).toBe('starting');
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(encoder.start).toHaveBeenCalled();
    expect(voice.state()).toBe('preparing');
    ready();
    expect(await started).toBeNull();
    expect(voice.state()).toBe('recording');
  });

  it('stops alone at 5 minutes, or if the microphone is lost, and the note can still be sent', async () => {
    const { voice, track, encoder, at } = setup();
    await voice.start();
    at(VOICE_NOTE_MAX_SECONDS + 3);
    expect(voice.state()).toBe('stopped');
    expect(voice.seconds()).toBe(VOICE_NOTE_MAX_SECONDS);
    expect(await voice.finish()).not.toBeNull();
    expect(encoder.stop).toHaveBeenCalledTimes(1);

    await voice.start();
    at(VOICE_NOTE_MAX_SECONDS + 10);
    track.dispatchEvent(new Event('ended'));
    expect(voice.state()).toBe('stopped');
    expect(await voice.finish()).not.toBeNull();
  });

  it('explains why it cannot record', async () => {
    const { voice, context, getUserMedia } = setup();
    getUserMedia.and.rejectWith(new DOMException('no', 'NotAllowedError'));
    expect(await voice.start()).toContain('permiso para usar el micrófono');
    expect(voice.active()).toBeFalse();
    expect(context.close).toHaveBeenCalled();

    context.state = 'running';
    getUserMedia.and.rejectWith(new DOMException('no', 'NotFoundError'));
    expect(await voice.start()).toContain('No encontramos un micrófono');
  });
});
