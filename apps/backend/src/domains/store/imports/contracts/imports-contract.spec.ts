import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { ERROR_CODE_ENTRIES, findErrorCodeEntry } from '@common/errors/error-codes';
import { BULK_IMPORT_ENTITIES } from '../../bulk-import/bulk-import.types';
import type { BulkImportEntity } from '../../bulk-import/bulk-import.types';
import {
  IMPORT_ACCOUNTING_SOURCE_TYPES,
  IMPORT_AGENT_GUARD_MARKS,
  IMPORT_ARCHIVE_KINDS,
  IMPORT_ALWAYS_CONFIRM_MOVEMENTS,
  IMPORT_DECISION_KINDS,
  IMPORT_DEFERRED_KINDS,
  IMPORT_EFFECT_KINDS,
  IMPORT_EFFECT_REF_STATUSES,
  IMPORT_ERROR_CODES,
  IMPORT_FAILURE_CODES,
  IMPORT_MOVEMENT_CATALOG,
  IMPORT_MOVEMENT_KINDS,
  IMPORT_NEEDS_INPUT_REASONS,
  IMPORT_NOTIFICATION_TYPES,
  IMPORT_OPENING_ADVANCES_ANSWERS,
  IMPORT_PERMISSIONS,
  IMPORT_PROGRESS_EVENT,
  IMPORT_REVERT_BLOCK_REASONS,
  IMPORT_REVERT_DEPENDENCIES,
  IMPORT_REVERT_SOFT_DEPENDENCIES,
  IMPORT_RUN_ACTION_IDS,
  IMPORT_RUN_CLOSE_REASONS,
  IMPORT_RUN_NODE_TRANSITIONS,
  IMPORT_RUN_STATUSES,
  IMPORT_RUN_TRANSITIONS,
  IMPORT_SOURCE_ERROR_CODES,
  IMPORT_TARGET_KEYS,
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_TARGET_PERMISSIONS,
  IMPORT_VEX_HANDOFF_MOVEMENTS,
  canTransitionImportRunStatus,
  checkImportRunTransition,
  importAiBatchDedupId,
  importAiResumeJobId,
  importApplyLockKey,
  importApplyLockKeys,
  importCanLoad,
  importCanRevert,
  importDocumentRowRef,
  importHandlerPermissionProblems,
  importLockValue,
  importPermissionsSatisfied,
  importRevertPermissions,
  importRevertSourceModule,
  importSheetRowRef,
  importSourceModule,
  importTargetEnabled,
  isImportRowRef,
  isImportTargetKey,
  type ImportAiConsent,
  type ImportOpeningAdvancesDetails,
  type ImportRevertNode,
  type ImportRunNode,
  type ImportRunPosition,
  type ImportRunStatus,
  type ImportRunTransitionContext,
  type ImportRunView,
  type ImportSourceView,
  type ImportSplitView,
  type ImportTargetKey,
  type MovementKind,
  type RawTableChunk,
} from './imports-contract';
import {
  CLASSIFIER_SAMPLE_ROWS,
  IMPORT_AI_QUOTA_CHARGED_DECIDERS,
  IMPORT_ARCHIVE_MAX_BYTES,
  IMPORT_ARCHIVE_MAX_ROWS,
  IMPORT_DRAFT_MAX_AGE_HOURS,
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  IMPORT_OPENING_LEGACY_MIN_ACCOUNTS,
  IMPORT_SPLIT_MAX_PARTS,
  IMPORT_SPLIT_MAX_ROWS,
  IMPORT_STATE_ONLY_APPS,
  IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES,
  IMPORT_XLSX_WORKER_HEAP_MB,
  UNDO_WINDOW_ANCHOR,
  UNDO_WINDOW_DAYS,
  VEX_CHAT_CONFIRM_MAX_ROWS,
  importAiQuotaExtension,
  importManualExtension,
  importRunCanExtend,
  importStagingBudgetOutcome,
  importUndoUntil,
} from './import-decisions';
import type {
  ApplyCtx,
  Extractor,
  ImportJobSnapshot,
  ImportTargetHandler,
  RevertCtx,
} from './import-target-handler.types';

/**
 * u0-03 · contratos v2 y decisiones D1–D20 (odd/tasks/importador-universal.md
 * §3.5, §5, §9, §12, §13).
 *
 * Como equipo que construye el Importador Universal, quiero un único
 * vocabulario (estados, movimientos, permisos, límites y códigos de error)
 * idéntico en backend y frontend, para que cada unidad hable el mismo idioma
 * y ninguna decisión vigente quede contradicha por una constante vieja.
 */

const REPO_ROOT = join(__dirname, '../../../../../../..');
const SHARED_FILES = [
  {
    canonical: 'libs/shared-types/imports-contract.ts',
    mirrors: [
      'apps/backend/src/domains/store/imports/contracts/imports-contract.ts',
      'apps/frontend/src/app/shared/constants/imports-contract.ts',
    ],
  },
  {
    canonical: 'libs/shared-types/import-decisions.ts',
    mirrors: [
      'apps/backend/src/domains/store/imports/contracts/import-decisions.ts',
      'apps/frontend/src/app/shared/constants/import-decisions.ts',
    ],
  },
];
const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');
const allCopies = SHARED_FILES.flatMap((f) => [f.canonical, ...f.mirrors]);

describe('imports contracts v2 · copias y decisiones', () => {
  it.each(SHARED_FILES)(
    'the copies of $canonical are byte-identical',
    ({ canonical, mirrors }) => {
      const source = readFileSync(join(REPO_ROOT, canonical));
      mirrors.forEach((mirror) => {
        expect({
          mirror,
          equal: readFileSync(join(REPO_ROOT, mirror)).equals(source),
        }).toEqual({ mirror, equal: true });
      });
    },
  );

  it('shared files have no imports (pure data + pure functions)', () => {
    allCopies.forEach((path) => expect(read(path)).not.toMatch(/^\s*import\s/m));
  });

  it.each([
    'pages_failed_ai',
    'split',
    'can_split',
    'retry_pages',
    'exclude_pages',
    'cost_price_change',
    'puc_leaf_mapped',
    'opening_exists',
    'fiscal_not_ready',
    'IMPORT_ARCHIVE_KINDS',
    'opening_includes_advances',
    'opening_includes_expenses',
    'IMPORT_DEFERRED_KINDS',
    'classifier_estimate',
    'IMPORT_SPLIT_ORDER',
    'IMPORT_UNDO_WINDOW_CLOSED',
    'IMPORT_AI_RANGE_INVALID',
  ])('"%s" exists in the three copies of the contract', (name) => {
    SHARED_FILES[0].mirrors
      .concat(SHARED_FILES[0].canonical)
      .forEach((path) => expect({ path, has: read(path).includes(name) }).toEqual({ path, has: true }));
  });

  it('pins the D values (D3 D5 D7 D8 D15) and the limits single source (§12)', () => {
    expect(IMPORT_MAX_ROWS).toBe(50_000);
    expect(UNDO_WINDOW_DAYS).toBe(7);
    expect(VEX_CHAT_CONFIRM_MAX_ROWS).toBe(500);
    expect(CLASSIFIER_SAMPLE_ROWS).toBe(5);
    expect(UNDO_WINDOW_ANCHOR).toBe('completed_at');
    expect(IMPORT_AI_QUOTA_CHARGED_DECIDERS).toEqual(['classifier', 'llm']);
    expect(IMPORT_STATE_ONLY_APPS).toEqual([
      'import_classifier',
      'import_document_extract',
    ]);
    expect(IMPORT_OPENING_LEGACY_MIN_ACCOUNTS).toBe(8);
    expect(IMPORT_LIMITS.maxRowsPerRun).toBe(IMPORT_MAX_ROWS);
    expect(IMPORT_SPLIT_MAX_ROWS).toBe(100_000);
    expect(importUndoUntil('2026-12-01T10:00:00.000Z').toISOString()).toBe(
      '2026-12-08T10:00:00.000Z',
    );
  });

  it('drops the recommended-answer constants that contradict D1–D20', () => {
    const gone = [
      'IMPORT_LEGACY_FLAGS',
      'importLegacyFlagKey',
      'ORIGINAL_FILE_RETENTION_DAYS',
      'originalDownloadUrlTtlSeconds',
      'IMPORT_FORMATS_AI_PLANS_ONLY',
      'IMPORT_F1_DOCUMENT_TARGETS',
      'IMPORT_CLASSIFIER_DAILY_CALLS_PER_STORE_DEFAULT',
      'store_daily_cap',
      'importClassifierDailyKey',
    ];
    allCopies.forEach((path) => {
      const text = read(path);
      gone.forEach((name) => expect({ path, name, present: text.includes(name) }).toEqual({ path, name, present: false }));
    });
  });

  it('xlsx rule: the uncompressed budget is a quarter of the worker heap', () => {
    expect(IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES).toBe(
      (IMPORT_XLSX_WORKER_HEAP_MB * 1024 * 1024) / 4,
    );
  });

  it('staging budget exceeded → needs_input(decisions) with staging_capacity', () => {
    const max = IMPORT_LIMITS.maxLiveStagingRowsPerStore;
    expect(importStagingBudgetOutcome(max - 10, 10)).toEqual({ fits: true });
    expect(importStagingBudgetOutcome(max - 10, 11)).toEqual({
      fits: false,
      status: 'needs_input',
      needs_input_reason: 'decisions',
      decision_kind: 'staging_capacity',
    });
  });

  it('auto (ai_quota) + manual extension never pass created_at + 72 h', () => {
    const created = new Date('2026-12-10T00:00:00.000Z');
    const cap = created.getTime() + IMPORT_DRAFT_MAX_AGE_HOURS * 3_600_000;
    const life = {
      created_at: created,
      expires_at: new Date('2026-12-11T00:00:00.000Z'),
      manual_extension_used: false,
    };
    // Reset in 10 h: the auto extension goes to reset + 2 h and keeps can_extend.
    const auto = importAiQuotaExtension(life, '2026-12-11T10:00:00.000Z');
    expect(auto.toISOString()).toBe('2026-12-11T12:00:00.000Z');
    const afterAuto = { ...life, expires_at: auto };
    expect(importRunCanExtend(afterAuto)).toBe(true);
    // Manual extension (+48 h) is capped at the hard limit.
    const manual = importManualExtension(afterAuto, auto);
    expect(manual!.getTime()).toBe(cap);
    // A reset past the cap never extends beyond it.
    expect(
      importAiQuotaExtension(life, '2026-12-20T00:00:00.000Z').getTime(),
    ).toBe(cap);
    expect(
      importManualExtension({ ...afterAuto, manual_extension_used: true }, auto),
    ).toBeNull();
  });
});

