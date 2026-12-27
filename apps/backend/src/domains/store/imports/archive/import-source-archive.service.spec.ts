/* eslint-disable @typescript-eslint/no-explicit-any */
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { ARCHIVE_FILE as FILE, T0, buildArchiveWorld as build, hours, refused, sha, uuid } from './import-archive.world-spec';

/**
 * u6-01 · conservar el archivo original (D21 reemplaza D5;
 * odd/tasks/importador-universal.md §18.2; S14, S20, S25).
 *
 * Como dueño de una tienda que carga su inventario desde un Excel, quiero que
 * Vendix guarde ese archivo antes de cargar nada, para volver a descargarlo
 * tal como lo subí, y para que nada se cargue si no se pudo guardar.
 *
 * Pasos en pantalla: Revisar → «Importar» → con S3 caído leo «No pudimos
 * guardar tu archivo, así que no cargamos nada» y sigo en Revisar → intento de
 * nuevo y carga → semanas después descargo el mismo archivo.
 *
 * In memory: the real `S3Service` over a versioned bucket and the real
 * confirmation, release and retention services. What only Postgres shows (the
 * retry child against its parent, two stores) is in
 * `runs/import-run-control.service.spec.ts`.
 */

const INCOMPLETE = { code: 'upload_incomplete', message: expect.stringContaining('no terminó de subir') };

