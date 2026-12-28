import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { EncryptionService } from '../../../common/services/encryption.service';
import { AIApiKeysController } from './ai-api-keys.controller';
import { AIApiKeysService } from './ai-api-keys.service';
import { AIEngineConfigService } from './ai-engine.service';
import { CreateAIApiKeyDto } from './dto';

// Made-up values.
const OLD_KEY = 'fake-old-value-000000-OLD1';
const NEW_KEY = 'fake-new-value-000000-NEW2';

const encryption = new EncryptionService();

describe('Saved AI API keys (QUI-1479)', () => {
  let keys: any[];
  let configs: any[];
  let prisma: any;
  let audit: { log: jest.Mock };
  let aiEngine: { reloadConfigurations: jest.Mock; testProvider: jest.Mock };
  let service: AIApiKeysService;
  let models: AIEngineConfigService;
  let fetchMock: jest.SpyInstance;

  const withConfigs = (key: any) =>
    key && { ...key, configs: configs.filter((c) => c.api_key_id === key.id) };
  const matches = (row: any, where: any = {}) =>
    Object.entries(where).every(([field, cond]: [string, any]) => {
      if (cond && typeof cond === 'object') {
        if ('in' in cond) return cond.in.includes(row[field]);
        if ('not' in cond) return row[field] !== cond.not;
        if ('equals' in cond)
          return row[field].toLowerCase() === cond.equals.toLowerCase();
        return true;
      }
      return row[field] === cond;
    });
  const table = (rows: () => any[], view = (r: any) => r) => ({
    findMany: jest.fn(async ({ where }: any = {}) =>
      rows().filter((r) => matches(r, where)).map(view),
    ),
    findUnique: jest.fn(async ({ where }: any) =>
      where.id ? view(rows().find((r) => r.id === where.id)) ?? null : null,
    ),
    findFirst: jest.fn(async ({ where }: any) =>
      view(rows().find((r) => matches(r, where))) ?? null,
    ),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: rows().length + 1, ...data };
      rows().push(row);
      return view(row);
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = rows().find((r) => r.id === where.id);
      Object.assign(row, data);
      return view(row);
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows().filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
    delete: jest.fn(async ({ where }: any) => {
      rows().splice(rows().findIndex((r) => r.id === where.id), 1);
    }),
  });

  const key = (over: any = {}) => ({
    id: 1,
    name: 'OpenRouter principal',
    provider: 'openrouter',
    value_encrypted: null,
    last4: null,
    is_default: true,
    expires_at: null,
    last_tested_at: null,
    last_test_ok: null,
    value_updated_at: null,
    ...over,
  });
  const config = (id: number, over: any = {}) => ({
    id,
    provider: 'Custom',
    label: `Modelo ${id}`,
    model_id: `vendor/model-${id}`,
    sdk_type: 'openai_compatible',
    base_url: 'https://openrouter.ai/api/v1',
    api_key_ref: `written-key-${id}`,
    api_key_id: null,
    is_active: true,
    ...over,
  });
  const respond = (status: number, data?: unknown) =>
    fetchMock.mockResolvedValue({
      ok: status < 400,
      status,
      json: async () => ({ data }),
    } as any);

  beforeEach(() => {
    keys = [key()];
    configs = [config(1, { api_key_id: 1 }), config(2, { api_key_id: 1 })];
    prisma = {
      ai_api_keys: table(() => keys, withConfigs),
      ai_engine_configs: table(() => configs),
      // No model here serves an app that needs no-retention routing.
      ai_engine_applications: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((run: any) => run(prisma)),
    };
    audit = { log: jest.fn() };
    aiEngine = { reloadConfigurations: jest.fn(), testProvider: jest.fn() };
    service = new AIApiKeysService(
      prisma,
      audit as any,
      aiEngine as any,
      encryption,
    );
    models = new AIEngineConfigService(
      prisma,
      aiEngine as any,
      {} as any,
      {} as any,
      {} as any,
    );
    fetchMock = jest.spyOn(globalThis, 'fetch');
    respond(200, { expires_at: '2027-03-01T02:00:00Z' });
  });
  afterEach(() => jest.restoreAllMocks());

  it('is only for the super admin', () => {
    expect(Reflect.getMetadata('__guards__', AIApiKeysController)).toEqual([
      RolesGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, AIApiKeysController)).toEqual([
      UserRole.SUPER_ADMIN,
    ]);
  });

  it('changes the value once for every connected model and shows only 4 characters', async () => {
    const result = await service.update(1, { api_key: NEW_KEY }, 9);

    expect(encryption.decrypt(keys[0].value_encrypted)).toBe(NEW_KEY);
    expect(aiEngine.reloadConfigurations).toHaveBeenCalledTimes(1);
    expect(result.key).toMatchObject({
      last4: 'NEW2',
      status: 'ok',
      // Read from OpenRouter: 1 March 02:00 UTC is still 28 February in Bogotá.
      expires_at: '2027-02-28',
    });
    expect(result.key.models.map((m) => m.id)).toEqual([1, 2]);
    // The keys written on the models stay as they were.
    expect(configs.map((c) => c.api_key_ref)).toEqual([
      'written-key-1',
      'written-key-2',
    ]);
    const seen = JSON.stringify([
      result,
      await service.list(),
      await service.listModels(1),
      audit.log.mock.calls,
    ]);
    expect(seen).not.toContain(NEW_KEY);
    expect(seen).not.toContain('value_encrypted');
    expect(seen).not.toContain('written-key');
  });

  it('does not store a key OpenRouter rejects', async () => {
    keys[0].value_encrypted = encryption.encrypt(OLD_KEY);
    respond(401);
    await expect(
      service.update(1, { api_key: NEW_KEY }, 9),
    ).rejects.toMatchObject({ errorCode: 'AI_KEY_005' });
    expect(encryption.decrypt(keys[0].value_encrypted)).toBe(OLD_KEY);
    expect(aiEngine.reloadConfigurations).not.toHaveBeenCalled();
  });

  it('stores it untested, with the typed expiry, when OpenRouter does not answer', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    const { key: view, test } = await service.update(
      1,
      { api_key: NEW_KEY, expires_at: '2027-05-10' },
      9,
    );
    expect(view).toMatchObject({ status: 'untested', expires_at: '2027-05-10' });
    expect(test?.ok).toBeNull();
  });

  it('refuses to store when production has no encryption key', async () => {
    const env = { ...process.env };
    process.env.NODE_ENV = 'production';
    delete process.env.DIAN_ENCRYPTION_KEY;
    try {
      await expect(
        service.update(1, { api_key: NEW_KEY }, 9),
      ).rejects.toMatchObject({ errorCode: 'AI_KEY_002' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(keys[0].value_encrypted).toBeNull();
    } finally {
      process.env = env;
    }
  });

  it('empties a key so each model goes back to its own', async () => {
    keys[0] = key({ value_encrypted: encryption.encrypt(OLD_KEY), last4: 'OLD1' });
    const { key: view } = await service.update(1, { api_key: null }, 9);
    expect(view).toMatchObject({ status: 'empty', last4: null });
    expect(keys[0].value_encrypted).toBeNull();
    expect(aiEngine.reloadConfigurations).toHaveBeenCalled();
  });

  it('does not say it works when this server cannot read it', async () => {
    keys[0] = key({
      value_encrypted: 'v2:00:00:00:00',
      last4: 'OLD1',
      last_test_ok: true,
    });
    const listed = await service.list();
    expect(listed.keys[0]).toMatchObject({ status: 'unreadable', last4: 'OLD1' });
    expect(JSON.stringify(listed)).not.toContain('v2:00');

    keys[0].value_encrypted = encryption.encrypt(OLD_KEY);
    expect((await service.list()).keys[0].status).toBe('ok');
  });

  it('assigns several models at once and keeps their written key', async () => {
    keys.push(key({ id: 2, name: 'Otra', is_default: false }));
    configs.push(config(3));
    const { key: view } = await service.assign(2, [1, 3], 9);
    expect(view.models.map((m) => m.id)).toEqual([1, 3]);
    expect(configs[1].api_key_id).toBe(1);
    expect(configs[2].api_key_ref).toBe('written-key-3');
    expect(aiEngine.reloadConfigurations).toHaveBeenCalledTimes(1);
  });

  it('refuses a model of another provider, and assigns none', async () => {
    configs.push(config(3), config(4, { base_url: 'https://api.openai.com/v1' }));
    await expect(service.assign(1, [3, 4], 9)).rejects.toMatchObject({
      errorCode: 'AI_KEY_003',
    });
    expect(configs[2].api_key_id).toBeNull();
    expect((await service.listModels(1)).map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it('asks for the address of a model labelled OpenRouter that has none', async () => {
    keys.push(key({ id: 2, name: 'OpenAI', provider: 'openai' }));
    configs.push(config(3, { provider: 'OpenRouter', base_url: null }));
    for (const id of [1, 2]) {
      await expect(service.assign(id, [3], 9)).rejects.toMatchObject({
        errorCode: 'AI_KEY_003',
        message: expect.stringContaining('no tiene dirección'),
      });
      expect((await service.listModels(id)).map((m) => m.id)).not.toContain(3);
    }
    expect(configs[2].api_key_id).toBeNull();
  });

  it('does not delete a key in use, and names its models', async () => {
    await expect(service.remove(1, 9)).rejects.toMatchObject({
      errorCode: 'AI_KEY_004',
      message: expect.stringContaining('Modelo 1, Modelo 2'),
    });
    expect(keys).toHaveLength(1);
    configs.forEach((c) => (c.api_key_id = null));
    await service.remove(1, 9);
    expect(keys).toHaveLength(0);
  });

  it('keeps one default per provider', async () => {
    const second = await service.create(
      { name: 'Segunda', provider: 'openrouter' },
      9,
    );
    expect(second.key).toMatchObject({ is_default: false, status: 'empty' });
    const other = await service.create({ name: 'OpenAI', provider: 'openai' }, 9);
    expect(other.key.is_default).toBe(true);

    await service.update(2, { is_default: true }, 9);
    expect(keys.map((k) => k.is_default)).toEqual([false, true, true]);
  });

  it('tests a key of another provider through one model, without repeating it', async () => {
    configs = [1, 2].map((id) =>
      config(id, { api_key_id: 1, base_url: 'https://api.openai.com/v1' }),
    );
    keys = [
      key({
        provider: 'openai',
        value_encrypted: encryption.encrypt(OLD_KEY),
        last4: 'OLD1',
      }),
    ];
    aiEngine.testProvider.mockResolvedValue({
      success: false,
      message: `Incorrect API key provided: ${OLD_KEY}`,
    });
    const { key: view, test } = await service.test(1);
    expect(aiEngine.testProvider).toHaveBeenCalledTimes(1);
    expect(view.status).toBe('failed');
    expect(test?.message).not.toContain(OLD_KEY);
  });

  it.each([
    '404 The model `old-model` does not exist',
    '429 Rate limit reached for requests',
    'Connection error.',
  ])('does not blame the key when its model fails: %s', async (message) => {
    configs = [
      config(3, { api_key_id: 1, base_url: 'https://api.openai.com/v1' }),
    ];
    keys = [
      key({
        provider: 'openai',
        value_encrypted: encryption.encrypt(OLD_KEY),
        last4: 'OLD1',
      }),
    ];
    aiEngine.testProvider.mockResolvedValue({ success: false, message });
    const { key: view, test } = await service.test(1);
    expect(test?.ok).toBeNull();
    expect(view.status).toBe('untested');
  });

  it('does not prove a key with a model that does not use it', async () => {
    keys = [
      key({
        provider: 'openai',
        value_encrypted: encryption.encrypt(OLD_KEY),
        last4: 'OLD1',
      }),
    ];
    // Connected before its address was required: it answers with its own key.
    configs = [config(1, { api_key_id: 1, provider: 'OpenRouter', base_url: null })];
    aiEngine.testProvider.mockResolvedValue({ success: true, message: 'ok' });

    const { key: view, test } = await service.test(1);
    expect(aiEngine.testProvider).not.toHaveBeenCalled();
    expect(test?.ok).toBeNull();
    expect(view.status).toBe('untested');

    // Another connected model that does use it answers for the key.
    configs.push(
      config(2, { api_key_id: 1, base_url: 'https://api.openai.com/v1' }),
    );
    expect((await service.test(1)).test?.ok).toBe(true);
    expect(aiEngine.testProvider).toHaveBeenCalledWith(2);
  });

  describe('models', () => {
    const dto = {
      provider: 'Custom',
      sdk_type: 'openai_compatible',
      label: 'Nuevo',
      model_id: 'vendor/new',
      base_url: 'https://openrouter.ai/api/v1',
    } as any;

    it('connects a new model to the default key of its provider', async () => {
      expect((await models.create(dto)).api_key_id).toBe(1);
    });

    it('respects a written key, an explicit "none" and other providers', async () => {
      expect(
        (await models.create({ ...dto, api_key_ref: 'mine-0001' })).api_key_id,
      ).toBeNull();
      expect(
        (await models.create({ ...dto, api_key_id: null })).api_key_id,
      ).toBeNull();
      expect(
        (await models.create({ ...dto, base_url: null })).api_key_id,
      ).toBeNull();
    });

    it('gives no default key to a new model labelled OpenRouter without address', async () => {
      keys.push(key({ id: 2, name: 'OpenAI', provider: 'openai' }));
      expect(
        (await models.create({ ...dto, provider: 'OpenRouter', base_url: null }))
          .api_key_id,
      ).toBeNull();
    });

    it('does not move a connected model to another provider', async () => {
      await expect(
        models.update(1, { base_url: 'https://api.openai.com/v1' } as any),
      ).rejects.toMatchObject({ errorCode: 'AI_KEY_003' });
      await models.update(1, {
        base_url: 'https://api.openai.com/v1',
        api_key_id: null,
      } as any);
      expect(configs[0].api_key_id).toBeNull();
      expect(configs[0].api_key_ref).toBe('written-key-1');
    });
  });

  it('validates the pasted value', async () => {
    const errors = async (api_key: string) =>
      (
        await validate(
          plainToInstance(CreateAIApiKeyDto, {
            name: 'Clave',
            provider: 'openrouter',
            api_key,
          }),
        )
      ).length;
    expect(await errors(`  ${NEW_KEY}\n`)).toBe(0);
    expect(await errors('short')).toBe(1);
    expect(await errors('fake value with spaces 0000')).toBe(1);
    expect(await errors('****************NEW2')).toBe(1);
  });
});