describe('imports contracts v2 · máquina de estados (§13.2)', () => {
  const at = (status: ImportRunStatus, reason?: string): ImportRunPosition => ({
    status,
    needs_input_reason: (reason ?? null) as ImportRunPosition['needs_input_reason'],
  });
  const ctx = (
    over: Partial<ImportRunTransitionContext> = {},
  ): ImportRunTransitionContext => ({ pages_done: 0, completed_at: null, ...over });
  const DONE = '2026-12-10T12:00:00.000Z';

  it('pins statuses and closed reasons', () => {
    expect(IMPORT_RUN_STATUSES).toEqual([
      'uploaded',
      'analyzing',
      'needs_input',
      'ready',
      'queued',
      'applying',
      'completed',
      'partial',
      'failed',
      'cancelled',
      'expired',
      'reverting',
      'reverted',
      'partially_reverted',
    ]);
    expect(IMPORT_NEEDS_INPUT_REASONS).toEqual([
      'decisions',
      'ai_consent',
      'ai_quota',
      'ai_unavailable',
      'subscription_state',
      'approval',
    ]);
    expect(IMPORT_RUN_CLOSE_REASONS).toEqual(['user_closed', 'auto_closed', 'handed_off']);
    expect(IMPORT_FAILURE_CODES).toEqual([
      'upload_unverified',
      'analysis_infra',
      'file_unreadable',
      'apply_nothing_applied',
    ]);
  });

  it('the status table is the projection of the node table', () => {
    for (const [from, targets] of Object.entries(IMPORT_RUN_NODE_TRANSITIONS)) {
      const status = from.split(':')[0] as ImportRunStatus;
      for (const to of targets) {
        expect(canTransitionImportRunStatus(status, to.split(':')[0] as ImportRunStatus)).toBe(true);
      }
    }
    for (const s of ['failed', 'cancelled', 'expired', 'reverted'] as const) {
      expect(IMPORT_RUN_TRANSITIONS[s]).toEqual([]);
    }
    expect(Object.keys(IMPORT_RUN_TRANSITIONS).sort()).toEqual([...IMPORT_RUN_STATUSES].sort());
  });

  type Case = [string, ImportRunPosition, ImportRunPosition, Partial<ImportRunTransitionContext>, boolean | string];
  const cases: Case[] = [
    ['ready → expired', at('ready'), at('expired'), {}, true],
    ['needs_input(decisions) → ready', at('needs_input', 'decisions'), at('ready'), {}, true],
    ['partially_reverted → reverting', at('partially_reverted'), at('reverting'), {}, true],
    ['partial → queued (continuation)', at('partial'), at('queued'), { completed_at: DONE, pages_done: 3 }, true],
    ['queued → partial (continuation returns to partial)', at('queued'), at('partial'), { completed_at: DONE, pages_done: 3 }, true],
    ['needs_input(approval) → partial with completed_at', at('needs_input', 'approval'), at('partial'), { completed_at: DONE, pages_done: 2 }, true],
    ['applying → cancelled with pages_done 0', at('applying'), at('cancelled'), {}, true],
    ['applying → ready with pages_done 0 and completed_at null', at('applying'), at('ready'), {}, true],
    ['replace: completed → reverted with reason replaced', at('completed'), at('reverted'), { completed_at: DONE, revert_reason: 'replaced' }, true],
    ['replace: partial → partially_reverted with reason replaced', at('partial'), at('partially_reverted'), { completed_at: DONE, revert_reason: 'replaced' }, true],
    ['partial → completed (user_closed)', at('partial'), at('completed'), { completed_at: DONE, close_reason: 'user_closed' }, true],
    ['analyzing → failed with failure_code', at('analyzing'), at('failed'), { failure_code: 'analysis_infra' }, true],
    ['needs_input(ai_consent) → needs_input(ai_quota) (read_at_reset)', at('needs_input', 'ai_consent'), at('needs_input', 'ai_quota'), {}, true],
    ['needs_input(ai_quota) → analyzing (resume)', at('needs_input', 'ai_quota'), at('analyzing'), {}, true],
    ['reverting → failed', at('reverting'), at('failed'), { failure_code: 'analysis_infra' }, 'edge_not_allowed'],
    ['needs_input(ai_quota) → ready', at('needs_input', 'ai_quota'), at('ready'), {}, 'edge_not_allowed'],
    ['ready → applying (skips the queue)', at('ready'), at('applying'), {}, 'edge_not_allowed'],
    ['applying → cancelled with pages_done > 0', at('applying'), at('cancelled'), { pages_done: 1 }, 'pages_already_applied'],
    ['applying → ready with pages_done > 0', at('applying'), at('ready'), { pages_done: 4 }, 'pages_already_applied'],
    ['applying → ready with completed_at set', at('applying'), at('ready'), { completed_at: DONE }, 'continuation_keeps_partial'],
    ['queued → cancelled in a continuation', at('queued'), at('cancelled'), { completed_at: DONE, pages_done: 3 }, 'continuation_keeps_partial'],
    ['needs_input(approval) → expired in a continuation', at('needs_input', 'approval'), at('expired'), { completed_at: DONE }, 'continuation_keeps_partial'],
    ['queued → partial with nothing applied and no continuation', at('queued'), at('partial'), {}, 'nothing_applied'],
    ['queued → cancelled without continuation', at('queued'), at('cancelled'), {}, true],
    ['queued → ready (120 attempts) without continuation', at('queued'), at('ready'), {}, true],
    ['queued with pages applied (approval resumed) → partial', at('queued'), at('partial'), { pages_done: 2 }, true],
    ['queued with pages applied → cancelled', at('queued'), at('cancelled'), { pages_done: 2 }, 'pages_already_applied'],
    ['queued with pages applied → ready', at('queued'), at('ready'), { pages_done: 2 }, 'pages_already_applied'],
    ['applying → needs_input(approval)', at('applying'), at('needs_input', 'approval'), { pages_done: 2 }, true],
    ['needs_input(approval) → queued', at('needs_input', 'approval'), at('queued'), { pages_done: 2 }, true],
    ['needs_input(approval) → partial with pages applied (first time)', at('needs_input', 'approval'), at('partial'), { pages_done: 2 }, true],
    ['needs_input(approval) → cancelled with nothing applied', at('needs_input', 'approval'), at('cancelled'), {}, true],
    ['a failed run never has completed_at', at('applying'), at('failed'), { completed_at: DONE, failure_code: 'apply_nothing_applied' }, 'pages_already_applied'],
    ['uploaded → failed with failure_code', at('uploaded'), at('failed'), { failure_code: 'upload_unverified' }, true],
    ['needs_input(ai_consent) → analyzing', at('needs_input', 'ai_consent'), at('analyzing'), {}, true],
    ['analyzing → needs_input(decisions) (row_limit)', at('analyzing'), at('needs_input', 'decisions'), {}, true],
    ['applying → partial with nothing applied', at('applying'), at('partial'), {}, 'nothing_applied'],
    ['completed → reverted without replaced', at('completed'), at('reverted'), { completed_at: DONE }, 'replace_reason_required'],
    ['partial → completed without close reason', at('partial'), at('completed'), { completed_at: DONE }, 'close_reason_required'],
    ['ready → completed handed off to an assistant (u3-16)', at('ready'), at('completed'), { close_reason: 'handed_off' }, true],
    ['ready → completed without close reason', at('ready'), at('completed'), {}, 'close_reason_required'],
    ['ready → completed closed by the person (only handed_off)', at('ready'), at('completed'), { close_reason: 'user_closed' }, 'close_reason_required'],
    ['partial → completed handed off (only ready hands off)', at('partial'), at('completed'), { completed_at: DONE, close_reason: 'handed_off' }, 'close_reason_required'],
    ['uploaded → failed without failure_code', at('uploaded'), at('failed'), {}, 'failure_code_required'],
    ['applying → failed with pages applied', at('applying'), at('failed'), { pages_done: 2, failure_code: 'apply_nothing_applied' }, 'pages_already_applied'],
    ['needs_input without reason', at('needs_input'), at('ready'), {}, 'unknown_position'],
  ];

  it.each(cases)('%s', (_label, from, to, over, expected) => {
    const result = checkImportRunTransition(from, to, ctx(over));
    if (expected === true) expect(result.ok).toBe(true);
    else expect(result).toEqual({ ok: false, rejection: expected });
  });

  it('fixes completed_at/undo_until only the first time it leaves applying', () => {
    expect(checkImportRunTransition(at('applying'), at('partial'), ctx({ pages_done: 2 }))).toEqual({ ok: true, sets_completion: true });
    expect(checkImportRunTransition(at('applying'), at('completed'), ctx({ pages_done: 2 }))).toEqual({ ok: true, sets_completion: true });
    expect(checkImportRunTransition(at('applying'), at('partial'), ctx({ pages_done: 5, completed_at: DONE }))).toEqual({ ok: true, sets_completion: false });
  });

  it('a hand-off to an assistant fixes the completion (import.run.finished, D5) with 0 pages', () => {
    expect(checkImportRunTransition(at('ready'), at('completed'), ctx({ close_reason: 'handed_off' }))).toEqual({ ok: true, sets_completion: true });
  });

  it('queued with pages applied and no completed_at fixes the completion on partial', () => {
    expect(checkImportRunTransition(at('queued'), at('partial'), ctx({ pages_done: 2 }))).toEqual({ ok: true, sets_completion: true });
  });

  type Step = [ImportRunPosition, Partial<ImportRunTransitionContext>];
  const chains: [string, ImportRunPosition, Step[]][] = [
    ['applying → needs_input(approval) → queued → applying', at('applying'), [
      [at('needs_input', 'approval'), { pages_done: 2 }],
      [at('queued'), { pages_done: 2 }],
      [at('applying'), { pages_done: 2 }],
    ]],
    ['applying → needs_input(approval) → queued → (Detener) → partial', at('applying'), [
      [at('needs_input', 'approval'), { pages_done: 2 }],
      [at('queued'), { pages_done: 2 }],
      [at('partial'), { pages_done: 2 }],
    ]],
    ['partial → queued → (120 intentos) → partial', at('partial'), [
      [at('queued'), { completed_at: DONE, pages_done: 3 }],
      [at('partial'), { completed_at: DONE, pages_done: 3 }],
    ]],
    ['partial → queued → cancelar → partial', at('partial'), [
      [at('queued'), { completed_at: DONE, pages_done: 3 }],
      [at('partial'), { completed_at: DONE, pages_done: 3 }],
    ]],
    ['partial → … → needs_input(approval) → (vence en undo_until) → partial', at('partial'), [
      [at('queued'), { completed_at: DONE, pages_done: 3 }],
      [at('applying'), { completed_at: DONE, pages_done: 3 }],
      [at('needs_input', 'approval'), { completed_at: DONE, pages_done: 4 }],
      [at('partial'), { completed_at: DONE, pages_done: 4 }],
    ]],
  ];

  it.each(chains)('chain %s is accepted and keeps «Deshacer» (completed_at untouched)', (_label, start, steps) => {
    let from = start;
    for (const [to, over] of steps) {
      const result = checkImportRunTransition(from, to, ctx(over));
      expect(result.ok).toBe(true);
      if (result.ok && over.completed_at) expect(result.sets_completion).toBe(false);
      from = to;
    }
  });

  it('a continuation stuck in queued cannot be cancelled nor sent back to ready', () => {
    const cont = ctx({ completed_at: DONE, pages_done: 3 });
    expect(checkImportRunTransition(at('queued'), at('cancelled'), cont)).toEqual({ ok: false, rejection: 'continuation_keeps_partial' });
    expect(checkImportRunTransition(at('queued'), at('ready'), cont)).toEqual({ ok: false, rejection: 'continuation_keeps_partial' });
  });

  /**
   * Independent copy of the §13.2 table, written by hand (NOT derived from
   * IMPORT_RUN_NODE_TRANSITIONS). «revisión» = ready | needs_input:decisions;
   * needs_input:ai_quota → «revisión» is needs_input:decisions only (accepted
   * criterion: ai_quota never goes straight to ready); ai_consent →
   * needs_input:ai_quota is read_at_reset (§8.5); the «Reemplazar» edges
   * (completed | partial | partially_reverted → partially_reverted | reverted).
   */
  const EXPECTED_13_2: Record<ImportRunNode, ImportRunNode[]> = {
    uploaded: ['analyzing', 'cancelled', 'failed', 'expired'],
    analyzing: [
      'needs_input:decisions', 'needs_input:ai_consent', 'needs_input:ai_quota',
      'needs_input:ai_unavailable', 'needs_input:subscription_state', 'ready', 'failed', 'cancelled',
    ],
    'needs_input:decisions': ['ready', 'analyzing', 'cancelled', 'expired'],
    'needs_input:ai_consent': ['analyzing', 'ready', 'needs_input:decisions', 'needs_input:ai_quota', 'cancelled', 'expired'],
    'needs_input:ai_quota': ['analyzing', 'needs_input:decisions', 'cancelled', 'expired'],
    'needs_input:ai_unavailable': ['ready', 'needs_input:decisions', 'cancelled', 'expired'],
    'needs_input:subscription_state': ['ready', 'needs_input:decisions', 'analyzing', 'cancelled', 'expired'],
    'needs_input:approval': ['queued', 'partial', 'cancelled', 'expired'],
    // `completed`: document lines handed to an assistant (u3-16, `handed_off`).
    ready: ['queued', 'analyzing', 'needs_input:decisions', 'cancelled', 'expired', 'completed'],
    queued: ['applying', 'ready', 'cancelled', 'partial'],
    applying: ['completed', 'partial', 'failed', 'ready', 'cancelled', 'needs_input:approval'],
    partial: ['queued', 'reverting', 'completed', 'partially_reverted', 'reverted'],
    completed: ['reverting', 'partially_reverted', 'reverted'],
    partially_reverted: ['reverting', 'partially_reverted', 'reverted'],
    reverting: ['completed', 'partial', 'partially_reverted', 'reverted'],
    reverted: [],
    cancelled: [],
    expired: [],
    failed: [],
  };

  const ALL_NODES = Object.keys(EXPECTED_13_2) as ImportRunNode[];
  const nodePosition = (node: ImportRunNode): ImportRunPosition => {
    const [status, reason] = node.split(':');
    return at(status as ImportRunStatus, reason);
  };

  it('the node set is exactly the statuses plus one node per needs_input reason', () => {
    expect([...ALL_NODES].sort()).toEqual(Object.keys(IMPORT_RUN_NODE_TRANSITIONS).sort());
  });

  const pairs = ALL_NODES.flatMap((from) =>
    ALL_NODES.map((to) => [from, to, EXPECTED_13_2[from].includes(to)] as const),
  );

  it.each(pairs)('%s → %s allowed by §13.2: %s', (from, to, allowed) => {
    expect(IMPORT_RUN_NODE_TRANSITIONS[from].includes(to)).toBe(allowed);
    const result = checkImportRunTransition(nodePosition(from), nodePosition(to), ctx({}));
    if (!allowed) expect(result).toEqual({ ok: false, rejection: 'edge_not_allowed' });
    else expect(result).not.toEqual({ ok: false, rejection: 'edge_not_allowed' });
  });

  it('every node edge of the table is reachable by the guard with a valid context', () => {
    const edges = Object.entries(IMPORT_RUN_NODE_TRANSITIONS) as [ImportRunNode, readonly ImportRunNode[]][];
    const position = (node: ImportRunNode): ImportRunPosition => {
      const [status, reason] = node.split(':');
      return at(status as ImportRunStatus, reason);
    };
    for (const [from, targets] of edges) {
      for (const to of targets) {
        const candidates: Partial<ImportRunTransitionContext>[] = [
          {},
          { failure_code: 'analysis_infra' },
          { pages_done: 1 },
          { completed_at: DONE, pages_done: 1 },
          { completed_at: DONE, pages_done: 1, revert_reason: 'replaced' },
          { completed_at: DONE, pages_done: 1, close_reason: 'auto_closed' },
          { close_reason: 'handed_off' },
        ];
        const ok = candidates.some((c) => checkImportRunTransition(position(from), position(to), ctx(c)).ok);
        expect({ edge: `${from} → ${to}`, ok }).toEqual({ edge: `${from} → ${to}`, ok: true });
      }
    }
  });
});

