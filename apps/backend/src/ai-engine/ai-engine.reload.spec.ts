import { EventEmitter } from 'events';
import { EncryptionService } from '../common/services/encryption.service';
import { AI_CONFIGURATIONS_RELOADED } from './ai-config-security';
import { AI_CONFIGURATIONS_CHANNEL, AIEngineService } from './ai-engine.service';

/** Minimal Redis with working pub/sub, shared by the two "processes". */
class FakeBus {
  readonly subscribers = new Set<FakeSubscriber>();
  client() {
    return {
      duplicate: () => new FakeSubscriber(this),
      publish: jest.fn(async (channel: string, message: string) => {
        for (const s of this.subscribers) s.emit('message', channel, message);
      }),
    };
  }
}
class FakeSubscriber extends EventEmitter {
  constructor(private readonly bus: FakeBus) {
    super();
    setImmediate(() => this.emit('ready'));
  }
  async subscribe(channel: string) {
    expect(channel).toBe(AI_CONFIGURATIONS_CHANNEL);
    this.bus.subscribers.add(this);
  }
  disconnect() {
    this.bus.subscribers.delete(this);
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/** QUI-1479 — changing a saved key reaches the API and the worker at once. */
describe('AIEngineService configuration reload between processes', () => {
  const seal = (value: string) => new EncryptionService().encrypt(value);
  let row: any;
  let findMany: jest.Mock;
  let bus: FakeBus;
  let running: AIEngineService[];

  const boot = async () => {
    const redis = bus.client();
    const emitter = { emit: jest.fn() };
    const engine = new AIEngineService(
      { ai_engine_configs: { findMany } } as any,
      { get: jest.fn() } as any,
      redis as any,
      {} as any,
      emitter as any,
      {} as any,
      {} as any,
    );
    await engine.onModuleInit();
    engine.onApplicationBootstrap();
    await settle();
    running.push(engine);
    return { engine, emitter, redis };
  };
  const keyOf = (engine: AIEngineService) =>
    (engine as any).providers.get(1)?.client?.apiKey;

  beforeEach(() => {
    bus = new FakeBus();
    running = [];
    row = {
      id: 1,
      provider: 'Custom',
      sdk_type: 'openai_compatible',
      model_id: 'vendor/model',
      model_type: 'text',
      base_url: 'https://openrouter.ai/api/v1',
      api_key_ref: 'written-key',
      api_key_id: 5,
      saved_key: { id: 5, provider: 'openrouter', value_encrypted: null },
      is_default: true,
      settings: {},
    };
    findMany = jest.fn(async () => [row]);
  });
  afterEach(() => running.forEach((engine) => engine.onModuleDestroy()));

  it('updates the model in both processes without a restart', async () => {
    const api = await boot();
    const worker = await boot();
    expect(keyOf(api.engine)).toBe('written-key');
    expect(keyOf(worker.engine)).toBe('written-key');

    row = {
      ...row,
      saved_key: { ...row.saved_key, value_encrypted: seal('new-key') },
    };
    worker.emitter.emit.mockClear();
    await api.engine.reloadConfigurations();
    await settle();

    expect(keyOf(api.engine)).toBe('new-key');
    expect(keyOf(worker.engine)).toBe('new-key');
    expect(worker.emitter.emit).toHaveBeenCalledWith(AI_CONFIGURATIONS_RELOADED);
    // The announcement carries no key, and the worker does not answer it back.
    expect(JSON.stringify(api.redis.publish.mock.calls)).not.toContain('key-');
    expect(worker.redis.publish).not.toHaveBeenCalled();
  });

  it('keeps the working models when the read fails', async () => {
    const { engine } = await boot();
    findMany.mockRejectedValueOnce(new Error('db down'));
    await engine.reloadConfigurations();
    expect(keyOf(engine)).toBe('written-key');
  });

  it('does not fail the change when Redis cannot announce it', async () => {
    const { engine, redis } = await boot();
    redis.publish.mockRejectedValueOnce(new Error('redis down'));
    await expect(engine.reloadConfigurations()).resolves.toBeUndefined();
  });

  it('stops listening on shutdown', async () => {
    const { engine } = await boot();
    expect(bus.subscribers.size).toBe(1);
    engine.onModuleDestroy();
    expect(bus.subscribers.size).toBe(0);
  });
});
