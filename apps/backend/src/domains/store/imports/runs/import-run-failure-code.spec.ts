/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { IMPORT_FAILURE_CODES } from '../contracts/imports-contract';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import {
  MemoryDb,
  MemoryStagingRepository,
  asUser,
  fakeRegistry,
  memoryPrisma,
} from '../staging/testing/staging-memory.double';

/**
 * u2-07 · a `failed` run carries its `failure_code` (closed list of u0-03,
 * §13.2) to `ImportRunView`, so the screen shows the text and the action of
 * §14.9 («Subir de nuevo», …).
 *
 * Como dueño de una tienda cuya importación falló, quiero ver por qué falló y
 * qué puedo hacer, para no quedarme con un error genérico.
 */

const AUTHOR = { store_id: 1, organization_id: 10, user_id: 100, permissions: ['store:imports:use'] };

function build() {
  const db = new MemoryDb();
  const prisma = memoryPrisma(db);
  const repo = new MemoryStagingRepository(db);
  const access = new ImportRunAccessService(prisma);
  const decisions = new ImportStagingDecisionsService(prisma);
  const pool = { getStatus: jest.fn(async () => ({ windows: [{ key: 'month', tokens_cap: 1000 }] })) };
  const capabilities = new ImportPlanCapabilitiesService(pool as any);
  const view = new ImportRunViewService(prisma, repo as any, fakeRegistry([]), decisions, access, capabilities as any);
  return { db, view };
}

const seed = (db: MemoryDb, data: Record<string, unknown>) =>
  db.insert('import_runs', {
    public_id: randomUUID(),
    store_id: AUTHOR.store_id,
    organization_id: AUTHOR.organization_id,
    user_id: AUTHOR.user_id,
    number: 1,
    origin: 'importer',
    revision: 0,
    created_at: new Date(),
    expires_at: new Date(Date.now() + 24 * 3_600_000),
    confirmed_revision: null,
    completed_at: null,
    undo_until: null,
    close_reason: null,
    split_group_id: null,
    split_part: null,
    stage_progress: [],
    row_count: null,
    ...data,
  });

describe('ImportRunView · failure_code (u2-07)', () => {
  it.each([...IMPORT_FAILURE_CODES])('un run failed con «%s» lo entrega en la vista, sin fecha de deshacer', async (code) => {
    const { db, view } = build();
    const run = seed(db, { status: 'failed', failure_code: code });
    const out = await asUser(AUTHOR, () => view.view(run as any));
    expect(out.status).toBe('failed');
    expect(out.failure_code).toBe(code);
    expect(out.undo_until ?? null).toBeNull();
  });

  it('un run que no está failed nunca muestra failure_code', async () => {
    const { db, view } = build();
    const run = seed(db, { status: 'ready', failure_code: 'analysis_infra' });
    const out = await asUser(AUTHOR, () => view.view(run as any));
    expect(out.failure_code).toBeNull();
  });
});