describe('imports contracts v2 · catálogos (§5)', () => {
  it('target keys cover every legacy bulk-import entity and are unique', () => {
    BULK_IMPORT_ENTITIES.forEach((e: BulkImportEntity) => expect(isImportTargetKey(e)).toBe(true));
    expect(new Set(IMPORT_TARGET_KEYS).size).toBe(IMPORT_TARGET_KEYS.length);
    for (const t of ['chart_of_accounts', 'opening_balances', 'journal_entries', 'receivables_opening', 'payables_opening', 'price_tier_overrides'] as const) {
      expect(IMPORT_TARGET_KEYS).toContain(t);
    }
  });

  it('movement flags: Vex handoff = stock and accounting; prices always confirm', () => {
    expect(IMPORT_MOVEMENT_KINDS).toEqual(expect.arrayContaining(['chart_upsert', 'journal_entry']));
    expect(IMPORT_MOVEMENT_CATALOG.price_update).toEqual({ vex_handoff: false, always_confirm_in_preview: true });
    expect(IMPORT_MOVEMENT_CATALOG.initial_stock.vex_handoff).toBe(true);
    expect(IMPORT_MOVEMENT_CATALOG.opening_balance.vex_handoff).toBe(true);
    const handoff = ['initial_stock', 'stock_count', 'stock_adjustment', 'opening_balance', 'chart_upsert', 'journal_entry', 'bank_statement'];
    expect([...IMPORT_VEX_HANDOFF_MOVEMENTS].sort()).toEqual([...handoff].sort());
    expect([...IMPORT_ALWAYS_CONFIRM_MOVEMENTS].sort()).toEqual([...handoff, 'price_update'].sort());
  });

  it('each target declares a non-empty movement list inside the catalogue', () => {
    for (const key of IMPORT_TARGET_KEYS) {
      expect(IMPORT_TARGET_MOVEMENTS[key].length).toBeGreaterThan(0);
      IMPORT_TARGET_MOVEMENTS[key].forEach((m) => expect(IMPORT_MOVEMENT_KINDS).toContain(m));
    }
    expect(IMPORT_TARGET_MOVEMENTS.products).toEqual(['create', 'update', 'upsert', 'price_update']);
    expect(IMPORT_TARGET_MOVEMENTS.chart_of_accounts).toEqual(['chart_upsert']);
    expect(IMPORT_TARGET_MOVEMENTS.journal_entries).toEqual(['journal_entry']);
  });

  it('deferred kinds carry label, phase and today\'s route when there is one; unsupported is the only list and has payroll_history', () => {
    for (const [key, entry] of Object.entries(IMPORT_DEFERRED_KINDS)) {
      expect(isImportTargetKey(key)).toBe(true);
      expect(entry!.label_key).toBe(`imports.deferred.${key}`);
      expect(['O2', 'O3', 'O4', 'O5', 'O6']).toContain(entry!.phase);
      if (entry!.route !== undefined) expect(entry!.route.startsWith('/admin/')).toBe(true);
      (entry!.extra_routes ?? []).forEach((r) => expect(r.startsWith('/admin/')).toBe(true));
    }
    // Real frontend routes (store_admin.routes.ts: inventory/serials, orders → dispatch-notes).
    expect(IMPORT_DEFERRED_KINDS.serial_numbers?.route).toBe('/admin/inventory/serials');
    expect(IMPORT_DEFERRED_KINDS.document_lines?.route).toBe('/admin/inventory/pop');
    expect(IMPORT_DEFERRED_KINDS.document_lines?.extra_routes).toEqual(['/admin/orders/dispatch-notes']);
    expect(IMPORT_ARCHIVE_KINDS).toContain('payroll_history');
    const contract = read(SHARED_FILES[0].canonical);
    expect(contract.match(/export const IMPORT_ARCHIVE_KINDS\b/g)).toHaveLength(1);
    // No other file of the importer redefines the list (a rule that answers
    // with one of its kinds, `kind: 'payroll_history'`, is a use of it). Specs
    // name the kinds in their cases, so they are not searched.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts') && !path.endsWith('spec.ts') && !path.includes('/contracts/') && /(?<!\bkind: )'payroll_history'/.test(readFileSync(path, 'utf8'))) offenders.push(path);
      }
    };
    walk(join(__dirname, '..'));
    expect(offenders).toEqual([]);
  });

  it('revert dependencies are acyclic, cover every target and include categories → products', () => {
    const nodes = Object.keys(IMPORT_REVERT_DEPENDENCIES) as ImportRevertNode[];
    IMPORT_TARGET_KEYS.forEach((k) => expect(nodes).toContain(k));
    expect(IMPORT_REVERT_DEPENDENCIES.categories).toContain('products');
    const state = new Map<ImportRevertNode, 'visiting' | 'done'>();
    const visit = (n: ImportRevertNode, path: ImportRevertNode[]): void => {
      if (state.get(n) === 'done') return;
      if (state.get(n) === 'visiting') throw new Error(`cycle: ${[...path, n].join(' -> ')}`);
      state.set(n, 'visiting');
      IMPORT_REVERT_DEPENDENCIES[n].forEach((d) => {
        expect(nodes).toContain(d);
        visit(d, [...path, n]);
      });
      state.set(n, 'done');
    };
    expect(() => nodes.forEach((n) => visit(n, []))).not.toThrow();
  });

  it('lock keys: store lock first, then the legacy types of the targets, deduped and sorted', () => {
    expect(importApplyLockKeys(5, ['customers', 'inventory_adjustments', 'products'])).toEqual([
      importApplyLockKey(5),
      'bulk-upload:active:5:customers',
      'bulk-upload:active:5:inventory_adjustments',
      'bulk-upload:active:5:products',
    ]);
    expect(importApplyLockKeys(5, ['chart_of_accounts'])).toEqual(['bulk-upload:active:5:import']);
    expect(importLockValue('abc')).toBe('import:abc');
  });

  it('pins closed enums of undo, decisions, actions and the source types', () => {
    expect(IMPORT_EFFECT_KINDS).toEqual(expect.arrayContaining(['cost_layer_consumed', 'cost_price_change']));
    expect(IMPORT_EFFECT_REF_STATUSES).toEqual(['posted', 'pending', 'none', 'skipped_by_decision', 'emit_pending']);
    expect(IMPORT_REVERT_BLOCK_REASONS).toEqual(expect.arrayContaining(['cost_layer_consumed', 'stock_moved_after', 'approval_required']));
    expect(IMPORT_DECISION_KINDS).toEqual(
      expect.arrayContaining([
        'staging_capacity', 'puc_nature_conflict', 'puc_leaf_with_entries', 'puc_leaf_mapped', 'reactivate_inactive', 'balance_sign',
        'opening_double_count', 'opening_overlap', 'opening_plug', 'opening_exists', 'fiscal_not_ready',
        'approval', 'row_limit', 'price_change', 'supplier', 'purchase_lines', 'segment',
      ]),
    );
    expect(IMPORT_RUN_ACTION_IDS).toEqual([
      'read_all', 'read_range', 'skip_ai', 'read_at_reset', 'resume_now', 'resume_at_reset', 'buy_topup',
      'continue_partial', 'manual_entry', 'go_to_subscription', 'retry_pages', 'exclude_pages', 'improve_pages',
    ]);
    expect(IMPORT_SOURCE_ERROR_CODES).toContain('heic_unsupported');
    expect(IMPORT_ACCOUNTING_SOURCE_TYPES).toEqual(
      expect.arrayContaining(['import_opening', 'import_opening_receivable', 'import_opening_payable']),
    );
    expect(IMPORT_NOTIFICATION_TYPES).toEqual(['import_needs_review', 'import_completed', 'import_undo_expiring']);
    expect(IMPORT_AGENT_GUARD_MARKS).toEqual(['rows', 'stock', 'accounting', 'file', 'ai_rows', 'chat', 'importer_only']);
  });

  it('source_module, resume job and dedup constructors use public_id only', () => {
    const id = '7f1c2a9e-0000-4000-8000-000000000001';
    expect(importSourceModule(id)).toBe(`imports:${id}`);
    expect(importRevertSourceModule(id)).toBe(`import_revert:${id}`);
    const job = importAiResumeJobId(id, 2);
    expect(job).toBe(`import-ai-resume-${id}-p2`);
    expect(job).not.toContain(':');
    expect(job.length).toBeLessThanOrEqual(64);
    expect(importAiBatchDedupId(id, 3, 1, 2)).toBe(`import:${id}:s3:1:2`);
  });

  it('row_ref is opaque: sheet, PDF/photo and photo strip forms', () => {
    expect(importSheetRowRef(12, 's1', 14)).toBe('12:s1:14');
    expect(importDocumentRowRef(12, 3, 7)).toBe('12:p3:f7');
    expect(importDocumentRowRef(12, 1, 4, 2)).toBe('12:p1:t2:f4');
    ['12:s1:14', '12:p3:f7', '12:p1:t2:f4'].forEach((r) => expect(isImportRowRef(r)).toBe(true));
    ['Hoja1!14', 'clientes.xlsx:s1:2', '12:s1:0', '12:p0:f1'].forEach((r) => expect(isImportRowRef(r)).toBe(false));
    expect(() => importSheetRowRef(12, 'Hoja 1', 2)).toThrow();
    expect(() => importDocumentRowRef(0, 1, 1)).toThrow();
  });
});

