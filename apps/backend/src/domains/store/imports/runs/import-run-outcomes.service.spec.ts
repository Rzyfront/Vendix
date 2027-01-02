/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter2 } from '@nestjs/event-emitter';
import { importCancelKey } from '../contracts/imports-contract';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { FakeRedis } from '../apply/import-apply.fakes-spec';
import { IMPORT_PERIOD_MOVED_EVENT, IMPORT_RUN_FINISHED_EVENT } from './import-run-events';
import { importRunMoveFinishes, type ImportRunMove } from './import-run-hooks';
import {
  IMPORT_STAGING_DELETE_CHUNK,
  ImportRunOutcomesService,
  importCompletedText,
  importNeedsReviewText,
  importRunDetailUrl,
} from './import-run-outcomes.service';

/**
 * u2-07 · the bell and the end event of a run (§13.1, §10.3).
 *
 * Como persona que inició una importación, quiero que la campana me avise
 * cuando el análisis queda listo para revisar y cuando termina la carga —y
 * que a nadie más de la tienda le llegue—, para poder salir de la pantalla
 * sin perder mi borrador.
 *
 * Pasos: subir un archivo → salir → al terminar el análisis aparece
 * «Importación #N lista para revisar» en mi campana (una sola vez) → confirmar
 * → al terminar aparece «Importación #N terminada»; otra persona de la tienda
 * no ve ninguno de los dos.
 */

const STORE = 7;
const AUTHOR = 42;
const PUBLIC_ID = '0b1e8a52-6a3c-4c7e-9d3a-2f1c7c1d9e01';

function build(run: Record<string, any> = {}, repeated: string[] = []) {
  const row = {
    id: 500,
    public_id: PUBLIC_ID,
    number: 12,
    user_id: AUTHOR,
    store_id: STORE,
    revision: 3,
    completed_at: null as Date | null,
    apply_job_id: null as string | null,
    counters: { created: 8, updated: 2, errors: 1 },
    vex_row_reservation: null as unknown,
    ...run,
  };
  const db = {
    // `DELETE … LIMIT chunk` of the staging of a cancelled load.
    $executeRaw: jest.fn(async () => 0),
    import_runs: {
      updateMany: jest.fn(async () => ({ count: 1 })),
      findFirst: jest.fn(async ({ where }: any) => (where.id === row.id && where.store_id === row.store_id ? { ...row } : null)),
    },
    /** Codes of the repeated rows of the run. */
    import_row_outcomes: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.run_id === row.id && where.store_id === row.store_id && repeated.some((code) => where.failure_code.in.includes(code)) ? { run_id: row.id } : null,
      ),
    },
    // `SET vex_row_reservation = NULL … RETURNING prev` of the real statement.
    $queryRaw: jest.fn(async () => {
      if (row.vex_row_reservation === null) return [];
      const prev = row.vex_row_reservation;
      row.vex_row_reservation = null;
      return [{ vex_row_reservation: prev }];
    }),
  };
  const prisma = { withoutScope: () => db };
  const dispatcher = { notify: jest.fn(async () => []) };
  const events = new EventEmitter2();
  const finished: any[] = [];
  events.on(IMPORT_RUN_FINISHED_EVENT, (e) => finished.push(e));
  const redis = new FakeRedis();
  const aiLane = { removeResume: jest.fn(async () => true) };
  const service = new ImportRunOutcomesService(prisma as any, dispatcher as any, events, redis as any, aiLane as any);
  return { service, aiLane, dispatcher, finished, redis, row, db };
}

const move = (over: Partial<ImportRunMove>): ImportRunMove => ({
  run_id: 500,
  store_id: STORE,
  from: { status: 'analyzing' },
  to: { status: 'ready' },
  sets_completion: false,
  ...over,
});

