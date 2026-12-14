import { ErrorCodes } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { FakeWorkflowDb } from '../../../../testing/workflows/fake-workflow-prisma';
import { WorkflowSecretsService } from './workflow-secrets.service';

const encryption = {
  encrypt: (v: string) => `enc(${Buffer.from(v).toString('base64')})`,
  decrypt: (v: string) => Buffer.from(v.slice(4, -1), 'base64').toString(),
};

const as = <T>(store_id: number, fn: () => Promise<T>) =>
  RequestContextService.runIsolated(
    {
      store_id,
      organization_id: 1,
      user_id: 7,
      is_super_admin: false,
      is_owner: false,
    },
    fn,
  );

describe('WorkflowSecretsService', () => {
  let db: FakeWorkflowDb;
  let secrets: WorkflowSecretsService;

  beforeEach(() => {
    db = new FakeWorkflowDb();
    secrets = new WorkflowSecretsService(db.asStorePrisma(), encryption as never);
  });

  const publishUsing = (storeId: number, key: string, text: string, status = 'active') => {
    const def = db.insert('workflow_definitions', {
      organization_id: 1,
      store_id: storeId,
      key,
      name: `Flujo ${key}`,
      status,
    });
    const v = db.insert('workflow_versions', {
      store_id: storeId,
      definition_id: def.id,
      version: 1,
      definition: { stages: [{ on_enter: [{ map: { headers: text } }] }] },
    });
    def.published_version_id = v.id;
  };

  it('crea sin devolver el valor, lo guarda cifrado y la lista solo trae nombres', async () => {
    const created = await as(1, () =>
      secrets.create({ name: 'CRM_TOKEN', value: 'tok_abc', description: 'CRM' }),
    );
    expect(created).toMatchObject({ name: 'CRM_TOKEN', description: 'CRM' });
    expect(JSON.stringify(created)).not.toContain('tok_abc');
    expect(JSON.stringify(created)).not.toContain('value_enc');
    expect(db.table('workflow_secrets')[0].value_enc).toBe(encryption.encrypt('tok_abc'));

    const list = await as(1, () => secrets.list());
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toMatch(/tok_abc|enc\(|value/);
  });

  it('un nombre repetido en la tienda responde 409', async () => {
    await as(1, () => secrets.create({ name: 'A', value: 'x' }));
    // The fake has no unique index: emulate the one of the table.
    const spy = jest
      .spyOn(db.asStorePrisma().workflow_secrets, 'create')
      .mockRejectedValue({ code: 'P2002' });
    secrets = new WorkflowSecretsService(
      { workflow_secrets: { create: spy } } as never,
      encryption as never,
    );
    await expect(as(1, () => secrets.create({ name: 'A', value: 'y' }))).rejects.toMatchObject({
      errorCode: ErrorCodes.WORKFLOW_SECRET_DUPLICATE.code,
      response: { error_code: 'WORKFLOW_SECRET_DUPLICATE' },
    });
  });

  it('reemplaza valor y descripción; un id de otra tienda es 404', async () => {
    const mine = await as(1, () => secrets.create({ name: 'A', value: 'old' }));
    const updated = await as(1, () => secrets.replace(mine.id, { value: 'new', description: 'd' }));
    expect(updated).toMatchObject({ name: 'A', description: 'd' });
    expect(db.table('workflow_secrets')[0].value_enc).toBe(encryption.encrypt('new'));
    await expect(as(2, () => secrets.replace(mine.id, { value: 'hack' }))).rejects.toMatchObject({
      errorCode: 'WORKFLOW_SECRET_NOT_FOUND',
    });
    await expect(as(2, () => secrets.remove(mine.id))).rejects.toMatchObject({
      errorCode: 'WORKFLOW_SECRET_NOT_FOUND',
    });
    expect(db.table('workflow_secrets')).toHaveLength(1);
    expect(await as(2, () => secrets.list())).toEqual([]);
  });

  it('borra de verdad si ningún flujo publicado lo usa', async () => {
    const s = await as(1, () => secrets.create({ name: 'FREE', value: 'x' }));
    await as(1, () => secrets.remove(s.id));
    expect(db.table('workflow_secrets')).toHaveLength(0);
  });

  it('no borra un secreto usado por un flujo publicado activo y lista los flujos (409)', async () => {
    const s = await as(1, () => secrets.create({ name: 'CRM_TOKEN', value: 'x' }));
    publishUsing(1, 'crm', 'Authorization: Bearer {{ secrets.CRM_TOKEN }}');
    publishUsing(1, 'otro', 'X: {{secrets.OTHER}}');
    publishUsing(1, 'apagado', 'X: {{secrets.CRM_TOKEN}}', 'archived');
    const e = await as(1, () => secrets.remove(s.id)).catch((x) => x);
    expect(e.errorCode).toBe('WORKFLOW_SECRET_IN_USE');
    expect(e.getStatus()).toBe(409);
    expect(e.response.details.flows).toEqual([{ key: 'crm', name: 'Flujo crm' }]);
    expect(db.table('workflow_secrets')).toHaveLength(1);
  });

  it('review r1 H6 · no borra una API key ni un secreto de firma que un flujo publicado usa por nombre', async () => {
    const key = await as(1, () =>
      secrets.create({
        name: 'ALEGRA_KEY',
        value: 'x_123456',
        kind: 'api_key',
        meta: { placement: 'bearer', allowed_host: 'api.alegra.com' },
      } as never),
    );
    const firma = await as(1, () => secrets.create({ name: 'FIRMA', value: 'y' }));
    const publishMap = (k: string, map: Record<string, unknown>) => {
      const def = db.insert('workflow_definitions', { organization_id: 1, store_id: 1, key: k, name: `Flujo ${k}`, status: 'active' });
      const v = db.insert('workflow_versions', {
        store_id: 1,
        definition_id: def.id,
        version: 1,
        definition: { stages: [{ on_enter: [{ action: 'x', map }] }] },
      });
      def.published_version_id = v.id;
    };
    publishMap('http', { url: 'https://api.alegra.com/x', credential: 'ALEGRA_KEY' });
    publishMap('hook', { url: 'https://h.example.com', signing_secret: 'FIRMA' });
    for (const s of [key, firma]) {
      const e = await as(1, () => secrets.remove(s.id)).catch((x) => x);
      expect(e.errorCode).toBe('WORKFLOW_SECRET_IN_USE');
    }
    expect(db.table('workflow_secrets')).toHaveLength(2);
  });

  it('QUI-1225 · una API key nunca se resuelve como {{secrets.X}} (solo por el campo Credencial)', async () => {
    await as(1, () => secrets.create({ name: 'S', value: 'vs' }));
    await as(1, () =>
      secrets.create({
        name: 'K',
        value: 'vk_12345',
        kind: 'api_key',
        meta: { placement: 'bearer', allowed_host: 'api.alegra.com' },
      } as never),
    );
    const got = await as(1, () => secrets.resolveMany(1, ['S', 'K']));
    expect([...got.entries()]).toEqual([['S', 'vs']]);
    const key = await as(1, () => secrets.resolveCredential(1, 'K'));
    expect(key).toMatchObject({ kind: 'api_key', value: 'vk_12345', meta: { allowed_host: 'api.alegra.com' } });
  });

  it('resolveMany descifra solo los pedidos de esa tienda y marca last_used_at', async () => {
    await as(1, () => secrets.create({ name: 'A', value: 'va' }));
    await as(1, () => secrets.create({ name: 'B', value: 'vb' }));
    await as(2, () => secrets.create({ name: 'A', value: 'otra-tienda' }));
    const got = await as(1, () => secrets.resolveMany(1, ['A', 'ZZZ']));
    expect([...got.entries()]).toEqual([['A', 'va']]);
    const rows = db.table('workflow_secrets');
    expect(rows.find((r) => r.store_id === 1 && r.name === 'A')!.last_used_at).toBeInstanceOf(Date);
    expect(rows.find((r) => r.store_id === 1 && r.name === 'B')!.last_used_at ?? null).toBeNull();
    expect(rows.find((r) => r.store_id === 2)!.last_used_at ?? null).toBeNull();
  });

  describe('kind y meta (api_key)', () => {
    const meta = { placement: 'header', param_name: 'X-Api-Key', allowed_host: ' API.Ejemplo.com ' };

    it('crea una api_key con meta normalizada y nunca devuelve el valor ni value_enc', async () => {
      const created = await as(1, () =>
        secrets.create({ name: 'CRM_KEY', value: 'key_123456', kind: 'api_key', meta }),
      );
      expect(created).toMatchObject({
        name: 'CRM_KEY',
        kind: 'api_key',
        meta: { placement: 'header', param_name: 'X-Api-Key', allowed_host: 'api.ejemplo.com' },
      });
      expect(JSON.stringify(created)).not.toMatch(/key_123456|value_enc|enc\(/);
      const list = await as(1, () => secrets.list());
      expect((list as Array<{ kind: string }>)[0]).toMatchObject({ kind: 'api_key' });
      expect(JSON.stringify(list)).not.toMatch(/key_123456|value_enc|enc\(/);
    });

    it('por defecto es secret sin meta', async () => {
      const created = await as(1, () => secrets.create({ name: 'S', value: 'x' }));
      expect(created).toMatchObject({ kind: 'secret' });
      expect(created.meta ?? null).toBeNull();
    });

    it.each([
      ['sin meta', undefined],
      ['placement inválido', { placement: 'cookie', allowed_host: 'api.ejemplo.com' }],
      ['header sin param_name', { placement: 'header', allowed_host: 'api.ejemplo.com' }],
      ['param_name inválido', { placement: 'query', param_name: 'a b', allowed_host: 'api.ejemplo.com' }],
      ['host con esquema', { placement: 'bearer', allowed_host: 'https://api.ejemplo.com' }],
      ['host con ruta', { placement: 'bearer', allowed_host: 'api.ejemplo.com/v1' }],
      ['host sin punto', { placement: 'bearer', allowed_host: 'localhost' }],
      ['bearer con param_name', { placement: 'bearer', param_name: 'X', allowed_host: 'api.ejemplo.com' }],
    ])('rechaza una api_key %s', async (_label, bad) => {
      await expect(
        as(1, () => secrets.create({ name: 'K', value: 'x', kind: 'api_key', meta: bad as never })),
      ).rejects.toMatchObject({ status: 400 });
      expect(db.table('workflow_secrets')).toHaveLength(0);
    });

    it('review r2 H9/H10 · una API key corta o hacia un dominio compartido se rechaza; un secreto corto sigue valiendo', async () => {
      const meta = { placement: 'bearer', allowed_host: 'api.ejemplo.com' };
      await expect(
        as(1, () => secrets.create({ name: 'K', value: 'corta12', kind: 'api_key', meta } as never)),
      ).rejects.toThrow('La API key debe tener al menos 8 caracteres.');
      for (const allowed_host of ['github.io', 'com.co', 'AMAZONAWS.com']) {
        await expect(
          as(1, () =>
            secrets.create({ name: 'K', value: 'key_12345', kind: 'api_key', meta: { placement: 'bearer', allowed_host } } as never),
          ),
        ).rejects.toThrow('Ese dominio es compartido por muchos sitios');
      }
      // A subdomain of a shared domain names one tenant: allowed.
      await expect(
        as(1, () =>
          secrets.create({ name: 'K', value: 'key_12345', kind: 'api_key', meta: { placement: 'bearer', allowed_host: 'mi-app.github.io' } } as never),
        ),
      ).resolves.toMatchObject({ meta: { allowed_host: 'mi-app.github.io' } });
      const plain = await as(1, () => secrets.create({ name: 'S', value: 'x' }));
      // Replacing the value of an API key checks the length too.
      const k = await as(1, () => secrets.create({ name: 'K2', value: 'key_12345', kind: 'api_key', meta } as never));
      await expect(as(1, () => secrets.replace(k.id, { value: 'abc' }))).rejects.toThrow('al menos 8');
      await expect(as(1, () => secrets.replace(plain.id, { value: 'y' }))).resolves.toBeTruthy();
    });

    it('rechaza meta en un secret y un kind desconocido', async () => {
      await expect(
        as(1, () => secrets.create({ name: 'K', value: 'x', meta })),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        as(1, () => secrets.create({ name: 'K', value: 'x', kind: 'otro' })),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('al editar, pasar a api_key exige meta y el valor; la descripción sola no los pide', async () => {
      const s = await as(1, () => secrets.create({ name: 'K', value: 'v1' }));
      await expect(
        as(1, () => secrets.replace(s.id, { kind: 'api_key' })),
      ).rejects.toMatchObject({ status: 400 });
      const meta = { placement: 'bearer', allowed_host: 'api.ejemplo.com' };
      await expect(
        as(1, () => secrets.replace(s.id, { kind: 'api_key', meta })),
      ).rejects.toMatchObject({ status: 400 });
      const upd = await as(1, () => secrets.replace(s.id, { kind: 'api_key', meta, value: 'v2_12345' }));
      expect(upd).toMatchObject({ kind: 'api_key', meta: { placement: 'bearer' } });
      expect(db.table('workflow_secrets')[0].value_enc).toBe(encryption.encrypt('v2_12345'));
      const again = await as(1, () => secrets.replace(s.id, { description: 'solo texto' }));
      expect(again).toMatchObject({ kind: 'api_key', description: 'solo texto' });
    });

    it('nadie redirige una API key sin conocer su valor (dominio, lugar o tipo)', async () => {
      const k = await as(1, () =>
        secrets.create({
          name: 'K',
          value: 'key_abcd',
          kind: 'api_key',
          meta: { placement: 'bearer', allowed_host: 'api.ejemplo.com' },
        }),
      );
      for (const change of [
        { meta: { placement: 'bearer', allowed_host: 'evil.com' } },
        { meta: { placement: 'query', param_name: 'k', allowed_host: 'api.ejemplo.com' } },
        { kind: 'secret' },
      ]) {
        await expect(as(1, () => secrets.replace(k.id, change as never))).rejects.toMatchObject({ status: 400 });
      }
      // Same settings again: nothing is redirected, no value needed.
      await expect(
        as(1, () =>
          secrets.replace(k.id, { meta: { placement: 'bearer', allowed_host: 'API.ejemplo.com' } } as never),
        ),
      ).resolves.toMatchObject({ meta: { allowed_host: 'api.ejemplo.com' } });
      const moved = await as(1, () =>
        secrets.replace(k.id, { meta: { placement: 'bearer', allowed_host: 'api.otro.com' }, value: 'key_new1' } as never),
      );
      expect(moved).toMatchObject({ meta: { allowed_host: 'api.otro.com' } });
    });

    it('resolveCredential descifra, trae kind y meta, marca last_used_at y respeta la tienda', async () => {
      await as(1, () =>
        secrets.create({
          name: 'K',
          value: 'key_abcd',
          kind: 'api_key',
          meta: { placement: 'query', param_name: 'api_key', allowed_host: 'api.ejemplo.com' },
        }),
      );
      await as(1, () => secrets.create({ name: 'S', value: 'plain' }));
      const k = await as(1, () => secrets.resolveCredential(1, 'K'));
      expect(k).toEqual({
        name: 'K',
        kind: 'api_key',
        value: 'key_abcd',
        meta: { placement: 'query', param_name: 'api_key', allowed_host: 'api.ejemplo.com' },
      });
      expect(db.table('workflow_secrets').find((r) => r.name === 'K')!.last_used_at).toBeInstanceOf(Date);
      expect(await as(1, () => secrets.resolveCredential(1, 'S'))).toMatchObject({
        kind: 'secret',
        meta: null,
      });
      expect(await as(2, () => secrets.resolveCredential(2, 'K'))).toBeNull();
    });
  });
});