describe('imports contracts v2 · permisos (§5.5)', () => {
  const R = IMPORT_PERMISSIONS.revert;
  /** Expected «Cargar» (per movement) and «Deshacer», written from §5.5. */
  const TABLE: Record<ImportTargetKey, { load: Partial<Record<MovementKind, string[]>>; revert: string[] | null }> = {
    products: {
      load: {
        create: ['store:products:create'],
        update: ['store:products:create', 'store:products:update'],
        upsert: ['store:products:create', 'store:products:update'],
        price_update: ['store:products:create', 'store:products:update'],
      },
      revert: ['store:products:update'],
    },
    price_tier_overrides: {
      load: { create: ['store:price-tiers:create'], update: ['store:price-tiers:update'] },
      revert: ['store:price-tiers:update', 'store:price-tiers:delete'],
    },
    customers: {
      load: {
        create: ['store:customers:create'],
        update: ['store:customers:create', 'store:customers:update'],
        upsert: ['store:customers:create', 'store:customers:update'],
      },
      revert: ['store:customers:update'],
    },
    memberships: {
      load: {
        create: ['store:memberships:create', 'store:customers:create'],
        update: ['store:memberships:create', 'store:customers:create'],
      },
      revert: ['store:memberships:update', 'store:customers:update'],
    },
    suppliers: {
      load: {
        create: ['store:inventory:suppliers:create'],
        update: ['store:inventory:suppliers:create', 'store:inventory:suppliers:update'],
        upsert: ['store:inventory:suppliers:create', 'store:inventory:suppliers:update'],
      },
      revert: ['store:inventory:suppliers:update'],
    },
    employees: {
      load: { create: ['store:payroll:employees:bulk:upload'], update: ['store:payroll:employees:bulk:upload'] },
      revert: ['store:payroll:employees:update'],
    },
    menu_items: { load: { create: ['store:menus:update'], update: ['store:menus:update'] }, revert: ['store:menus:update'] },
    recipes: { load: { create: ['store:recipes:create'], update: ['store:recipes:create'] }, revert: ['store:recipes:update'] },
    services: { load: { create: ['store:products:create'], update: ['store:products:create'] }, revert: ['store:products:update'] },
    service_stations: {
      load: { create: ['store:reservations:update'], update: ['store:reservations:update'] },
      revert: ['store:reservations:update'],
    },
    inventory_adjustments: {
      load: {
        initial_stock: ['store:inventory:adjustments:create'],
        stock_count: ['store:inventory:adjustments:create'],
        stock_adjustment: ['store:inventory:adjustments:create'],
      },
      revert: ['store:inventory:adjustments:create'],
    },
    org_inventory_adjustments: {
      load: {
        initial_stock: ['organization:inventory:adjustments:create'],
        stock_count: ['organization:inventory:adjustments:create'],
        stock_adjustment: ['organization:inventory:adjustments:create'],
      },
      revert: ['organization:inventory:adjustments:create'],
    },
    purchase_orders: {
      load: { purchase: ['store:orders:purchase_orders:create'] },
      revert: ['store:orders:purchase_orders:cancel'],
    },
    chart_of_accounts: {
      load: { chart_upsert: ['store:accounting:chart_of_accounts:create', 'store:accounting:chart_of_accounts:update'] },
      revert: ['store:accounting:chart_of_accounts:update'],
    },
    opening_balances: {
      load: { opening_balance: ['store:accounting:journal_entries:create', 'store:accounting:journal_entries:post'] },
      revert: ['store:accounting:journal_entries:void'],
    },
    journal_entries: {
      load: { journal_entry: ['store:accounting:journal_entries:create', 'store:accounting:journal_entries:post'] },
      revert: ['store:accounting:journal_entries:void'],
    },
    receivables_opening: {
      load: {
        opening_balance: [
          'store:accounts_receivable:import_opening',
          'store:accounting:journal_entries:create',
          'store:accounting:journal_entries:post',
        ],
      },
      revert: ['store:accounts_receivable:import_opening', 'store:accounting:journal_entries:void'],
    },
    payables_opening: {
      load: {
        opening_balance: [
          'store:accounts_payable:import_opening',
          'store:accounting:journal_entries:create',
          'store:accounting:journal_entries:post',
        ],
      },
      revert: ['store:accounts_payable:import_opening', 'store:accounting:journal_entries:void'],
    },
    expenses: { load: { create: ['store:expenses:create'] }, revert: ['store:expenses:cancel'] },
    bank_statement: {
      load: { bank_statement: ['store:accounting:bank_reconciliation:create'] },
      revert: ['store:accounting:bank_reconciliation:delete'],
    },
    serial_numbers: {
      load: { create: ['store:inventory:serial_numbers:create'] },
      revert: ['store:inventory:serial_numbers:delete'],
    },
    product_images_zip: { load: { create: ['store:products:create'] }, revert: ['store:products:update'] },
    rooms: { load: { create: ['store:lodging:inventory:write'] }, revert: ['store:lodging:inventory:write'] },
    crm_segment_members: { load: { create: ['store:crm_segments:manage'] }, revert: ['store:crm_segments:manage'] },
    locations: { load: { create: ['store:inventory:locations:create'] }, revert: ['store:inventory:locations:update'] },
    inventory_batches: {
      load: { initial_stock: ['store:inventory:adjustments:create'] },
      revert: ['store:inventory:adjustments:create'],
    },
    wallets_opening: {
      load: {
        opening_balance: [
          'store:wallets:adjust',
          'store:accounting:journal_entries:create',
          'store:accounting:journal_entries:post',
        ],
      },
      revert: ['store:wallets:adjust', 'store:accounting:journal_entries:void'],
    },
    layaway_opening: {
      load: {
        opening_balance: [
          'store:layaway:create',
          'store:accounting:journal_entries:create',
          'store:accounting:journal_entries:post',
        ],
      },
      revert: ['store:layaway:update', 'store:accounting:journal_entries:void'],
    },
    bookings_opening: { load: { create: ['store:reservations:create'] }, revert: ['store:reservations:update'] },
    document_lines: { load: {}, revert: null },
    received_documents_xml: { load: { create: ['invoicing:received:import'] }, revert: null },
  };

  const loadCases = IMPORT_TARGET_KEYS.flatMap((target) =>
    Object.entries(TABLE[target].load).map(([movement, perms]) => [target, movement as MovementKind, perms!] as const),
  );

  it.each(loadCases)('cargar %s · %s: exactly its list, never one less', (target, movement, perms) => {
    expect(importCanLoad(target, movement, perms)).toBe(true);
    perms.forEach((missing) => expect(importCanLoad(target, movement, perms.filter((p) => p !== missing))).toBe(false));
  });

  it('cargar document_lines: purchase orders OR dispatch notes', () => {
    expect(importCanLoad('document_lines', 'document_lines', ['store:orders:purchase_orders:create'])).toBe(true);
    expect(importCanLoad('document_lines', 'document_lines', ['store:dispatch_notes:create'])).toBe(true);
    expect(importCanLoad('document_lines', 'document_lines', [])).toBe(false);
  });

  it.each(IMPORT_TARGET_KEYS.map((t) => [t] as const))('deshacer %s: store:imports:revert + its column', (target) => {
    const own = TABLE[target].revert;
    if (own === null) {
      expect(importRevertPermissions(target)).toBeNull();
      expect(importCanRevert(target, [R, 'store:products:update'])).toBe(false);
      return;
    }
    expect([...(IMPORT_TARGET_PERMISSIONS[target].revert ?? [])].sort()).toEqual([...own].sort());
    if (target === 'price_tier_overrides') {
      expect(importCanRevert(target, [R, 'store:price-tiers:delete'], { action: 'created', is_author: true })).toBe(true);
      expect(importCanRevert(target, [R, 'store:price-tiers:update'], { action: 'updated', is_author: true })).toBe(true);
      expect(importCanRevert(target, [R, 'store:price-tiers:update'], { action: 'created', is_author: true })).toBe(false);
      return;
    }
    expect(importCanRevert(target, [R, ...own], { is_author: true })).toBe(true);
    expect(importCanRevert(target, own, { is_author: true })).toBe(false);
    own.forEach((missing) =>
      expect(importCanRevert(target, [R, ...own.filter((p) => p !== missing)], { is_author: true })).toBe(false),
    );
  });

  it('only :create of suppliers, recipes, employees and services cannot revert (403)', () => {
    expect(importCanRevert('suppliers', [R, 'store:inventory:suppliers:create'])).toBe(false);
    expect(importCanRevert('recipes', [R, 'store:recipes:create'])).toBe(false);
    expect(importCanRevert('employees', [R, 'store:payroll:employees:bulk:upload'])).toBe(false);
    expect(importCanRevert('services', [R, 'store:products:create'])).toBe(false);
    // Declared exception: stock compensation is a new adjustment.
    expect(importCanRevert('inventory_adjustments', [R, 'store:inventory:adjustments:create'], { is_author: true })).toBe(true);
  });

  it('another person\'s run also needs store:imports:read', () => {
    const perms = [R, 'store:customers:update'];
    expect(importCanRevert('customers', perms, { is_author: false })).toBe(false);
    expect(importCanRevert('customers', [...perms, IMPORT_PERMISSIONS.read], { is_author: false })).toBe(true);
  });

  it('importCanRevert is closed by default: without is_author it also needs store:imports:read', () => {
    const perms = [R, 'store:customers:update'];
    expect(importCanRevert('customers', perms)).toBe(false);
    expect(importCanRevert('customers', [...perms, IMPORT_PERMISSIONS.read])).toBe(true);
    expect(importCanRevert('customers', perms, { is_author: true })).toBe(true);
  });

  it('assertPermissions denies an undefined or empty list', () => {
    expect(importPermissionsSatisfied(['x'], undefined)).toBe(false);
    expect(importPermissionsSatisfied(['x'], null)).toBe(false);
    expect(importPermissionsSatisfied(['x'], [])).toBe(false);
    expect(importPermissionsSatisfied(['x'], ['x'])).toBe(true);
  });

  it('a handler with a movement without permissions is not valid', () => {
    expect(
      importHandlerPermissionProblems({
        key: 'products',
        movements: ['create', 'update'],
        requiredPermission: { create: ['store:products:create'] },
        revertPermission: ['store:products:update'],
      }),
    ).toEqual(['movement "update" of "products" has no requiredPermission']);
    expect(
      importHandlerPermissionProblems({
        key: 'products',
        movements: ['create'],
        requiredPermission: { create: ['store:products:create'] },
        revertPermission: ['store:products:update'],
      }),
    ).toEqual([]);
  });

  it('a handler whose permissions differ from §5.5 is not valid (one table, no divergence)', () => {
    expect(
      importHandlerPermissionProblems({
        key: 'suppliers',
        movements: ['update'],
        requiredPermission: { update: ['store:inventory:suppliers:create'] },
        revertPermission: ['store:inventory:suppliers:create'],
      }),
    ).toEqual([
      'movement "update" of "suppliers" declares a requiredPermission different from §5.5',
      'target "suppliers" declares a revertPermission different from §5.5',
    ]);
    expect(
      importHandlerPermissionProblems({
        key: 'suppliers',
        movements: ['update'],
        requiredPermission: { update: ['store:inventory:suppliers:update', 'store:inventory:suppliers:create'] },
        revertPermission: ['store:inventory:suppliers:update'],
      }),
    ).toEqual([]);
    expect(
      importHandlerPermissionProblems({
        key: 'document_lines',
        movements: ['document_lines'],
        requiredPermission: { document_lines: ['store:dispatch_notes:create'] },
      }),
    ).toEqual([]);
  });
});