describe('Copia del original al confirmar (u6-01, D21)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('confirmar copia cada archivo a imports-archive/<org>/<tienda>/<public_id>/<source_id>, verificado y cifrado, antes de poner la carga en cola', async () => {
    const w = build();
    const run = w.run();
    const one = w.source(run, FILE);
    const two = w.source(run, Buffer.from('otro;archivo\n1;2\n'));
    w.hooks.before = (name) => {
      // Nothing was queued while S3 is still being written or read.
      if (name !== 'x') expect(w.rowOf('import_runs', run.id).status).toBe('ready');
    };
    const res = await w.confirm(run);
    expect(res).toEqual({ revision: 3, confirmed_revision: 3, status: 'queued' });
    expect(w.rowOf('import_runs', run.id).status).toBe('queued');
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
    for (const src of [one, two]) {
      const key = `imports-archive/2/4/${run.public_id}/${src.id}`;
      const [version] = w.bucket.versionsOf(key);
      expect(version.sse).toBe('AES256');
      expect(sha(version.body as Buffer)).toBe(src.sha256);
      expect(w.rowOf('import_sources', src.id)).toMatchObject({
        archive_key: key,
        archive_version_id: version.versionId,
        archived_at: expect.any(Date),
        // The working copy keeps the rules (and the clock) of u2-06.
        storage_status: 'stored',
        updated_at: run.created_at,
      });
    }
    expect(w.alerts.capture).not.toHaveBeenCalled();
  });

  it('«Guardar archivo» (save_only) se confirma igual: copia y pasa a la cola', async () => {
    const w = build();
    w.mode.confirm = 'save_only';
    const run = w.run();
    const src = w.source(run, FILE);
    await w.confirm(run);
    expect(w.archiveKeys()).toEqual([importSourceArchiveKey(run, src.id)]);
    expect(w.rowOf('import_runs', run.id)).toMatchObject({ status: 'queued', context: { confirm: { mode: 'save_only' } } });
  });

  it.each(['CopyObjectCommand', 'HeadObjectCommand', 'GetObjectCommand'])(
    'S3 no responde (%s): 503, sigue en ready, nada en cola, alerta al primer fallo; al volver S3 se reintenta y carga',
    async (broken) => {
      const w = build();
      const run = w.run();
      const src = w.source(run, FILE);
      w.hooks.before = (name) => {
        if (name === broken) throw new Error('S3 unavailable');
      };
      const error = await refused(w.confirm(run), 503, 'IMPORT_INFRA_UNAVAILABLE');
      expect((error.getResponse() as any).message).toBe(
        'No pudimos guardar tu archivo, así que no cargamos nada. Intenta de nuevo.',
      );
      expect(w.rowOf('import_runs', run.id)).toMatchObject({ status: 'ready', revision: 3 });
      expect(w.launcher.launch).not.toHaveBeenCalled();
      expect(w.rowOf('import_sources', src.id).archived_at).toBeNull();
      expect(w.alerts.capture).toHaveBeenCalledTimes(1);
      expect(w.alerts.capture.mock.calls[0][0]).toMatchObject({
        errorType: 'IMPORT_SOURCE_ARCHIVE_FAILED',
        severity: 'critical',
        storeId: 4,
      });
      w.hooks.before = undefined;
      await expect(w.confirm(run)).resolves.toMatchObject({ status: 'queued' });
      expect(w.archiveKeys()).toEqual([importSourceArchiveKey(run, src.id)]);
      expect(w.rowOf('import_sources', src.id).archived_at).toBeInstanceOf(Date);
    },
  );

  it('sin Redis tampoco se confirma: 503 y alerta', async () => {
    const w = build();
    const run = w.run();
    w.source(run, FILE);
    jest.spyOn(w.redis, 'set').mockRejectedValue(new Error('redis down'));
    await refused(w.confirm(run), 503, 'IMPORT_INFRA_UNAVAILABLE');
    expect(w.rowOf('import_runs', run.id).status).toBe('ready');
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
  });

  it('una copia que no quedó igual (tamaño o sha256) no cuenta: 503 y no carga', async () => {
    const w = build();
    const run = w.run();
    // The object in imports/ is not the file the row describes.
    const src = w.source(run, FILE, { sha256: 'f'.repeat(64) });
    await refused(w.confirm(run), 503);
    expect(w.rowOf('import_runs', run.id).status).toBe('ready');
    expect(w.rowOf('import_sources', src.id).archived_at).toBeNull();
  });

  it('doble clic: una sola copia, una sola versión y una sola carga', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    const results = await Promise.allSettled([w.confirm(run), w.confirm(run)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason.getStatus()).toBe(409);
    expect(w.bucket.versionsOf(importSourceArchiveKey(run, src.id))).toHaveLength(1);
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
    expect(w.rowOf('import_runs', run.id).status).toBe('queued');
    expect(w.alerts.capture).not.toHaveBeenCalled();
  });

  it('otro cambio gana la carrera (409): la copia queda y el reintento la reutiliza sin copiar otra vez', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    w.hooks.before = (name) => {
      if (name === 'GetObjectCommand') w.rowOf('import_runs', run.id).revision = 4;
    };
    await refused(w.confirm(run), 409, 'IMPORT_RUN_REVISION_CONFLICT');
    w.hooks.before = undefined;
    expect(w.archiveKeys()).toHaveLength(1);
    await w.confirm({ ...run, revision: 4 });
    const copies = w.bucket.sent.filter((c) => c.name === 'CopyObjectCommand');
    expect(copies).toHaveLength(1);
    expect(w.bucket.versionsOf(importSourceArchiveKey(run, src.id))).toHaveLength(1);
  });

  it('una copia a medias de un proceso caído se verifica y se reutiliza', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    const key = importSourceArchiveKey(run, src.id);
    await w.s3.copyObjectEncrypted(src.s3_key, key);
    w.rowOf('import_sources', src.id).archive_key = key;
    await w.confirm(run);
    expect(w.bucket.versionsOf(key)).toHaveLength(1);
    expect(w.rowOf('import_sources', src.id).archived_at).toBeInstanceOf(Date);
  });

  it('descartada en otra pestaña mientras se copia: 409, sin copia y sin alerta', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    w.hooks.before = async (name) => {
      if (name !== 'GetObjectCommand') return;
      w.hooks.before = undefined;
      w.rowOf('import_runs', run.id).status = 'cancelled';
      await w.release.onRunFinished({ run_id: run.id, store_id: 4 } as any);
    };
    await refused(w.confirm(run), 409, 'IMPORT_RUN_STATE_CONFLICT');
    expect(w.bucket.versionsOf(importSourceArchiveKey(run, src.id))).toHaveLength(0);
    expect(w.launcher.launch).not.toHaveBeenCalled();
    expect(w.alerts.capture).not.toHaveBeenCalled();
  });

  it('un archivo que ya no está en imports/ no se carga: pide subirlo de nuevo', async () => {
    const w = build();
    const run = w.run();
    w.source(run, FILE, { s3_key: null, storage_status: 'deleted', delete_reason: 'max_age' });
    const error = await refused(w.confirm(run), 409);
    expect((error.getResponse() as any).message).toContain('Súbelo de nuevo');
    expect(w.rowOf('import_runs', run.id).status).toBe('ready');
  });

  it('una subida que el navegador nunca terminó no bloquea la carga de los demás archivos', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    const pending = w.source(run, Buffer.from('x'), { s3_key: 'imports/2/4/nunca/llego', storage_status: 'pending_upload' });
    const res = await w.confirm(run);
    expect(w.archiveKeys()).toEqual([importSourceArchiveKey(run, src.id)]);
    expect(w.rowOf('import_sources', pending.id).archive_key).toBeNull();
    expect(res.notices).toEqual([INCOMPLETE]);
  });

  it('una que llegó pero no pasó su verificación tampoco: el análisis no la leyó (u6-21a)', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    const other = w.source(run, Buffer.from('otro archivo'), { sha256: '0'.repeat(64), storage_status: 'pending_upload' });
    const res = await w.confirm(run);
    expect(res).toMatchObject({ status: 'queued', notices: [INCOMPLETE] });
    expect(w.archiveKeys()).toEqual([importSourceArchiveKey(run, src.id)]);
    expect(w.rowOf('import_sources', other.id).archive_key).toBeNull();
    expect(w.alerts.capture).not.toHaveBeenCalled();
  });

  describe('la copia heredada de un reintento', () => {
    const child = () => {
      const w = build();
      const parent = w.run({ status: 'completed' });
      const run = w.run({ parent_run_id: parent.id });
      const archive_key = importSourceArchiveKey(parent, 77);
      const src = w.source(run, FILE, { s3_key: null, storage_status: 'deleted', archive_key, archived_at: T0 });
      return { w, run, src, archive_key };
    };

    it('ya no existe en S3: dice qué hacer y alerta una sola vez, aunque se intente tres', async () => {
      const { w, run } = child();
      for (let i = 0; i < 3; i++) {
        const error = await refused(w.confirm(run), 409, 'IMPORT_RUN_STATE_CONFLICT');
        const { message } = error.getResponse() as any;
        expect(message).toContain('elimine su archivo original');
        expect(message).not.toContain('Intenta de nuevo');
      }
      expect(w.rowOf('import_runs', run.id)).toMatchObject({ status: 'ready', revision: 3 });
      expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    });

    it('cuando el dueño elimina el original de la importación de origen, se carga con aviso', async () => {
      const { w, run, src } = child();
      await refused(w.confirm(run), 409);
      w.rowOf('import_sources', src.id).archive_deleted_at = new Date();
      expect(await w.confirm(run)).toMatchObject({ status: 'queued', notices: [expect.objectContaining({ code: 'original_deleted' })] });
    });

    it('S3 no responde: es otro problema, «Intenta de nuevo»', async () => {
      const { w, run, archive_key } = child();
      w.bucket.seed(archive_key, FILE);
      w.hooks.before = () => {
        throw new Error('S3 unavailable');
      };
      const error = await refused(w.confirm(run), 503, 'IMPORT_INFRA_UNAVAILABLE');
      expect((error.getResponse() as any).message).toContain('Intenta de nuevo');
      w.hooks.before = undefined;
      expect(await w.confirm(run)).toMatchObject({ status: 'queued' });
      expect(w.bucket.versionsOf(archive_key)).toHaveLength(1);
    });
  });
});

