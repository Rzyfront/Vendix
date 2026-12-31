import { AIChatService } from './ai-chat.service';
import { ChatStreamReplay } from './chat-stream-replay';
import { ChatTurnJournalService } from './chat-turn-journal.service';

/** QUI-1541 · Callar la voz: quién puede, y en qué proceso se está hablando. */
describe('AIChatService — callar la voz', () => {
  const scope = {
    store_id: 1,
    organization_id: 2,
    user_id: 3,
    conversation_id: 7,
  };

  function journal() {
    const marks = new Set<string>();
    return new ChatTurnJournalService({
      set: async (key: string) => marks.add(key),
      exists: async (key: string) => (marks.has(key) ? 1 : 0),
    } as never);
  }

  function serviceWith(fields: Record<string, unknown>): any {
    return Object.assign(Object.create(AIChatService.prototype), {
      requireTurnOwner: jest.fn().mockResolvedValue({ store_id: 1, user_id: 3 }),
      streamReplay: new ChatStreamReplay(),
      ...fields,
    });
  }

  const voiceTurn = () => {
    const voice = {
      over: false,
      isOver: () => voice.over,
      abort: jest.fn(() => void (voice.over = true)),
    };
    return voice;
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('en el mismo proceso corta la voz enseguida y no deja marca', async () => {
    const turnJournal = journal();
    const service = serviceWith({ turnJournal });
    let speech!: AbortSignal;
    for await (const _ of service.streamReplay.open(
      's',
      scope,
      {},
      async function* (_signal: unknown, _checkpoint: unknown, voice: AbortSignal) {
        speech = voice;
        yield { type: 'done' };
      },
    ));
    await service.silenceTurn(7, 's');
    expect(speech.aborted).toBe(true);
    expect(await turnJournal.silenceRequested(7, 's')).toBe(false);
  });

  it('quien no es dueño de la conversación no calla nada', async () => {
    const turnJournal = journal();
    const service = serviceWith({
      turnJournal,
      requireTurnOwner: jest.fn().mockRejectedValue(new Error('ajena')),
    });
    await expect(service.silenceTurn(7, 's')).rejects.toThrow('ajena');
    expect(await turnJournal.silenceRequested(7, 's')).toBe(false);
  });

  it('si habla otro proceso, ese se calla en un segundo, y solo esa respuesta', async () => {
    const turnJournal = journal();
    const speaking = serviceWith({ turnJournal });
    const voice = voiceTurn();
    const other = voiceTurn();
    speaking.watchSilence(7, 's', voice);
    speaking.watchSilence(7, 'otra', other);
    await jest.advanceTimersByTimeAsync(3_000);
    expect(voice.abort).not.toHaveBeenCalled();

    await serviceWith({ turnJournal }).silenceTurn(7, 's');
    await jest.advanceTimersByTimeAsync(1_000);
    expect(voice.abort).toHaveBeenCalledTimes(1);
    expect(other.abort).not.toHaveBeenCalled();

    // Nobody keeps watching once there is nothing left to silence.
    other.over = true;
    await jest.advanceTimersByTimeAsync(2_000);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('callar antes de que la voz arranque también vale', async () => {
    const turnJournal = journal();
    const service = serviceWith({ turnJournal });
    await service.silenceTurn(7, 's');
    const voice = voiceTurn();
    service.watchSilence(7, 's', voice);
    await jest.advanceTimersByTimeAsync(0);
    expect(voice.abort).toHaveBeenCalledTimes(1);
  });
});