/**
 * u6-01b · Como dueño que se cambia a Vendix, quiero que mis bodegas, lotes,
 * saldos a favor, planes separe y reservas tengan su lugar en el Importador,
 * para traerlos cuando su entrega llegue, sin que cambie lo que ya cargo hoy.
 */
describe('contrato de O6 (§18.6, u6-01b)', () => {
  const O6 = ['locations', 'inventory_batches', 'wallets_opening', 'layaway_opening', 'bookings_opening'] as const;
  const at = (key: ImportTargetKey) => IMPORT_TARGET_KEYS.indexOf(key);

  it.each(O6)('%s existe, apagado hasta O6, con movimiento y con permisos de cargar y deshacer', (key) => {
    expect(isImportTargetKey(key)).toBe(true);
    expect(importTargetEnabled(key)).toBe(false);
    expect(IMPORT_DEFERRED_KINDS[key]).toEqual({ label_key: `imports.deferred.${key}`, phase: 'O6' });
    const { load, revert } = IMPORT_TARGET_PERMISSIONS[key];
    for (const movement of IMPORT_TARGET_MOVEMENTS[key]) expect(load[movement]?.length).toBeGreaterThan(0);
    expect(revert?.length).toBeGreaterThan(0);
  });

  it('son los únicos que esperan a O6 y todo destino tiene movimiento y permisos', () => {
    const waiting = Object.entries(IMPORT_DEFERRED_KINDS).filter(([, entry]) => entry!.phase === 'O6').map(([key]) => key);
    expect(waiting.sort()).toEqual([...O6].sort());
    for (const key of IMPORT_TARGET_KEYS) {
      expect(IMPORT_TARGET_MOVEMENTS[key].length).toBeGreaterThan(0);
      const { load, load_any_of } = IMPORT_TARGET_PERMISSIONS[key];
      for (const movement of IMPORT_TARGET_MOVEMENTS[key]) expect((load_any_of ?? [load[movement]])[0]?.length).toBeGreaterThan(0);
    }
  });

  it('cada permiso de los cinco ya existe en el seed: no se crea ninguno', () => {
    const seed = read('apps/backend/prisma/seeds/permissions-roles.seed.ts');
    for (const key of O6) {
      const { load, revert } = IMPORT_TARGET_PERMISSIONS[key];
      for (const name of [...Object.values(load).flat(), ...(revert ?? [])]) {
        expect({ name, seeded: seed.includes(`name: '${name}'`) }).toEqual({ name, seeded: true });
      }
    }
  });

  it('lotes, saldos y planes van al Importador desde Vex; bodegas y reservas no son de alto impacto', () => {
    const handoff = O6.filter((key) => IMPORT_TARGET_MOVEMENTS[key].every((m) => IMPORT_VEX_HANDOFF_MOVEMENTS.includes(m)));
    expect(handoff).toEqual(['inventory_batches', 'wallets_opening', 'layaway_opening']);
  });

  it('orden de carga: bodegas antes de todo stock, lotes con el stock, balance antes de los saldos, saldos antes de planes y reservas', () => {
    for (const stock of ['products', 'inventory_batches', 'inventory_adjustments', 'org_inventory_adjustments', 'serial_numbers', 'purchase_orders'] as const) {
      expect(at('locations')).toBeLessThan(at(stock));
    }
    expect(at('inventory_batches')).toBe(at('inventory_adjustments') - 1);
    expect(at('opening_balances')).toBeLessThan(at('wallets_opening'));
    expect(at('wallets_opening')).toBeLessThan(at('layaway_opening'));
    expect(at('wallets_opening')).toBeLessThan(at('bookings_opening'));
    for (const stock of ['products', 'inventory_adjustments'] as const) expect(at(stock)).toBeLessThan(at('layaway_opening'));
    expect(at('services')).toBeLessThan(at('bookings_opening'));
  });

  it('el orden de los destinos de antes no cambia', () => {
    expect(IMPORT_TARGET_KEYS.filter((key) => !(O6 as readonly string[]).includes(key))).toEqual([
      'chart_of_accounts', 'suppliers', 'customers', 'memberships', 'crm_segment_members', 'employees', 'products',
      'service_stations', 'services', 'menu_items', 'recipes', 'price_tier_overrides', 'serial_numbers', 'product_images_zip',
      'rooms', 'inventory_adjustments', 'org_inventory_adjustments', 'purchase_orders', 'expenses', 'bank_statement',
      'receivables_opening', 'payables_opening', 'opening_balances', 'journal_entries', 'document_lines', 'received_documents_xml',
    ]);
  });

  it('orden topológico: quien arrastra a otro al deshacer siempre carga antes que él', () => {
    for (const [parent, children] of Object.entries(IMPORT_REVERT_DEPENDENCIES)) {
      if (!isImportTargetKey(parent)) continue;
      for (const child of children) {
        expect({ parent, child, before: at(parent) < at(child as ImportTargetKey) }).toEqual({ parent, child, before: true });
      }
    }
  });

  it('deshacer: qué arrastra cada padre de los cinco, y el balance avisa de lo cargado sin asiento', () => {
    const parentsOf = (key: ImportRevertNode) =>
      (Object.keys(IMPORT_REVERT_DEPENDENCIES) as ImportRevertNode[]).filter((p) => IMPORT_REVERT_DEPENDENCIES[p].includes(key)).sort();
    expect(IMPORT_REVERT_DEPENDENCIES.locations).toEqual([
      'serial_numbers', 'inventory_batches', 'inventory_adjustments', 'org_inventory_adjustments', 'purchase_orders',
    ]);
    expect(IMPORT_REVERT_DEPENDENCIES.inventory_batches).toEqual(['inventory_adjustments']);
    expect(parentsOf('locations')).toEqual([]);
    expect(parentsOf('inventory_batches')).toEqual(['locations', 'products']);
    expect(parentsOf('wallets_opening')).toEqual(['chart_of_accounts', 'customers']);
    expect(parentsOf('layaway_opening')).toEqual(['chart_of_accounts', 'customers', 'products']);
    expect(parentsOf('bookings_opening')).toEqual(['customers', 'services']);
    expect(IMPORT_REVERT_SOFT_DEPENDENCIES.opening_balances).toEqual([
      'inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches', 'receivables_opening', 'payables_opening', 'wallets_opening', 'layaway_opening',
    ]);
  });

  it('lotes y planes separe toman los cerrojos de lo que escribe existencias', () => {
    for (const key of ['inventory_batches', 'layaway_opening'] as const) {
      expect(importApplyLockKeys(5, [key])).toEqual(importApplyLockKeys(5, ['inventory_adjustments']));
    }
    expect(importApplyLockKeys(5, ['locations', 'wallets_opening', 'bookings_opening'])).toEqual([importApplyLockKey(5)]);
  });

  it('IMPORT_ARCHIVE_KINDS: todos los de antes, en su orden, más los de §18.3 que faltaban', () => {
    expect(IMPORT_ARCHIVE_KINDS).toEqual([
      'historical_sales', 'quotes', 'fixed_assets', 'locations', 'bank_accounts', 'cost_centers', 'payroll_history',
      'purchases_history', 'payments_history', 'credit_notes', 'inventory_movements', 'cash_sessions', 'lodging_reservations',
      'commissions', 'settled_receivables', 'coupons', 'promotions', 'crm_records', 'vehicles', 'shipping_rates',
      'employee_advances', 'layaway_history', 'bookings_history', 'attachments', 'hidden_sheet', 'other',
    ]);
    allCopies.forEach((path) => expect({ path, old: read(path).includes('IMPORT_UNSUPPORTED_KINDS') }).toEqual({ path, old: false }));
  });

  it('topes propios de solo archivo, sin mover los de cargar en módulos', () => {
    expect(IMPORT_ARCHIVE_MAX_ROWS).toBe(1_000_000);
    expect(IMPORT_ARCHIVE_MAX_BYTES).toBe(500 * 1024 * 1024);
    expect([IMPORT_MAX_ROWS, IMPORT_SPLIT_MAX_PARTS, IMPORT_SPLIT_MAX_ROWS]).toEqual([50_000, 2, 100_000]);
    expect([IMPORT_LIMITS.maxRowsPerRun, IMPORT_LIMITS.maxBytesPerRun]).toEqual([50_000, 150 * 1024 * 1024]);
  });

  it('ImportSplitView: dos partes con la misma forma de antes, y N partes', () => {
    const two: ImportSplitView = {
      group_id: 'g', part: 2, total: 2, requested: true, blocked_by_part: 1,
      siblings: [{ public_id: 'p', number: 12, part: 1, status: 'applying' }],
    };
    expect(JSON.parse(JSON.stringify(two))).toEqual({
      group_id: 'g', part: 2, total: 2, requested: true, blocked_by_part: 1,
      siblings: [{ public_id: 'p', number: 12, part: 1, status: 'applying' }],
    });
    // Not literals any more: seven monthly parts fit.
    const parts: number = 7;
    const many: ImportSplitView = { ...two, part: parts, total: parts, blocked_by_part: parts - 1, siblings: [] };
    expect([many.part, many.total, many.blocked_by_part]).toEqual([7, 7, 6]);
    expect(read(SHARED_FILES[0].canonical)).not.toMatch(/part: 1 \| 2|total: 2;/);
  });

  it('tarjeta de anticipos: una por cuenta, con cuatro respuestas y lo que falta en cada una', () => {
    expect(IMPORT_DECISION_KINDS).toContain('opening_includes_advances');
    expect(IMPORT_OPENING_ADVANCES_ANSWERS).toEqual(['both', 'wallets', 'layaway', 'none']);
    // Balance of 100.000 against 50.000 and 120.000: none matches; two answers fall short.
    const details: ImportOpeningAdvancesDetails = {
      account_code: '280505', account_name: 'Anticipos de clientes',
      balance: 100_000, wallets: 50_000, layaway: 120_000, total: 170_000, difference: -70_000,
      missing: { both: 70_000, layaway: 20_000 },
    };
    expect(details.total).toBe(details.wallets + details.layaway);
    expect(IMPORT_ACCOUNTING_SOURCE_TYPES).toEqual(expect.arrayContaining(['import_opening_wallet', 'import_opening_layaway']));
  });
});

