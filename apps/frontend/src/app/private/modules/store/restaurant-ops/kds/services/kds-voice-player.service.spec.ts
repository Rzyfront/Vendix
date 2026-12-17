import { KdsVoicePlayerService } from './kds-voice-player.service';

describe('KdsVoicePlayerService (QUI-1272)', () => {
  const RealAudioContext = window.AudioContext;
  let sources: { start: jasmine.Spy; stop: jasmine.Spy; disconnect: jasmine.Spy }[];
  let player: KdsVoicePlayerService;

  beforeEach(async () => {
    sources = [];
    class FakeContext {
      state = 'running';
      decodeAudioData = async () => ({ duration: 1 });
      createGain = () => ({ gain: { value: 0 }, connect: () => undefined });
      createBufferSource = () => {
        const source = {
          connect: (node: unknown) => node,
          start: jasmine.createSpy('start'),
          stop: jasmine.createSpy('stop'),
          disconnect: jasmine.createSpy('disconnect'),
        };
        sources.push(source);
        return source;
      };
    }
    (window as any).AudioContext = FakeContext;
    player = new KdsVoicePlayerService();
    await player.unlock();
  });

  afterEach(() => {
    window.AudioContext = RealAudioContext;
  });

  it('si el tablero se cierra mientras se prepara el audio, no suena', async () => {
    const playing = player.play(new ArrayBuffer(1), 80);
    player.stop();
    await playing;
    expect(sources.length).toBe(0);
  });

  it('si el sistema pausa el audio, la fila sigue y el resto no suena después', async () => {
    jasmine.clock().install();
    try {
      const playing = player.play(new ArrayBuffer(1), 80);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(sources[0].start).toHaveBeenCalled();
      jasmine.clock().tick(2_600);
      await playing;
      expect(sources[0].disconnect).toHaveBeenCalled();
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