describe('Qué copia se conserva y cuál se borra (u6-01, D21)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: T0, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const finish = (w: ReturnType<typeof build>, run: any, status: string, extra: Record<string, unknown> = {}) => {
    Object.assign(w.rowOf('import_runs', run.id), { status, updated_at: new Date(), ...extra });
    return Promise.all([
      w.release.onRunFinished({ run_id: run.id, store_id: run.store_id } as any),
      w.disposal.onRunFinished({ run_id: run.id, store_id: run.store_id } as any),
    ]);
  };

  it('confirmar a las 71 h y terminar a las 80 h: se va la copia de trabajo y el original queda idéntico', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    jest.setSystemTime(hours(71));
    await w.confirm(run);
    jest.setSystemTime(hours(73));
    // The 72 h cap takes the working copy even while the load is queued.
    await w.cleanup.sweep(new Date());
    expect(w.bucket.versionsOf(src.s3_key)).toHaveLength(0);
    jest.setSystemTime(hours(80));
    await finish(w, run, 'completed', { completed_at: hours(80) });
    jest.setSystemTime(hours(24 * 60));
    await w.cleanup.sweep(new Date());
    const [kept] = w.bucket.versionsOf(importSourceArchiveKey(run, src.id));
    expect(sha(kept.body as Buffer)).toBe(sha(FILE));
  });

  it.each([
    ['cancelar en cola', 'cancelled', null],
    ['vencer', 'expired', null],
    ['un análisis que falló', 'failed', 'analysis_failed'],
  ])('%s borra la copia, con todas sus versiones', async (_what, status, failure_code) => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    await w.confirm(run);
    const key = importSourceArchiveKey(run, src.id);
    w.bucket.seed(key, Buffer.from('versión vieja'));
    await finish(w, run, status, { failure_code });
    expect(w.bucket.versionsOf(key)).toHaveLength(0);
    expect(w.rowOf('import_sources', src.id)).toMatchObject({ archive_key: null, archive_version_id: null, archived_at: null });
  });

  it.each([
    ['completed', null],
    ['partial', null],
    ['reverted', null],
    ['failed', 'apply_nothing_applied'],
  ])('%s (%s) conserva la copia, también en los barridos', async (status, failure_code) => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    await w.confirm(run);
    await finish(w, run, status, { failure_code });
    jest.setSystemTime(hours(24 * 30));
    await w.cleanup.sweep(new Date());
    expect(w.archiveKeys()).toEqual([importSourceArchiveKey(run, src.id)]);
    expect(w.rowOf('import_sources', src.id).archived_at).toBeInstanceOf(Date);
  });

  it('S3 caído al cancelar: el barrido la borra después y alerta si sigue fallando', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    await w.confirm(run);
    w.hooks.before = () => {
      throw new Error('S3 unavailable');
    };
    await finish(w, run, 'cancelled');
    expect(w.rowOf('import_sources', src.id).archive_key).not.toBeNull();
    expect(w.alerts.capture).not.toHaveBeenCalled();
    jest.setSystemTime(hours(6));
    await expect(w.release.sweep(new Date())).resolves.toEqual({ released: 0, failed: 1 });
    expect(w.alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({ errorType: 'IMPORT_SOURCE_ARCHIVE_DELETE_FAILED' }),
    );
    w.hooks.before = undefined;
    const summary = await w.cleanup.sweep(new Date());
    expect(summary).toMatchObject({ archives_released: 1, archives_failed: 0, errors: [] });
    expect(w.archiveKeys()).toEqual([]);
  });

  it('una copia sin verificar de un run recién cancelado se busca otra vez en el barrido', async () => {
    const w = build();
    const run = w.run();
    const src = w.source(run, FILE);
    const key = importSourceArchiveKey(run, src.id);
    w.rowOf('import_sources', src.id).archive_key = key;
    await finish(w, run, 'cancelled');
    // The confirmation that was copying writes the object after the release.
    w.bucket.seed(key, FILE);
    expect(w.rowOf('import_sources', src.id).archive_key).toBe(key);
    jest.setSystemTime(hours(1));
    await w.cleanup.sweep(new Date());
    expect(w.bucket.versionsOf(key)).toHaveLength(0);
    expect(w.rowOf('import_sources', src.id).archive_key).toBeNull();
  });

  it('borrar la copia de la fuente 12 no toca la de la 123', async () => {
    const w = build();
    const run = w.run();
    w.source(run, FILE, { id: 12 });
    const other = w.run();
    await w.confirm(run);
    const near = `${importSourceArchiveKey(run, 12)}3`;
    w.bucket.seed(near, FILE);
    await finish(w, run, 'cancelled');
    expect(other).toBeDefined();
    expect(w.archiveKeys()).toEqual([near]);
  });

  it('«Dividir»: una copia por grupo; cancelar una parte no la borra mientras la otra la use', async () => {
    const w = build();
    const group = uuid();
    const one = w.run({ split_group_id: group });
    const two = w.run({ split_group_id: group });
    const s1 = w.source(one, FILE);
    const s2 = w.source(two, FILE, { s3_key: s1.s3_key });
    await w.confirm(one);
    await w.confirm(two);
    const key = importSourceArchiveKey(one, s1.id);
    expect(w.archiveKeys()).toEqual([key]);
    expect(w.rowOf('import_sources', s2.id).archive_key).toBe(key);
    await finish(w, one, 'cancelled');
    expect(w.archiveKeys()).toEqual([key]);
    expect(w.rowOf('import_sources', s1.id).archive_key).toBeNull();
    await finish(w, two, 'cancelled');
    expect(w.archiveKeys()).toEqual([]);
  });
});