describe('ImportRunOutcomesService (u2-07)', () => {
  it('analyzing → ready: una notificación import_needs_review solo a quien inició; repetir la misma revisión no repite', async () => {
    const { service, dispatcher } = build();
    await service.afterMove(move({}));
    await service.afterMove(move({}));
    expect(dispatcher.notify).toHaveBeenCalledTimes(1);
    expect(dispatcher.notify).toHaveBeenCalledWith({
      store_id: STORE,
      user_ids: [AUTHOR],
      type: 'import_needs_review',
      title: 'Importación #12 lista para revisar',
      body: 'Tu importación está lista para revisar',
      dedupe_key: `import_needs_review:${PUBLIC_ID}:3:review`,
      data: expect.objectContaining({ public_id: PUBLIC_ID, icon: 'help-circle', url: importRunDetailUrl(PUBLIC_ID) }),
    });
  });

  it('analyzing → needs_input: el texto sigue al motivo y cada motivo avisa una vez', async () => {
    const { service, dispatcher } = build();
    await service.afterMove(move({ to: { status: 'needs_input', needs_input_reason: 'ai_consent' } }));
    await service.afterMove(move({ to: { status: 'needs_input', needs_input_reason: 'decisions' } }));
    await service.afterMove(move({ to: { status: 'needs_input', needs_input_reason: 'decisions' } }));
    const calls = dispatcher.notify.mock.calls.map((c: any[]) => c[0]);
    expect(calls.map((c) => [c.title, c.body])).toEqual([
      ['Importación #12 necesita tu permiso para usar IA', 'Tu importación necesita tu permiso para usar IA'],
      ['Importación #12 lista para revisar', 'Tu importación está lista para revisar'],
    ]);
    expect(importNeedsReviewText(4, 'ai_quota').body).toBe('La lectura con IA de tu importación se pausó');
    expect(importNeedsReviewText(4, 'subscription_state').body).toBe('La lectura con IA de tu importación se pausó');
  });

  it('descartar o vencer una pausa por saldo de IA quita el job de reanudación programada de esa pausa (§13.3, u4-05)', async () => {
    const paused = { status: 'needs_input', needs_input_reason: 'ai_quota' } as const;
    for (const status of ['cancelled', 'expired'] as const) {
      const { service, aiLane } = build({ ai_pause_seq: 2 });
      await service.afterMove(move({ from: paused, to: { status } }));
      expect(aiLane.removeResume.mock.calls).toEqual([[PUBLIC_ID, 2]]);
    }
    // Other motives have no scheduled resume; resuming removes its own.
    const { service, aiLane } = build({ ai_pause_seq: 2 });
    await service.afterMove(move({ from: { status: 'needs_input', needs_input_reason: 'decisions' }, to: { status: 'cancelled' } }));
    await service.afterMove(move({ from: paused, to: { status: 'analyzing' } }));
    expect(aiLane.removeResume).not.toHaveBeenCalled();
  });

  it('si la cola no deja quitar ese job, el resto del cierre sigue igual (la barrera del job lo detiene)', async () => {
    const { service, aiLane, finished } = build({ ai_pause_seq: 1 });
    aiLane.removeResume.mockRejectedValue(new Error('redis'));
    await service.afterMove(move({ from: { status: 'needs_input', needs_input_reason: 'ai_quota' }, to: { status: 'cancelled' } }));
    expect(finished).toHaveLength(1);
  });

  describe('un libro de asientos por periodos (u6-12)', () => {
    const part = (split_part: number, periods: object, over: Record<string, any> = {}) => {
      const built = build({ split_group_id: 'g', split_part, context: { periods }, ...over });
      const moved: any[] = [];
      (built.service as any).events.on(IMPORT_PERIOD_MOVED_EVENT, (e: any) => moved.push(e));
      return { ...built, moved, next: (n: number) => Object.assign(built.db.import_runs, { count: jest.fn(async () => n) }) };
    };

    it('la parte que sigue sola no pide revisión; la que se detuvo, sí', async () => {
      const alone = part(2, { auto_revision: 3 });
      await alone.service.afterMove(move({}));
      expect(alone.dispatcher.notify).not.toHaveBeenCalled();
      expect(alone.moved).toEqual([{ store_id: STORE, split_group_id: 'g' }]);

      const stopped = part(2, { auto_revision: 3, stopped: true });
      await stopped.service.afterMove(move({}));
      expect(stopped.dispatcher.notify).toHaveBeenCalledTimes(1);
    });

    it('un solo aviso de «terminada»: al cargar la última parte', async () => {
      const loaded = move({ from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true });
      const middle = part(2, { auto_revision: 3 }, { completed_at: new Date() });
      middle.next(1);
      await middle.service.afterMove(loaded);
      expect(middle.dispatcher.notify).not.toHaveBeenCalled();
      const last = part(3, { auto_revision: 3 }, { completed_at: new Date() });
      last.next(0);
      await last.service.afterMove(loaded);
      expect(last.dispatcher.notify).toHaveBeenCalledTimes(1);
    });
  });

  it('salir de applying: una llamada a notify import_completed con user_ids = [created_by], ninguna a otro usuario', async () => {
    const done = new Date('2026-12-14T10:00:00Z');
    const { service, dispatcher } = build({ completed_at: done });
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true }));
    expect(dispatcher.notify).toHaveBeenCalledTimes(1);
    const input = (dispatcher.notify.mock.calls[0] as any[])[0];
    expect(input).toMatchObject({
      store_id: STORE,
      user_ids: [AUTHOR],
      type: 'import_completed',
      title: 'Importación #12 terminada',
      body: 'Se cargaron 10 registros; 1 filas con error.',
      dedupe_key: `import_completed:${PUBLIC_ID}:${done.toISOString()}`,
    });
    expect(input.data.url).toBe(`/admin/settings/imports/${PUBLIC_ID}`);
  });

  it('las transiciones que no terminan la carga no avisan: approval, ready por el reconciliador, queued → partial', async () => {
    const { service, dispatcher } = build();
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'needs_input', needs_input_reason: 'approval' } }));
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'ready' } }));
    await service.afterMove(move({ from: { status: 'queued' }, to: { status: 'partial' } }));
    expect(dispatcher.notify).not.toHaveBeenCalled();
  });

  it('import.run.finished: sale en la primera salida y en failed/cancelled/expired, con la reserva de Vex tomada una sola vez', async () => {
    const { service, finished, row } = build({ vex_row_reservation: { key: 'vex:rows:c1', reserved: 300 } });
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'failed' } }));
    expect(finished).toEqual([
      { run_id: 500, store_id: STORE, status: 'failed', applied_rows: 10, vex_row_reservation: { key: 'vex:rows:c1', reserved: 300 } },
    ]);
    expect(row.vex_row_reservation).toBeNull();
  });

  it('import.run.finished no sale en una continuación, un deshacer, ready ni approval', () => {
    const never: Partial<ImportRunMove>[] = [
      { from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: false },
      { from: { status: 'applying' }, to: { status: 'partial' }, sets_completion: false },
      { from: { status: 'applying' }, to: { status: 'ready' } },
      { from: { status: 'applying' }, to: { status: 'needs_input', needs_input_reason: 'approval' } },
      { from: { status: 'reverting' }, to: { status: 'reverted' } },
      { from: { status: 'partial' }, to: { status: 'completed' } },
    ];
    for (const m of never) expect([m, importRunMoveFinishes(move(m))]).toEqual([m, false]);
    const always: Partial<ImportRunMove>[] = [
      { from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true },
      { from: { status: 'analyzing' }, to: { status: 'failed' } },
      { from: { status: 'ready' }, to: { status: 'cancelled' } },
      { from: { status: 'ready' }, to: { status: 'expired' } },
    ];
    for (const m of always) expect([m, importRunMoveFinishes(move(m))]).toEqual([m, true]);
  });

  it('al salir de la carga borra la clave de cancelación (un «Continuar» posterior no se detiene)', async () => {
    const { service, redis } = build();
    await redis.set(importCancelKey(PUBLIC_ID), '1', 'EX', 60);
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'partial' } }));
    expect(await redis.get(importCancelKey(PUBLIC_ID))).toBeNull();
  });

  it('nunca lanza: un fallo del despachador no rompe la transición', async () => {
    const { service, dispatcher } = build();
    dispatcher.notify.mockRejectedValueOnce(new Error('boom'));
    await expect(service.afterMove(move({}))).resolves.toBeUndefined();
  });

  it('«lista para revisar» que falló al enviarse se puede volver a enviar (la guarda solo marca lo enviado)', async () => {
    const { service, dispatcher } = build();
    dispatcher.notify.mockRejectedValueOnce(new Error('boom'));
    await service.afterMove(move({}));
    await service.afterMove(move({}));
    await service.afterMove(move({}));
    // One failed try, then exactly one delivered notice.
    expect(dispatcher.notify).toHaveBeenCalledTimes(2);
  });

  it('cada fin de carga tiene su aviso: la primera salida y el fin de una continuación no comparten dedupe_key', async () => {
    const done = new Date('2026-12-14T10:00:00Z');
    const first = build({ completed_at: done, apply_job_id: 'import-apply-x-l1' });
    await first.service.afterMove(move({ from: { status: 'applying' }, to: { status: 'partial' }, sets_completion: true }));
    const second = build({ completed_at: done, apply_job_id: 'import-apply-x-r2' });
    await second.service.afterMove(move({ from: { status: 'applying' }, to: { status: 'completed' } }));
    const keyOf = (d: { notify: jest.Mock }) => (d.notify.mock.calls[0] as any[])[0].dedupe_key;
    expect(keyOf(first.dispatcher)).toBe(`import_completed:${PUBLIC_ID}:import-apply-x-l1`);
    expect(keyOf(second.dispatcher)).toBe(`import_completed:${PUBLIC_ID}:import-apply-x-r2`);
  });

  it('una carga que termina cancelled borra su staging en el acto y por trozos (§13.3, §4.3); un borrador no lo hace aquí', async () => {
    const { service, db } = build();
    // Two full chunks and a last short one: three statements, never one of 50.000 rows.
    db.$executeRaw
      .mockResolvedValueOnce(IMPORT_STAGING_DELETE_CHUNK)
      .mockResolvedValueOnce(IMPORT_STAGING_DELETE_CHUNK)
      .mockResolvedValueOnce(12);
    await service.afterMove(move({ from: { status: 'queued' }, to: { status: 'cancelled' } }));
    expect(db.$executeRaw).toHaveBeenCalledTimes(3);
    const sql = (db.$executeRaw.mock.calls[0] as any[])[0];
    expect(sql.strings.join('?')).toMatch(/DELETE FROM "import_staging_rows"[\s\S]*LIMIT/);
    expect(sql.values).toEqual(expect.arrayContaining([500, STORE, IMPORT_STAGING_DELETE_CHUNK]));
    db.$executeRaw.mockClear();
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'partial' } }));
    await service.afterMove(move({ from: { status: 'ready' }, to: { status: 'cancelled' } }));
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('un paso que falla no se lleva los demás: si el borrado del staging falla igual salen la campana y import.run.finished', async () => {
    const { service, db, dispatcher, finished } = build({ vex_row_reservation: { key: 'vex:import-rows:7:2026-12-14', reserved: 40 } });
    db.$executeRaw.mockRejectedValueOnce(new Error('statement timeout'));
    await expect(
      service.afterMove(move({ from: { status: 'applying' }, to: { status: 'cancelled' } })),
    ).resolves.toBeUndefined();
    expect(dispatcher.notify).toHaveBeenCalledTimes(1);
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ status: 'cancelled', vex_row_reservation: { reserved: 40 } });
  });

  it('una carga que vuelve a ready (cola agotada, deadline_at, worker caído) renueva su vida de borrador; un análisis no', async () => {
    const { service, db } = build();
    await service.afterMove(move({ from: { status: 'queued' }, to: { status: 'ready' } }));
    expect(db.import_runs.updateMany).toHaveBeenCalledTimes(1);
    const arg = (db.import_runs.updateMany.mock.calls[0] as any[])[0];
    expect(arg.where).toMatchObject({ id: 500, store_id: STORE, status: 'ready' });
    expect(arg.data.expires_at.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    db.import_runs.updateMany.mockClear();
    await service.afterMove(move({ from: { status: 'analyzing' }, to: { status: 'ready' } }));
    expect(db.import_runs.updateMany).not.toHaveBeenCalled();
  });

  it('O2 · campana de una parcial: se puede continuar o deshacer', async () => {
    const { service, dispatcher } = build();
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'partial' }, sets_completion: true }));
    const [sent] = dispatcher.notify.mock.calls[0] as any[];
    expect(sent.body).toContain('Puedes continuar o deshacer lo cargado.');
  });

  describe('si la entrega no deshace', () => {
    useImportScope({ undo: false }, []);

    it('campana de una parcial: hasta cuándo se puede continuar, en la hora de la tienda y sin prometer deshacer', async () => {
      // 1 January in UTC is still 31 December in Bogotá.
      const { service, dispatcher } = build({ completed_at: new Date('2026-12-25T02:00:00Z'), undo_until: new Date('2027-01-01T02:00:00Z') });
      await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'partial' }, sets_completion: true }));
      const [sent] = dispatcher.notify.mock.calls[0] as any[];
      expect(sent.body).toBe('Se cargó una parte. Puedes continuar hasta el 31/12/2026.');
    });
  });

  it('campana de «Guardar archivo»: dice que quedó guardado, no «0 registros»', async () => {
    const { service, dispatcher } = build({ context: { confirm: { mode: 'save_only' } }, counters: {} });
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true }));
    const [sent] = dispatcher.notify.mock.calls[0] as any[];
    expect(sent.body).toBe('Tu archivo quedó guardado. No había filas para cargar.');
  });

  it('campana de una completada con todo repetido: no había nada nuevo, no «0 registros» (u5-04a)', async () => {
    const tally = { total: { received: 40, outcomes: { created: 0, updated: 0, unchanged: 1, existing: 38, excluded: 0, error: 0, pending: 0, out_of_scope: 0, discarded: 1 } } };
    const { service, dispatcher } = build({ counters: { created: 0, updated: 0, skipped: 39, errors: 0 }, tally });
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true }));
    const [sent] = dispatcher.notify.mock.calls[0] as any[];
    expect(sent.body).toBe('No había nada nuevo: todo ya estaba en tu tienda.');
  });

  it.each([
    [1, { unchanged: 40, existing: 0 }, 'en 1 fila'],
    [12, { unchanged: 12, existing: 28 }, 'en 12 filas'],
    // Written by hand in «Revisar»: it has no result of its own.
    [2, { unchanged: 0, existing: 0 }, 'en 2 filas'],
  ])('solo cambiaba el impuesto y no se aprobó (%i con aviso): la campana lo dice y no que todo ya estaba (u2-14)', async (loaded_with_notice, outcomes, rows) => {
    const { service, dispatcher } = build({ counters: { created: 0, updated: 0, skipped: 40, errors: 0 }, tally: { total: { received: 40, outcomes, loaded_with_notice } } });
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true }));
    const [sent] = dispatcher.notify.mock.calls[0] as any[];
    expect(sent.body).toBe(`No se guardó ningún cambio: ${rows} el impuesto no cambió, porque lo aprueba el dueño o el contador.`);
  });

  it('se guardó una fila y en 40 el impuesto no cambió: la campana dice las dos cosas, y otro aviso no se lee como impuesto (u5-38)', async () => {
    const saved = (loaded_with_notice: number, taxes: number) => {
      const run = build({ counters: { created: 1, updated: 0, skipped: 40, errors: 0 }, tally: { total: { received: 41, outcomes: { created: 1, unchanged: 40 }, loaded_with_notice } } });
      // Rows with the notice of the tax, by table; the rest of the 41 are of a NIT.
      run.db.$queryRaw.mockImplementation((async (query: any) => {
        const asked = JSON.stringify(query.values);
        if (!asked.includes('tax_not_approved')) return [];
        expect(asked).not.toContain('tax_id_other_supplier');
        return taxes > 0 ? [{ table_id: '1', n: taxes }] : [];
      }) as any);
      return run;
    };
    const done = move({ from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true });
    const both = saved(41, 40);
    await both.service.afterMove(done);
    expect((both.dispatcher.notify.mock.calls[0] as any[])[0].body).toBe(
      'Se cargaron 1 registros. En 40 filas el impuesto no cambió, porque lo aprueba el dueño o el contador.',
    );
    const other = saved(1, 0);
    await other.service.afterMove(done);
    expect((other.dispatcher.notify.mock.calls[0] as any[])[0].body).toBe('Se cargaron 1 registros.');
  });

  it.each(['possible_duplicate', 'exists_other_store'])('con filas %s no dice que todo ya estaba en la tienda (u5-04a)', async (code) => {
    const tally = { total: { received: 40, outcomes: { existing: 40 } } };
    const { service, dispatcher } = build({ counters: { created: 0, updated: 0, skipped: 40, errors: 0 }, tally }, ['already_exists', code]);
    await service.afterMove(move({ from: { status: 'applying' }, to: { status: 'completed' }, sets_completion: true }));
    const [sent] = dispatcher.notify.mock.calls[0] as any[];
    expect(sent.body).toBe('No se cargó nada: lo que trae el archivo ya existe, está en otra tienda tuya o es un posible repetido.');
  });

  it('con 0 cargados: «todo ya estaba» solo cuando de verdad estaba todo', () => {
    const none = { created: 0, updated: 0, errors: 0 };
    const body = (outcomes: any, counters = none) => importCompletedText(5, 'completed', counters, undefined, false, outcomes).body;
    expect(body({ existing: 40, excluded: 3 })).toBe('No había nada nuevo: 40 filas ya estaban en tu tienda.');
    expect(body({ existing: 1, out_of_scope: 9 })).toBe('No había nada nuevo: 1 fila ya estaba en tu tienda.');
    expect(body({ existing: 0, excluded: 3 })).toBe('Se cargaron 0 registros.');
    expect(body({ existing: 40, error: 2 }, { ...none, errors: 2 })).toBe('Se cargaron 0 registros; 2 filas con error.');
    expect(body({ existing: 40 }, { ...none, created: 3 })).toBe('Se cargaron 3 registros.');
  });

  it('textos del fin de la carga por estado', () => {
    const c = { created: 3, updated: 0, errors: 0 };
    expect(importCompletedText(5, 'completed', c).body).toBe('Se cargaron 3 registros.');
    expect(importCompletedText(5, 'completed', { created: 0, updated: 0, errors: 0 }, undefined, true).body).toBe(
      'Tu archivo quedó guardado. No había filas para cargar.',
    );
    // With «Deshacer» on (O2) it offers both; without it, it never promises to undo.
    expect(importCompletedText(5, 'partial', c, { undo: true, until: '31/12/2026' }).body).toBe(
      'La carga quedó a medias: se cargaron 3 registros. Puedes continuar o deshacer lo cargado.',
    );
    expect(importCompletedText(5, 'partial', c, { undo: false, until: '31/12/2026' }).body).toBe('Se cargó una parte. Puedes continuar hasta el 31/12/2026.');
    expect(importCompletedText(5, 'cancelled', c).body).toBe('Descartaste la carga antes de escribir datos.');
    expect(importCompletedText(5, 'failed', c).body).toBe('La carga no pudo escribir ningún dato.');
  });
});