describe('imports contracts v2 · códigos de error (§13.5)', () => {
  it('every IMPORT_* code of the contract exists in error-codes.ts with its own key', () => {
    IMPORT_ERROR_CODES.forEach((code) => {
      const entry = findErrorCodeEntry(code);
      expect({ code, found: entry?.code }).toEqual({ code, found: code });
    });
    expect(findErrorCodeEntry('IMPORT_SPLIT_ORDER')?.httpStatus).toBe(409);
    expect(findErrorCodeEntry('IMPORT_RUN_AI_REVIEW_REQUIRED')?.httpStatus).toBe(422);
    expect(findErrorCodeEntry('IMPORT_AI_RANGE_INVALID')?.httpStatus).toBe(422);
    expect(findErrorCodeEntry('IMPORT_VEX_HANDOFF_REQUIRED')?.httpStatus).toBe(409);
    expect(findErrorCodeEntry('AI_APP_RETENTION_PROVIDER_REQUIRED')?.httpStatus).toBe(422);
  });

  it('error-codes.ts has no IMPORT_* code outside the closed list', () => {
    const catalogue = ERROR_CODE_ENTRIES.map((e) => e.code).filter((c) => c.startsWith('IMPORT_'));
    expect([...catalogue].sort()).toEqual([...IMPORT_ERROR_CODES].sort());
  });
});

