// The real module pulls the email stack; the quota service only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { PrismaClient } from '@prisma/client';
import { seedAIEngineApps } from '../../../../../prisma/seeds/ai-engine-apps.seed';
import {
  IMPORT_AI_APP_KEYS,
  IMPORT_CLASSIFIER_APPLICATION,
  IMPORT_DOCUMENT_EXTRACT_APPLICATION,
} from '../../../../../prisma/seeds/import-ai.application';
import { BATCH_CLASSIFIER_DEFAULTS } from '../../../../ai-engine/classifier/classifier-client.service';
import { isSystemAppKey } from '../../../../ai-engine/system-app-keys';
import { CLASSIFIER_DEFAULTS } from '../contracts/import-decisions';
import {
  IMPORT_CLASSIFIER_APP_KEY,
  IMPORT_CLASSIFIER_GLOBAL_ALERT_RATIO_DEFAULT,
  IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT,
  IMPORT_CLASSIFIER_PROFILE,
  IMPORT_CLASSIFIER_QUOTA_METADATA,
  IMPORT_DOCUMENT_EXTRACT_APP_KEY,
  IMPORT_EXTRACTION_APP_KEYS,
} from './import-ai.constants';
import { importClassifierLimitsFrom } from './import-classifier-quota.service';

type Row = Record<string, unknown> & { key: string };

/** In-memory `ai_engine_applications` / `ai_engine_configs` for the seed. */
function fakeSeedClient(textConfigs: Array<{ id: number }> = []) {
  const rows = new Map<string, Row>();
  const updates: Array<{ key: string; data: Record<string, unknown> }> = [];
  const client = {
    ai_engine_applications: {
      findUnique: jest.fn(
        async ({ where }: { where: { key: string } }) =>
          rows.get(where.key) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = { config_id: null, ...data };
        rows.set(data.key, row);
        return row;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { key: string };
          data: Record<string, unknown>;
        }) => {
          updates.push({ key: where.key, data });
          const row = { ...(rows.get(where.key) as Row), ...data };
          rows.set(where.key, row);
          return row;
        },
      ),
    },
    ai_engine_configs: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => textConfigs),
    },
  };
  return { client: client as unknown as PrismaClient, rows, updates };
}

describe('aplicaciones de IA del importador (semilla)', () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());

  it('siembra import_classifier inactiva, sin modelo y con los topes y umbrales del código', async () => {
    const { client, rows } = fakeSeedClient();
    await seedAIEngineApps(client);

    const row = rows.get(IMPORT_CLASSIFIER_APP_KEY);
    expect(row).toBeDefined();
    expect(row!.is_active).toBe(false);
    expect(row!.config_id).toBeNull();
    const meta = row!.metadata as Record<string, unknown>;
    expect(meta.auto_accept_confidence).toBe(
      CLASSIFIER_DEFAULTS.autoAcceptConfidence,
    );
    expect(meta.unrecognized_below_confidence).toBe(
      CLASSIFIER_DEFAULTS.unrecognizedBelowConfidence,
    );
    expect(meta.timeout_ms).toBe(CLASSIFIER_DEFAULTS.callTimeoutMs);
    expect(meta.timeout_ms).toBe(BATCH_CLASSIFIER_DEFAULTS.defaultTimeoutMs);
    expect(meta.total_timeout_ms).toBe(CLASSIFIER_DEFAULTS.tableTimeoutMs);
    expect(meta.total_timeout_ms).toBe(
      BATCH_CLASSIFIER_DEFAULTS.defaultTotalTimeoutMs,
    );
    // D1/D3: sin tope diario por tienda.
    expect(meta).not.toHaveProperty('daily_calls_per_store');
    expect(meta[IMPORT_CLASSIFIER_QUOTA_METADATA.monthlyGlobal]).toBe(
      IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT,
    );
    expect(meta[IMPORT_CLASSIFIER_QUOTA_METADATA.alertRatio]).toBe(
      IMPORT_CLASSIFIER_GLOBAL_ALERT_RATIO_DEFAULT,
    );
    expect(row!.rate_limit).toEqual({
      max_calls_per_turn: BATCH_CLASSIFIER_DEFAULTS.defaultMaxCallsPerTurn,
    });
    // The seeded metadata resolves to exactly the code defaults.
    expect(importClassifierLimitsFrom(meta)).toEqual(
      importClassifierLimitsFrom(null),
    );
  });

  it('D1/D3: la semilla no promete IA gratis ni topes diarios (sin «Lo asume Vendix»)', () => {
    for (const app of [IMPORT_CLASSIFIER_APPLICATION, IMPORT_DOCUMENT_EXTRACT_APPLICATION]) {
      expect(app.description).not.toMatch(/Lo asume Vendix|tope diario|uso del plan/);
      expect(app.description).toMatch(/saldo de IA de la tienda/);
    }
  });

  it('todas las aplicaciones de extracción del importador quedan en async_queue', async () => {
    const { client, rows } = fakeSeedClient();
    await seedAIEngineApps(client);

    for (const key of IMPORT_EXTRACTION_APP_KEYS) {
      expect({ key, category: rows.get(key)?.ai_feature_category }).toEqual({
        key,
        category: 'async_queue',
      });
    }
    const extractor = rows.get(IMPORT_DOCUMENT_EXTRACT_APP_KEY)!;
    expect(extractor.is_active).toBe(false);
    expect(extractor.system_prompt).toEqual(
      expect.stringContaining('"tables"'),
    );
  });

  it('no vincula las apps del importador a un modelo aunque haya una sola config de texto', async () => {
    const { client, updates } = fakeSeedClient([{ id: 7 }]);
    await seedAIEngineApps(client);

    // Control: the auto-link did run for ordinary text apps.
    expect(updates.some((u) => u.data.config_id === 7)).toBe(true);
    const linked = updates.filter((u) => IMPORT_AI_APP_KEYS.has(u.key));
    expect(linked).toEqual([]);
  });

  it('no pisa una fila existente editada por super admin', async () => {
    const { client, rows } = fakeSeedClient();
    rows.set(IMPORT_CLASSIFIER_APP_KEY, {
      ...IMPORT_CLASSIFIER_APPLICATION,
      is_active: true,
      config_id: 3,
      metadata: { daily_calls_per_store: 50 },
    });
    await seedAIEngineApps(client);

    const row = rows.get(IMPORT_CLASSIFIER_APP_KEY)!;
    expect(row.is_active).toBe(true);
    expect(row.config_id).toBe(3);
    expect(row.metadata).toEqual({ daily_calls_per_store: 50 });
  });

  it('las claves del importador están protegidas y el perfil lee la fila correcta', () => {
    expect(isSystemAppKey(IMPORT_CLASSIFIER_APP_KEY)).toBe(true);
    expect(isSystemAppKey(IMPORT_DOCUMENT_EXTRACT_APP_KEY)).toBe(true);
    expect(IMPORT_CLASSIFIER_PROFILE.appKey).toBe(
      IMPORT_CLASSIFIER_APPLICATION.key,
    );
    expect(IMPORT_DOCUMENT_EXTRACT_APP_KEY).toBe(
      IMPORT_DOCUMENT_EXTRACT_APPLICATION.key,
    );
    expect(IMPORT_CLASSIFIER_PROFILE.timeoutsFrom).toBe('metadata');
  });
});