describe('imports contracts v2 · formas (§3.5, §14.12)', () => {
  it('views, consent and handler types compose (compile-time check)', async () => {
    const consent: ImportAiConsent = {
      mode: 'range',
      ranges: [{ source_id: 1, from: 1, to: 3 }],
      accepted_by: 9,
      accepted_at: '2026-12-10T10:00:00.000Z',
      estimate: { tokens: 1000, tokens_with_margin: 1200, plan_month_percent: 2, by_source: [] },
      accepted_estimate: { tokens_with_margin: 1200 },
      provider_note: null,
    };
    const withPages: ImportAiConsent = {
      mode: 'all',
      accepted_by: 9,
      accepted_at: '2026-12-10T10:00:00.000Z',
      estimate: { tokens: 1, tokens_with_margin: 2, plan_month_percent: null, by_source: [] },
      accepted_estimate: { tokens_with_margin: 2 },
      provider_note: null,
      // @ts-expect-error ImportAiConsent has no `pages` field (rereads are ai_batches)
      pages: [1],
    };
    expect(withPages).toBeDefined();

    const source: ImportSourceView = {
      source_id: 1,
      file_name: 'inventario.pdf',
      format: 'pdf',
      size: 1024,
      pages_total: 12,
      pages_done: 10,
      pages_unread: [11, 12],
      pages_failed_ai: [{ page: 4, code: 'invalid_output' }],
      status: 'partial',
      duplicate_of: { via: 'template', loaded_at: '2026-12-01T00:00:00.000Z' },
      row_limit: { rows: 70_000, max: 50_000, split_max: 100_000, can_split: true },
    };
    const view: ImportRunView = {
      public_id: 'p',
      number: 12,
      origin: 'importer',
      status: 'needs_input',
      needs_input_reason: 'ai_quota',
      failure_code: null,
      available_actions: ['resume_at_reset', 'buy_topup', 'continue_partial'],
      revision: 3,
      can_confirm: false,
      confirm_mode: 'load',
      close_reason: null,
      expires_at: '2026-12-11T00:00:00.000Z',
      can_extend: true,
      completed_at: null,
      undo_until: null,
      can_continue_until: null,
      detail_level: 'full',
      actor: { name: 'Ana', is_me: true },
      split: {
        group_id: 'g',
        part: 1,
        total: 2,
        requested: true,
        siblings: [{ public_id: 'q', number: 13, part: 2, status: 'ready' }],
      },
      ai_plan_enabled: true,
      ai_consent: { ...consent, available_state: 'exhausted', percent_of_available: null },
      classifier_estimate: { tokens: 300, percent_of_available: 1 },
      counters: { created: 0, updated: 0, skipped: 0, errors: 0, reverted: 0, blocked: 0, ai_tokens: 900 },
      eta_range: null,
      message_key: 'imports.status.ai_quota',
      decisions_open: 0,
      sources: [source],
      tables: [],
      relations: [],
    };
    expect(view.sources[0].pages_failed_ai).toHaveLength(1);
    expect(IMPORT_PROGRESS_EVENT).toBe('import.progress');

    const snapshot: ImportJobSnapshot = {
      run_id: 1,
      public_id: 'p',
      store_id: 1,
      organization_id: 1,
      user_id: 1,
      roles: ['owner'],
      permissions: [IMPORT_PERMISSIONS.use],
      request_id: 'import-run-p',
    };
    const handler: ImportTargetHandler = {
      key: 'suppliers',
      movements: ['create'],
      fields: [],
      relations: [],
      dependsOn: [],
      matchKeys: [['document']],
      requiredPermission: { create: ['store:inventory:suppliers:create'] },
      revertPermission: ['store:inventory:suppliers:update'],
      atomicity: 'page',
      undo: 'exact',
      impact: () => 'low',
      validateRows: async () => [],
      applyPage: async (_rows, ctx: ApplyCtx) => [
        { row_id: BigInt(ctx.snapshot.run_id), status: 'created', entity_id: 4 },
      ],
      snapshotBefore: async () => ({}),
      captureAfter: async () => ({}),
      laterActivity: async (_items, _ctx: RevertCtx) => [],
      revert: async () => [],
    };
    const extractor: Extractor = {
      key: 'csv',
      canHandle: (src) => src.format === 'sheet',
      async *extract() {
        yield { table_key: 's1', locator: 'Hoja1', rows: [['A1']], first_row_number: 1, done: true };
      },
    };
    expect(importHandlerPermissionProblems(handler)).toEqual([]);
    const rows = await handler.applyPage([], { tx: {} as ApplyCtx['tx'], snapshot, run_public_id: 'p' });
    expect(rows[0].status).toBe('created');
    const chunks: RawTableChunk[] = [];
    for await (const chunk of extractor.extract(
      { source_id: 1, file_name: 'a.csv', mime: 'text/csv', format: 'sheet', size_bytes: 3 },
      { store_id: 1, locale: 'es-CO' },
    ))
      chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    // u6-24: the merged ranges are optional, an extractor without them still fits.
    expect(chunks[0].merges).toBeUndefined();
    const merged: RawTableChunk = { ...chunks[0], merges: [{ first_row: 2, last_row: 4, first_col: 0, last_col: 0 }] };
    expect(merged.merges).toHaveLength(1);
  });
});
