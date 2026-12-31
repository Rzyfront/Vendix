/**
 * IMPORTS_CONTRACT — the shared vocabulary of the universal importer (the data
 * gateway), version 2: run statuses and the ONE transition table, needs-input
 * reasons, target keys, the movement catalogue with its two flags, the
 * permission table per target, deferred / unsupported kinds, undo
 * dependencies, the shapes the API and the SSE stream exchange with the panel
 * (`ImportRunView`, `ImportSourceView`, `ImportAiConsent`), the closed
 * `IMPORT_*` error catalogue and the unique names (queues, permissions,
 * panel_ui key, S3 prefix, Redis keys, BullMQ ids, source_module marks).
 *
 * Plan: odd/tasks/importador-universal.md (ODD v2) §3.5 (data contracts,
 * prevails over UNITS), §4.6, §5.2–§5.6, §7.2, §8.3–§8.5, §9.2, §9.5, §11.1,
 * §12.1, §13.2, §13.5, §14.5, §14.9, §14.12. Unit u0-03 is the single owner
 * (§16.3): the other units import it and never edit it.
 *
 * Canonical source. Same pattern as `ai-attachments.ts`: it lives in
 * `libs/shared-types` and is copied BYTE FOR BYTE to the two runtimes, because
 * no executable package is shared between Nest and Angular:
 *
 *   - apps/backend/src/domains/store/imports/contracts/imports-contract.ts
 *   - apps/frontend/src/app/shared/constants/imports-contract.ts
 *
 * `apps/backend/src/domains/store/imports/contracts/imports-contract.spec.ts`
 * fails if any copy drifts. Edit this file, then copy it over both mirrors.
 *
 * Pure data + pure functions: no imports, no runtime dependencies. Backend-only
 * contracts (ImportTargetHandler, Extractor, ImportJobSnapshot, ApplyCtx,
 * RevertCtx) live in `import-target-handler.types.ts`; decisions and limits in
 * `import-decisions.ts`.
 *
 * Only `public_id` (UUID) leaves the backend: no numeric run id travels in
 * URLs, SSE events, S3 keys, BullMQ ids, source_module marks or Vex.
 */

// ─── Run lifecycle (§13.2) ──────────────────────────────────────────────────

export const IMPORT_RUN_STATUSES = [
  'uploaded',
  'analyzing',
  'needs_input',
  'ready',
  /** Waits for every load lock of the run (C5). */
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
] as const;

export type ImportRunStatus = (typeof IMPORT_RUN_STATUSES)[number];

/** A run in one of these statuses still has work or a decision ahead. */
export const IMPORT_RUN_ACTIVE_STATUSES: readonly ImportRunStatus[] = [
  'uploaded',
  'analyzing',
  'needs_input',
  'ready',
  'queued',
  'applying',
  'reverting',
];

/** Statuses whose staging rows count against `maxLiveStagingRowsPerStore` (§12.1). */
export const IMPORT_RUN_LIVE_STAGING_STATUSES: readonly ImportRunStatus[] = [
  'analyzing',
  'needs_input',
  'ready',
  'queued',
  'applying',
];

/**
 * Nothing runs on its own from these statuses. `completed`, `partial` and
 * `partially_reverted` can still be undone inside the window; a `partial` can
 * be continued; `failed`, `cancelled`, `expired` and `reverted` are final.
 */
export const IMPORT_RUN_TERMINAL_STATUSES: readonly ImportRunStatus[] = [
  'completed',
  'partial',
  'partially_reverted',
  'failed',
  'cancelled',
  'expired',
  'reverted',
];

export const isImportRunStatus = (value: unknown): value is ImportRunStatus =>
  typeof value === 'string' &&
  (IMPORT_RUN_STATUSES as readonly string[]).includes(value);

/** Closed reasons of `needs_input` (same list in §4.6 and §13.2). */
export const IMPORT_NEEDS_INPUT_REASONS = [
  'decisions',
  'ai_consent',
  /** The AI pool ran out mid-read (`AI_POOL_001`, §8.5). */
  'ai_quota',
  /** Mandatory L work and a plan with AI cap 0 (the ONLY cause). */
  'ai_unavailable',
  /** `SUBSCRIPTION_002/003/004` from the engine (`details.gate = 'state'`). */
  'subscription_state',
  /** Store requires approving inventory adjustments (§5.3.2). */
  'approval',
] as const;

export type NeedsInputReason = (typeof IMPORT_NEEDS_INPUT_REASONS)[number];

export const isNeedsInputReason = (value: unknown): value is NeedsInputReason =>
  typeof value === 'string' &&
  (IMPORT_NEEDS_INPUT_REASONS as readonly string[]).includes(value);

/**
 * `partial → completed` (`user_closed`, `auto_closed` at `undo_until`) and a
 * run of document lines handed to POP / dispatch notes (`handed_off`, u3-16).
 */
export const IMPORT_RUN_CLOSE_REASONS = [
  'user_closed',
  'auto_closed',
  'handed_off',
] as const;

export type ImportRunCloseReason = (typeof IMPORT_RUN_CLOSE_REASONS)[number];

/** Closed `import_runs.failure_code`; every entry to `failed` sets one (§13.2). */
export const IMPORT_FAILURE_CODES = [
  /** sha256 or `headObjectMeta` do not match (uploaded → failed). */
  'upload_unverified',
  /** Analysis could not finish after the retries (§13.4). */
  'analysis_infra',
  /** Every source is damaged or in an unsupported format. */
  'file_unreadable',
  /** The load applied no page because of data or permissions (§13.2). */
  'apply_nothing_applied',
] as const;

export type ImportRunFailureCode = (typeof IMPORT_FAILURE_CODES)[number];

/** Why an undo ended a run without passing through `reverting`. */
export type ImportRevertTransitionReason = 'replaced';

/**
 * A position in the state machine: `needs_input` always carries its reason.
 * Node keys are `status` or `needs_input:<reason>`.
 */
export type ImportRunNode =
  | Exclude<ImportRunStatus, 'needs_input'>
  | `needs_input:${NeedsInputReason}`;

export interface ImportRunPosition {
  status: ImportRunStatus;
  needs_input_reason?: NeedsInputReason | null;
}

/**
 * THE adjacency table of §13.2, per node (a `needs_input` reason is a node).
 * «revisión» = `ready` or `needs_input:decisions`. Notes:
 * - `needs_input:ai_consent → needs_input:ai_quota` is `read_at_reset` (§8.5).
 * - `needs_input:ai_quota` never goes straight to `ready`: «Continuar con lo
 *   leído» goes through `needs_input:decisions` or a re-analysis.
 * - `completed | partial | partially_reverted → partially_reverted | reverted`
 *   is the atomic «Reemplazar» edge (only with reason `replaced`, without
 *   passing through `reverting`).
 * - There is no `reverting → failed`: each undo outcome lives in
 *   `import_reverts.status`.
 * Edge constraints (continuation, pages applied, close / failure reasons) are
 * enforced by `checkImportRunTransition`.
 */
export const IMPORT_RUN_NODE_TRANSITIONS: Readonly<
  Record<ImportRunNode, readonly ImportRunNode[]>
> = {
  uploaded: ['analyzing', 'cancelled', 'failed', 'expired'],
  analyzing: [
    'needs_input:decisions',
    'needs_input:ai_consent',
    'needs_input:ai_quota',
    'needs_input:ai_unavailable',
    'needs_input:subscription_state',
    'ready',
    'failed',
    'cancelled',
  ],
  'needs_input:decisions': ['ready', 'analyzing', 'cancelled', 'expired'],
  'needs_input:ai_consent': [
    'analyzing',
    'ready',
    'needs_input:decisions',
    'needs_input:ai_quota',
    'cancelled',
    'expired',
  ],
  'needs_input:ai_quota': [
    'analyzing',
    'needs_input:decisions',
    'cancelled',
    'expired',
  ],
  'needs_input:ai_unavailable': [
    'ready',
    'needs_input:decisions',
    'cancelled',
    'expired',
  ],
  'needs_input:subscription_state': [
    'ready',
    'needs_input:decisions',
    'analyzing',
    'cancelled',
    'expired',
  ],
  'needs_input:approval': ['queued', 'partial', 'cancelled', 'expired'],
  // `completed` only with `close_reason = 'handed_off'`: a run of document
  // lines handed to POP or dispatch notes, 0 writes (u3-16).
  ready: ['queued', 'analyzing', 'needs_input:decisions', 'cancelled', 'expired', 'completed'],
  queued: ['applying', 'ready', 'cancelled', 'partial'],
  applying: [
    'completed',
    'partial',
    'failed',
    'ready',
    'cancelled',
    'needs_input:approval',
  ],
  completed: ['reverting', 'partially_reverted', 'reverted'],
  partial: ['queued', 'reverting', 'completed', 'partially_reverted', 'reverted'],
  partially_reverted: ['reverting', 'partially_reverted', 'reverted'],
  reverting: ['completed', 'partial', 'partially_reverted', 'reverted'],
  failed: [],
  cancelled: [],
  expired: [],
  reverted: [],
};

/** Node key of a position (`needs_input` without a reason has no node). */
export function importRunNode(position: ImportRunPosition): ImportRunNode | null {
  if (position.status !== 'needs_input') return position.status;
  return isNeedsInputReason(position.needs_input_reason)
    ? `needs_input:${position.needs_input_reason}`
    : null;
}

const statusOfNode = (node: ImportRunNode): ImportRunStatus =>
  node.startsWith('needs_input:') ? 'needs_input' : (node as ImportRunStatus);

/**
 * Status-level projection of `IMPORT_RUN_NODE_TRANSITIONS` (fuente única,
 * §3.5): what `runs/import-run-state.ts` uses for compare-and-set source
 * lists. Reason-level rules live in `checkImportRunTransition`.
 */
export const IMPORT_RUN_TRANSITIONS: Readonly<
  Record<ImportRunStatus, readonly ImportRunStatus[]>
> = (() => {
  const table = {} as Record<ImportRunStatus, ImportRunStatus[]>;
  for (const status of IMPORT_RUN_STATUSES) table[status] = [];
  for (const from of Object.keys(IMPORT_RUN_NODE_TRANSITIONS) as ImportRunNode[]) {
    const fromStatus = statusOfNode(from);
    for (const to of IMPORT_RUN_NODE_TRANSITIONS[from]) {
      const toStatus = statusOfNode(to);
      if (!table[fromStatus].includes(toStatus)) table[fromStatus].push(toStatus);
    }
  }
  return table;
})();

export interface ImportRunTransitionContext {
  /** Σ `import_tables.apply_cursor.pages_done` over every table of the run. */
  pages_done: number;
  /** Not null = the run already wrote data: it is a continuation. */
  completed_at: Date | string | null;
  /** Required by `partial → completed` and `ready → completed` (`handed_off`). */
  close_reason?: ImportRunCloseReason | null;
  /** Required by the atomic «Reemplazar» edge. */
  revert_reason?: ImportRevertTransitionReason | null;
  /** Required by every entry to `failed`. */
  failure_code?: ImportRunFailureCode | null;
}

export type ImportRunTransitionRejection =
  | 'unknown_position'
  | 'edge_not_allowed'
  /** A continuation never ends in `ready`, `cancelled` or `expired` (§13.2). */
  | 'continuation_keeps_partial'
  /** The edge requires `pages_done = 0` and no continuation. */
  | 'pages_already_applied'
  /** The edge requires applied pages or a continuation. */
  | 'nothing_applied'
  | 'close_reason_required'
  | 'replace_reason_required'
  | 'failure_code_required';

export type ImportRunTransitionCheck =
  | {
      ok: true;
      /** Fix `completed_at` and `undo_until` in this same write (first time only). */
      sets_completion: boolean;
    }
  | { ok: false; rejection: ImportRunTransitionRejection };

const REPLACE_SOURCES: readonly ImportRunNode[] = [
  'completed',
  'partial',
  'partially_reverted',
];
const REPLACE_TARGETS: readonly ImportRunNode[] = ['partially_reverted', 'reverted'];
const CONTINUATION_SOURCES: readonly ImportRunNode[] = [
  'queued',
  'applying',
  'needs_input:approval',
];
const CONTINUATION_FORBIDDEN: readonly ImportRunNode[] = [
  'ready',
  'cancelled',
  'expired',
];

/**
 * The one guard of §13.2: edge of the table + its constraints. Pure: the
 * caller still writes with compare-and-set (`updateMany where status …`).
 */
export function checkImportRunTransition(
  from: ImportRunPosition,
  to: ImportRunPosition,
  ctx: ImportRunTransitionContext,
): ImportRunTransitionCheck {
  const a = importRunNode(from);
  const b = importRunNode(to);
  if (!a || !b) return { ok: false, rejection: 'unknown_position' };
  if (!IMPORT_RUN_NODE_TRANSITIONS[a].includes(b)) {
    return { ok: false, rejection: 'edge_not_allowed' };
  }

  const continuation = ctx.completed_at !== null && ctx.completed_at !== undefined;
  const applied = ctx.pages_done > 0;

  if (REPLACE_SOURCES.includes(a) && REPLACE_TARGETS.includes(b)) {
    if (ctx.revert_reason !== 'replaced') {
      return { ok: false, rejection: 'replace_reason_required' };
    }
  }
  if (CONTINUATION_SOURCES.includes(a) && CONTINUATION_FORBIDDEN.includes(b)) {
    if (continuation) return { ok: false, rejection: 'continuation_keeps_partial' };
    if (applied) return { ok: false, rejection: 'pages_already_applied' };
  }
  if (b === 'failed') {
    if (continuation || applied) {
      return { ok: false, rejection: 'pages_already_applied' };
    }
    if (
      !ctx.failure_code ||
      !(IMPORT_FAILURE_CODES as readonly string[]).includes(ctx.failure_code)
    ) {
      return { ok: false, rejection: 'failure_code_required' };
    }
  }
  // From `queued`, `applying` or `needs_input:approval`, `partial` needs
  // applied pages or a continuation: a run approved after applying pages
  // (`applying → needs_input:approval → queued`) has `pages_done > 0` and no
  // `completed_at` yet, and stopping it or exhausting its lock attempts must
  // keep what it wrote (`sets_completion` fixes `completed_at` here).
  if (b === 'partial' && CONTINUATION_SOURCES.includes(a)) {
    if (!applied && !continuation) {
      return { ok: false, rejection: 'nothing_applied' };
    }
  }
  // Document lines handed to an assistant (u3-16): the draft ends without
  // a load, so only `handed_off` closes it.
  if (a === 'ready' && b === 'completed') {
    if (ctx.close_reason !== 'handed_off') {
      return { ok: false, rejection: 'close_reason_required' };
    }
  }
  if (a === 'partial' && b === 'completed') {
    if (ctx.close_reason !== 'user_closed' && ctx.close_reason !== 'auto_closed') {
      return { ok: false, rejection: 'close_reason_required' };
    }
  }

  return {
    ok: true,
    sets_completion: !continuation && (b === 'completed' || b === 'partial'),
  };
}

/** Status-level check (the compare-and-set source list); reasons not included. */
export const canTransitionImportRunStatus = (
  from: ImportRunStatus,
  to: ImportRunStatus,
): boolean => IMPORT_RUN_TRANSITIONS[from]?.includes(to) ?? false;

// ─── Targets and movements (§5) ─────────────────────────────────────────────

/**
 * Modules the gateway writes to, in the load order of §5.4 (the registry uses
 * this order to break ties). Every legacy `BulkImportEntity` is also a target
 * key. A key in `IMPORT_DEFERRED_KINDS` has no handler integrated yet.
 */
export const IMPORT_TARGET_KEYS = [
  'chart_of_accounts',
  /** Warehouses: before anything that writes stock (O6, u6-07). */
  'locations',
  'suppliers',
  'customers',
  'memberships',
  'crm_segment_members',
  'employees',
  'products',
  'service_stations',
  'services',
  'menu_items',
  'recipes',
  'price_tier_overrides',
  'serial_numbers',
  'product_images_zip',
  'rooms',
  /** Batches and expiry dates, right before the stock that carries them (O6, u6-08). */
  'inventory_batches',
  'inventory_adjustments',
  'org_inventory_adjustments',
  'purchase_orders',
  'expenses',
  'bank_statement',
  'receivables_opening',
  'payables_opening',
  'opening_balances',
  /** Customer balances, layaway plans and future bookings, in this order (O6, u6-09 to u6-11). */
  'wallets_opening',
  'layaway_opening',
  'bookings_opening',
  'journal_entries',
  /** Writes nothing: lines handed to POP / dispatch notes (u3-16). */
  'document_lines',
  /** Writes nothing: hands the UBL XML to the reception flow (u3-18). */
  'received_documents_xml',
] as const;

export type ImportTargetKey = (typeof IMPORT_TARGET_KEYS)[number];

export const isImportTargetKey = (value: unknown): value is ImportTargetKey =>
  typeof value === 'string' &&
  (IMPORT_TARGET_KEYS as readonly string[]).includes(value);

/**
 * Entities a relation can point to without being an importable target
 * themselves (resolved against the store, or created after a decision card).
 * `locations` is also a target: off until O6, only looked up meanwhile.
 */
export const IMPORT_LOOKUP_ENTITIES = [
  'categories',
  'brands',
  'locations',
  'tax_categories',
  'menus',
  'menu_sections',
  'roles',
  'membership_plans',
] as const;

export type ImportLookupEntity = (typeof IMPORT_LOOKUP_ENTITIES)[number];

export type ImportRelationTarget = ImportTargetKey | ImportLookupEntity;

/** Movement catalogue (§5.2). */
export const IMPORT_MOVEMENT_KINDS = [
  'create',
  'update',
  'upsert',
  'price_update',
  'initial_stock',
  'stock_count',
  'stock_adjustment',
  'purchase',
  'document_lines',
  'opening_balance',
  'bank_statement',
  'chart_upsert',
  'journal_entry',
] as const;

export type MovementKind = (typeof IMPORT_MOVEMENT_KINDS)[number];

export const isImportMovementKind = (value: unknown): value is MovementKind =>
  typeof value === 'string' &&
  (IMPORT_MOVEMENT_KINDS as readonly string[]).includes(value);

export interface ImportMovementFlags {
  /**
   * D7/D13 · high impact = inventory/stock and accounting ONLY: Vex sends the
   * link to the Importer instead of confirming in the chat. No target forces
   * the link by itself (expenses are confirmed in the chat, SP30).
   */
  vex_handoff: boolean;
  /**
   * The preview always asks to confirm the movement, even when a rule
   * detected it with certainty (prices also warn per row beyond ±50 %).
   */
  always_confirm_in_preview: boolean;
}

export const IMPORT_MOVEMENT_CATALOG: Readonly<
  Record<MovementKind, ImportMovementFlags>
> = {
  create: { vex_handoff: false, always_confirm_in_preview: false },
  update: { vex_handoff: false, always_confirm_in_preview: false },
  upsert: { vex_handoff: false, always_confirm_in_preview: false },
  price_update: { vex_handoff: false, always_confirm_in_preview: true },
  initial_stock: { vex_handoff: true, always_confirm_in_preview: true },
  stock_count: { vex_handoff: true, always_confirm_in_preview: true },
  stock_adjustment: { vex_handoff: true, always_confirm_in_preview: true },
  purchase: { vex_handoff: false, always_confirm_in_preview: false },
  document_lines: { vex_handoff: false, always_confirm_in_preview: false },
  opening_balance: { vex_handoff: true, always_confirm_in_preview: true },
  bank_statement: { vex_handoff: true, always_confirm_in_preview: true },
  chart_upsert: { vex_handoff: true, always_confirm_in_preview: true },
  journal_entry: { vex_handoff: true, always_confirm_in_preview: true },
};

/** Movements that make Vex send the Importer link (K23, §10.3). */
export const IMPORT_VEX_HANDOFF_MOVEMENTS: readonly MovementKind[] =
  IMPORT_MOVEMENT_KINDS.filter((m) => IMPORT_MOVEMENT_CATALOG[m].vex_handoff);

/** Movements the preview always asks to confirm. */
export const IMPORT_ALWAYS_CONFIRM_MOVEMENTS: readonly MovementKind[] =
  IMPORT_MOVEMENT_KINDS.filter(
    (m) => IMPORT_MOVEMENT_CATALOG[m].always_confirm_in_preview,
  );

/** Price variation beyond which every row warns (`price_change` card, §14.5). */
export const IMPORT_PRICE_CHANGE_WARN_RATIO = 0.5;

/**
 * Movements per target: the ONLY source of the «Qué hacer» options (§14.4)
 * and of the movements a handler may declare.
 */
export const IMPORT_TARGET_MOVEMENTS: Readonly<
  Record<ImportTargetKey, readonly MovementKind[]>
> = {
  chart_of_accounts: ['chart_upsert'],
  locations: ['create'],
  suppliers: ['create', 'update', 'upsert'],
  customers: ['create', 'update', 'upsert'],
  memberships: ['create', 'update'],
  crm_segment_members: ['create'],
  employees: ['create', 'update'],
  products: ['create', 'update', 'upsert', 'price_update'],
  service_stations: ['create', 'update'],
  services: ['create', 'update'],
  menu_items: ['create', 'update'],
  recipes: ['create', 'update'],
  price_tier_overrides: ['create', 'update'],
  serial_numbers: ['create'],
  product_images_zip: ['create'],
  rooms: ['create'],
  inventory_batches: ['initial_stock'],
  inventory_adjustments: ['initial_stock', 'stock_count', 'stock_adjustment'],
  org_inventory_adjustments: ['initial_stock', 'stock_count', 'stock_adjustment'],
  purchase_orders: ['purchase'],
  expenses: ['create'],
  bank_statement: ['bank_statement'],
  receivables_opening: ['opening_balance'],
  payables_opening: ['opening_balance'],
  opening_balances: ['opening_balance'],
  wallets_opening: ['opening_balance'],
  layaway_opening: ['opening_balance'],
  bookings_opening: ['create'],
  journal_entries: ['journal_entry'],
  document_lines: ['document_lines'],
  received_documents_xml: ['create'],
};

// ─── Permissions per target (§5.5, the one table; §11.1 points here) ────────

export const IMPORT_PERMISSIONS = {
  /** Open the importer, upload, analyze, confirm and see one's OWN runs. */
  use: 'store:imports:use',
  /** Runs, history and documents of OTHER people. */
  read: 'store:imports:read',
  /** Undo (plus the target «Deshacer» column). */
  revert: 'store:imports:revert',
  /** Download the kept original file (D21, §18.2): owner and admin. */
  archive_read: 'store:imports:archive:read',
  /** Delete the kept original file (D21, §18.2): owner only. */
  archive_delete: 'store:imports:archive:delete',
  /** Download the rows of the historical archive in Excel (§18.2, u6-04): owner and admin. */
  archive_export: 'store:imports:archive:export',
} as const;

export type ImportPermission =
  (typeof IMPORT_PERMISSIONS)[keyof typeof IMPORT_PERMISSIONS];

/** New permissions declared by u0-03 and seeded by u3-12 (§5.5). */
export const IMPORT_NEW_TARGET_PERMISSIONS = {
  receivablesOpening: 'store:accounts_receivable:import_opening',
  payablesOpening: 'store:accounts_payable:import_opening',
} as const;

const P = {
  productsCreate: 'store:products:create',
  productsUpdate: 'store:products:update',
  tiersCreate: 'store:price-tiers:create',
  tiersUpdate: 'store:price-tiers:update',
  tiersDelete: 'store:price-tiers:delete',
  customersCreate: 'store:customers:create',
  customersUpdate: 'store:customers:update',
  membershipsCreate: 'store:memberships:create',
  membershipsUpdate: 'store:memberships:update',
  suppliersCreate: 'store:inventory:suppliers:create',
  suppliersUpdate: 'store:inventory:suppliers:update',
  employeesUpload: 'store:payroll:employees:bulk:upload',
  employeesUpdate: 'store:payroll:employees:update',
  menusUpdate: 'store:menus:update',
  recipesCreate: 'store:recipes:create',
  recipesUpdate: 'store:recipes:update',
  reservationsCreate: 'store:reservations:create',
  reservationsUpdate: 'store:reservations:update',
  locationsCreate: 'store:inventory:locations:create',
  locationsUpdate: 'store:inventory:locations:update',
  walletsAdjust: 'store:wallets:adjust',
  layawayCreate: 'store:layaway:create',
  layawayUpdate: 'store:layaway:update',
  adjustmentsCreate: 'store:inventory:adjustments:create',
  poCreate: 'store:orders:purchase_orders:create',
  poCancel: 'store:orders:purchase_orders:cancel',
  chartCreate: 'store:accounting:chart_of_accounts:create',
  chartUpdate: 'store:accounting:chart_of_accounts:update',
  entriesCreate: 'store:accounting:journal_entries:create',
  entriesPost: 'store:accounting:journal_entries:post',
  entriesVoid: 'store:accounting:journal_entries:void',
  expensesCreate: 'store:expenses:create',
  expensesCancel: 'store:expenses:cancel',
  bankCreate: 'store:accounting:bank_reconciliation:create',
  bankDelete: 'store:accounting:bank_reconciliation:delete',
  serialsCreate: 'store:inventory:serial_numbers:create',
  serialsDelete: 'store:inventory:serial_numbers:delete',
  lodgingWrite: 'store:lodging:inventory:write',
  segmentsManage: 'store:crm_segments:manage',
  orgAdjustmentsCreate: 'organization:inventory:adjustments:create',
  dispatchNotesCreate: 'store:dispatch_notes:create',
  receivedImport: 'invoicing:received:import',
  arImportOpening: IMPORT_NEW_TARGET_PERMISSIONS.receivablesOpening,
  apImportOpening: IMPORT_NEW_TARGET_PERMISSIONS.payablesOpening,
} as const;

export interface ImportTargetPermissions {
  /** «Cargar» column: every permission of the list, per movement. */
  load: Readonly<Partial<Record<MovementKind, readonly string[]>>>;
  /**
   * «Cargar» when ANY of the lists is enough (document lines go to POP or to
   * dispatch notes); absent for every other target.
   */
  load_any_of?: readonly (readonly string[])[];
  /**
   * «Deshacer» column, besides `store:imports:revert`. Undo archives or
   * restores, never creates: it asks for the target's update permission,
   * except the declared stock exception (a compensation is a new adjustment
   * that passes the approval gate, SP21). `null` = the target writes nothing,
   * so it has no undo.
   */
  revert: readonly string[] | null;
  /** Revert permission by item action, when it differs (price tiers). */
  revert_by_action?: Readonly<Partial<Record<'created' | 'updated', readonly string[]>>>;
}

const loadAll = (
  target: ImportTargetKey,
  create: readonly string[],
  withUpdate: readonly string[] = create,
): Partial<Record<MovementKind, readonly string[]>> => {
  const out: Partial<Record<MovementKind, readonly string[]>> = {};
  for (const movement of IMPORT_TARGET_MOVEMENTS[target]) {
    out[movement] = movement === 'create' ? create : withUpdate;
  }
  return out;
};

/** The ONE permission table of §5.5 (cargar, deshacer) per target. */
export const IMPORT_TARGET_PERMISSIONS: Readonly<
  Record<ImportTargetKey, ImportTargetPermissions>
> = {
  products: {
    load: loadAll('products', [P.productsCreate], [P.productsCreate, P.productsUpdate]),
    revert: [P.productsUpdate],
  },
  price_tier_overrides: {
    load: { create: [P.tiersCreate], update: [P.tiersUpdate] },
    revert: [P.tiersUpdate, P.tiersDelete],
    revert_by_action: { created: [P.tiersDelete], updated: [P.tiersUpdate] },
  },
  customers: {
    load: loadAll('customers', [P.customersCreate], [P.customersCreate, P.customersUpdate]),
    revert: [P.customersUpdate],
  },
  memberships: {
    load: loadAll('memberships', [P.membershipsCreate, P.customersCreate]),
    revert: [P.membershipsUpdate, P.customersUpdate],
  },
  suppliers: {
    load: loadAll('suppliers', [P.suppliersCreate], [P.suppliersCreate, P.suppliersUpdate]),
    revert: [P.suppliersUpdate],
  },
  employees: {
    load: loadAll('employees', [P.employeesUpload]),
    revert: [P.employeesUpdate],
  },
  menu_items: {
    load: loadAll('menu_items', [P.menusUpdate]),
    revert: [P.menusUpdate],
  },
  recipes: {
    load: loadAll('recipes', [P.recipesCreate]),
    revert: [P.recipesUpdate],
  },
  services: {
    load: loadAll('services', [P.productsCreate]),
    revert: [P.productsUpdate],
  },
  service_stations: {
    load: loadAll('service_stations', [P.reservationsUpdate]),
    revert: [P.reservationsUpdate],
  },
  inventory_adjustments: {
    load: loadAll('inventory_adjustments', [P.adjustmentsCreate]),
    revert: [P.adjustmentsCreate],
  },
  org_inventory_adjustments: {
    load: loadAll('org_inventory_adjustments', [P.orgAdjustmentsCreate]),
    revert: [P.orgAdjustmentsCreate],
  },
  purchase_orders: {
    load: { purchase: [P.poCreate] },
    revert: [P.poCancel],
  },
  chart_of_accounts: {
    load: { chart_upsert: [P.chartCreate, P.chartUpdate] },
    revert: [P.chartUpdate],
  },
  opening_balances: {
    load: { opening_balance: [P.entriesCreate, P.entriesPost] },
    revert: [P.entriesVoid],
  },
  journal_entries: {
    load: { journal_entry: [P.entriesCreate, P.entriesPost] },
    revert: [P.entriesVoid],
  },
  receivables_opening: {
    load: { opening_balance: [P.arImportOpening, P.entriesCreate, P.entriesPost] },
    revert: [P.arImportOpening, P.entriesVoid],
  },
  payables_opening: {
    load: { opening_balance: [P.apImportOpening, P.entriesCreate, P.entriesPost] },
    revert: [P.apImportOpening, P.entriesVoid],
  },
  expenses: {
    load: { create: [P.expensesCreate] },
    revert: [P.expensesCancel],
  },
  bank_statement: {
    load: { bank_statement: [P.bankCreate] },
    revert: [P.bankDelete],
  },
  serial_numbers: {
    load: { create: [P.serialsCreate] },
    revert: [P.serialsDelete],
  },
  product_images_zip: {
    load: { create: [P.productsCreate] },
    revert: [P.productsUpdate],
  },
  rooms: {
    load: { create: [P.lodgingWrite] },
    revert: [P.lodgingWrite],
  },
  crm_segment_members: {
    load: { create: [P.segmentsManage] },
    revert: [P.segmentsManage],
  },
  locations: {
    load: { create: [P.locationsCreate] },
    revert: [P.locationsUpdate],
  },
  /** Same declared exception as the stock: its undo is a new adjustment. */
  inventory_batches: {
    load: { initial_stock: [P.adjustmentsCreate] },
    revert: [P.adjustmentsCreate],
  },
  wallets_opening: {
    load: { opening_balance: [P.walletsAdjust, P.entriesCreate, P.entriesPost] },
    revert: [P.walletsAdjust, P.entriesVoid],
  },
  layaway_opening: {
    load: { opening_balance: [P.layawayCreate, P.entriesCreate, P.entriesPost] },
    revert: [P.layawayUpdate, P.entriesVoid],
  },
  bookings_opening: {
    load: { create: [P.reservationsCreate] },
    revert: [P.reservationsUpdate],
  },
  document_lines: {
    load: {},
    load_any_of: [[P.poCreate], [P.dispatchNotesCreate]],
    revert: null,
  },
  received_documents_xml: {
    load: { create: [P.receivedImport] },
    revert: null,
  },
};

/**
 * `assertPermissions`: every required permission is granted. DENIES when the
 * list is `undefined` or empty — a missing declaration never opens a door.
 */
export function importPermissionsSatisfied(
  granted: readonly string[],
  required: readonly string[] | null | undefined,
): boolean {
  if (!required || required.length === 0) return false;
  return required.every((permission) => granted.includes(permission));
}

/** «Cargar» of `target` × `movement` for `granted` (§5.5). */
export function importCanLoad(
  target: ImportTargetKey,
  movement: MovementKind,
  granted: readonly string[],
): boolean {
  const entry = IMPORT_TARGET_PERMISSIONS[target];
  if (!entry || !IMPORT_TARGET_MOVEMENTS[target].includes(movement)) return false;
  if (entry.load_any_of) {
    return entry.load_any_of.some((list) => importPermissionsSatisfied(granted, list));
  }
  return importPermissionsSatisfied(granted, entry.load[movement]);
}

/**
 * Full revert list of `target` (`store:imports:revert` + «Deshacer»), or
 * `null` when the target has no undo. `action` narrows price tiers.
 */
export function importRevertPermissions(
  target: ImportTargetKey,
  action?: 'created' | 'updated',
): readonly string[] | null {
  const entry = IMPORT_TARGET_PERMISSIONS[target];
  if (!entry || !entry.revert) return null;
  const own = (action && entry.revert_by_action?.[action]) || entry.revert;
  return [IMPORT_PERMISSIONS.revert, ...own];
}

/**
 * «Deshacer» of `target` for `granted`; other people's runs also need `:read`
 * (§11.1). Closed by default: without `is_author: true` the caller is treated
 * as not the author and `:read` is required too.
 */
export function importCanRevert(
  target: ImportTargetKey,
  granted: readonly string[],
  options: { action?: 'created' | 'updated'; is_author?: boolean } = {},
): boolean {
  const required = importRevertPermissions(target, options.action);
  if (!required) return false;
  const all =
    options.is_author === true ? required : [...required, IMPORT_PERMISSIONS.read];
  return importPermissionsSatisfied(granted, all);
}

/** What a handler declares about permissions (subset of `ImportTargetHandler`). */
export interface ImportHandlerPermissionDeclaration {
  key: ImportTargetKey;
  movements: readonly MovementKind[];
  requiredPermission?: Readonly<Partial<Record<MovementKind, readonly string[]>>>;
  revertPermission?: readonly string[] | null;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((p) => b.includes(p)) && b.every((p) => a.includes(p));

/**
 * Problems that keep a handler out of the registry (§3.5): a movement outside
 * the target catalogue, a movement without a permission list or with an empty
 * one, a writing target without `revertPermission`, or a declaration that
 * differs from `IMPORT_TARGET_PERMISSIONS` (§5.5, the one table: the handler,
 * the service and the UI never diverge). Empty array = valid.
 */
export function importHandlerPermissionProblems(
  handler: ImportHandlerPermissionDeclaration,
): string[] {
  const problems: string[] = [];
  const catalogue = IMPORT_TARGET_MOVEMENTS[handler.key];
  if (!catalogue) return [`unknown target "${String(handler.key)}"`];
  if (!handler.movements || handler.movements.length === 0) {
    problems.push(`target "${handler.key}" declares no movements`);
  }
  const declared = handler.requiredPermission;
  for (const movement of handler.movements ?? []) {
    if (!catalogue.includes(movement)) {
      problems.push(`movement "${movement}" is not in the catalogue of "${handler.key}"`);
    }
    const list =
      declared && typeof declared === 'object' ? declared[movement] : undefined;
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`movement "${movement}" of "${handler.key}" has no requiredPermission`);
      continue;
    }
    const entry = IMPORT_TARGET_PERMISSIONS[handler.key];
    const own = entry.load[movement];
    const expected = entry.load_any_of ?? (own ? [own] : []);
    if (expected.length > 0 && !expected.some((table) => sameList(list, table))) {
      problems.push(
        `movement "${movement}" of "${handler.key}" declares a requiredPermission different from §5.5`,
      );
    }
  }
  const tableRevert = IMPORT_TARGET_PERMISSIONS[handler.key].revert;
  if (tableRevert !== null) {
    const revert = handler.revertPermission;
    if (!Array.isArray(revert) || revert.length === 0) {
      problems.push(`target "${handler.key}" has no revertPermission`);
    } else if (!sameList(revert, tableRevert)) {
      problems.push(`target "${handler.key}" declares a revertPermission different from §5.5`);
    }
  }
  return problems;
}

// ─── Deferred and archive kinds (§5.6, §18.3) ──────────────────────────────────

/**
 * The ONE list of targets that are off (§5.6): a target is on when it is NOT
 * here. A table recognised as one of them is shown as «<Tipo>: aún no se
 * importa aquí» and stays in the saved file: 0 rows, no AI, never moved to
 * another module by similarity. The phase that switches a target on removes
 * its key with one line (§16.1); after O5 only the five of O6 stay (u6-31).
 */
export type ImportDeferredKind = ImportTargetKey;

export interface ImportDeferredKindEntry {
  label_key: string;
  /** Delivery that switches the target on (`ImportScopePhase`, §16.1). */
  phase: 'O2' | 'O3' | 'O4' | 'O5' | 'O6';
  /** Frontend route of today's «Carga con plantilla», when there is one (D4). */
  route?: string;
  /** Other modules that also take this data today (e.g. dispatch notes). */
  extra_routes?: readonly string[];
}

export const IMPORT_DEFERRED_KINDS: Readonly<
  Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>
> = {
  chart_of_accounts: {
    label_key: 'imports.deferred.chart_of_accounts',
    phase: 'O5',
  },
  memberships: {
    label_key: 'imports.deferred.memberships',
    phase: 'O5',
  },
  crm_segment_members: {
    label_key: 'imports.deferred.crm_segment_members',
    phase: 'O5',
    route: '/admin/customers/segments',
  },
  employees: {
    label_key: 'imports.deferred.employees',
    phase: 'O5',
    route: '/admin/payroll/employees',
  },
  service_stations: {
    label_key: 'imports.deferred.service_stations',
    phase: 'O5',
  },
  services: {
    label_key: 'imports.deferred.services',
    phase: 'O5',
    route: '/admin/products',
  },
  menu_items: {
    label_key: 'imports.deferred.menu_items',
    phase: 'O5',
  },
  recipes: {
    label_key: 'imports.deferred.recipes',
    phase: 'O5',
  },
  price_tier_overrides: {
    label_key: 'imports.deferred.price_tier_overrides',
    phase: 'O5',
  },
  serial_numbers: {
    label_key: 'imports.deferred.serial_numbers',
    phase: 'O5',
    route: '/admin/inventory/serials',
  },
  product_images_zip: {
    label_key: 'imports.deferred.product_images_zip',
    phase: 'O5',
    route: '/admin/products',
  },
  rooms: {
    label_key: 'imports.deferred.rooms',
    phase: 'O5',
    route: '/admin/hospitality/rooms',
  },
  org_inventory_adjustments: {
    label_key: 'imports.deferred.org_inventory_adjustments',
    phase: 'O5',
    /** Organization panel (org_admin.routes.ts → inventory → adjustments). */
    route: '/admin/inventory/adjustments',
  },
  purchase_orders: {
    label_key: 'imports.deferred.purchase_orders',
    phase: 'O5',
    route: '/admin/inventory/pop',
  },
  expenses: {
    label_key: 'imports.deferred.expenses',
    phase: 'O5',
    route: '/admin/expenses',
  },
  bank_statement: {
    label_key: 'imports.deferred.bank_statement',
    phase: 'O5',
    route: '/admin/accounting/bank-reconciliation',
  },
  receivables_opening: {
    label_key: 'imports.deferred.receivables_opening',
    phase: 'O5',
  },
  payables_opening: {
    label_key: 'imports.deferred.payables_opening',
    phase: 'O5',
  },
  opening_balances: {
    label_key: 'imports.deferred.opening_balances',
    phase: 'O5',
  },
  journal_entries: {
    label_key: 'imports.deferred.journal_entries',
    phase: 'O5',
  },
  locations: {
    label_key: 'imports.deferred.locations',
    phase: 'O6',
  },
  inventory_batches: {
    label_key: 'imports.deferred.inventory_batches',
    phase: 'O6',
  },
  wallets_opening: {
    label_key: 'imports.deferred.wallets_opening',
    phase: 'O6',
  },
  layaway_opening: {
    label_key: 'imports.deferred.layaway_opening',
    phase: 'O6',
  },
  bookings_opening: {
    label_key: 'imports.deferred.bookings_opening',
    phase: 'O6',
  },
  document_lines: {
    label_key: 'imports.deferred.document_lines',
    phase: 'O5',
    route: '/admin/inventory/pop',
    extra_routes: ['/admin/orders/dispatch-notes'],
  },
  received_documents_xml: {
    label_key: 'imports.deferred.received_documents_xml',
    phase: 'O5',
    route: '/admin/invoicing/received-documents',
  },
};

export const isImportDeferredKind = (value: unknown): value is ImportDeferredKind =>
  typeof value === 'string' &&
  Object.prototype.hasOwnProperty.call(IMPORT_DEFERRED_KINDS, value);

/** `true` when the current delivery loads this target (not in the deferred list). */
export const importTargetEnabled = (target: string): boolean =>
  !isImportDeferredKind(target);

/**
 * Data kept only to be consulted (the ONE list, §3.3, §5.6, §18.3): table
 * `status = 'unsupported'`, 0 confirmable rows, no extra AI, never assigned to
 * another module by similarity. The status and `unsupported_kind` keep their
 * names: tables already saved use them (u6-03 reads them as archive).
 */
export const IMPORT_ARCHIVE_KINDS = [
  'historical_sales',
  'quotes',
  'fixed_assets',
  /** Also a target since O6: while it is off, a list of warehouses is still this kind. */
  'locations',
  'bank_accounts',
  'cost_centers',
  'payroll_history',
  /** Purchases and supplier invoices already made: never purchase orders (D18). */
  'purchases_history',
  /** Cash receipts, payment vouchers: never payments of a receivable. */
  'payments_history',
  /** Credit and debit notes: never sent to DIAN. */
  'credit_notes',
  /** Kardex: never a stock adjustment, even with a «Cantidad» column. */
  'inventory_movements',
  'cash_sessions',
  'lodging_reservations',
  'commissions',
  'settled_receivables',
  'coupons',
  'promotions',
  /** Opportunities, tasks and notes of customers. */
  'crm_records',
  'vehicles',
  'shipping_rates',
  'employee_advances',
  /** Layaway plans finished or cancelled: the current ones are `layaway_opening`. */
  'layaway_history',
  /** Bookings already past: the future ones are `bookings_opening`. */
  'bookings_history',
  /** Documents of a ZIP, joined to their record (u6-14). */
  'attachments',
  /** A hidden sheet with data: set by the reader (u6-21a), never by a rule. */
  'hidden_sheet',
  'other',
] as const;

export type ImportUnsupportedKind = (typeof IMPORT_ARCHIVE_KINDS)[number];

export const isImportUnsupportedKind = (
  value: unknown,
): value is ImportUnsupportedKind =>
  typeof value === 'string' &&
  (IMPORT_ARCHIVE_KINDS as readonly string[]).includes(value);

/** Copy key of «<Tipo> · Vendix aún no los importa» (texts in §14.9, u5-03). */
export const importUnsupportedKindLabelKey = (kind: ImportUnsupportedKind): string =>
  `imports.unsupported.${kind}`;

// ─── Accounting source types and legacy locks (§5.3.4, C5) ──────────────────

/** `accounting_entries.source_type` written by the importer (§6.1). */
export const IMPORT_ACCOUNTING_SOURCE_TYPES = [
  'import_opening',
  'import_opening_receivable',
  'import_opening_payable',
  'import_opening_wallet',
  'import_opening_layaway',
  'import_journal',
] as const;

export type ImportAccountingSourceType =
  (typeof IMPORT_ACCOUNTING_SOURCE_TYPES)[number];

/**
 * Legacy lock types each target takes besides the store lock (C5, point 4):
 * `bulk-upload:active:{store}:{type}` with value `import:<public_id>`.
 * Everything that writes stock also takes `products` (the legacy products job
 * writes stock too). Targets not listed take only the store lock.
 */
export const IMPORT_LEGACY_LOCK_TYPES: Readonly<
  Partial<Record<ImportTargetKey, readonly string[]>>
> = {
  products: ['products'],
  product_images_zip: ['products'],
  inventory_adjustments: ['inventory_adjustments', 'products'],
  org_inventory_adjustments: ['inventory_adjustments', 'products'],
  inventory_batches: ['inventory_adjustments', 'products'],
  /** It reserves stock, like any layaway plan. */
  layaway_opening: ['inventory_adjustments', 'products'],
  customers: ['customers'],
  memberships: ['customers'],
  employees: ['employees'],
};

/** Every lock key a run takes in one store, in the fixed order (store lock, then types). */
export function importApplyLockKeys(
  storeId: number,
  targets: readonly ImportTargetKey[],
): string[] {
  const types = new Set<string>();
  for (const target of targets) {
    for (const type of IMPORT_LEGACY_LOCK_TYPES[target] ?? []) types.add(type);
  }
  return [
    importApplyLockKey(storeId),
    ...[...types].sort().map((type) => importLegacyLockKey(storeId, type)),
  ];
}

// ─── Undo dependencies between targets (§9.5) ───────────────────────────────

export type ImportRevertNode =
  | ImportTargetKey
  | 'categories'
  | 'brands'
  | 'membership_plans';

/**
 * Hard dependents inside one run: undoing the key always drags them. Acyclic
 * (pinned by the contract spec); every target is a key.
 */
export const IMPORT_REVERT_DEPENDENCIES: Readonly<
  Record<ImportRevertNode, readonly ImportRevertNode[]>
> = {
  chart_of_accounts: [
    'opening_balances',
    'journal_entries',
    'receivables_opening',
    'payables_opening',
    'wallets_opening',
    'layaway_opening',
  ],
  locations: [
    'serial_numbers',
    'inventory_batches',
    'inventory_adjustments',
    'org_inventory_adjustments',
    'purchase_orders',
  ],
  customers: [
    'receivables_opening',
    'memberships',
    'crm_segment_members',
    'wallets_opening',
    'layaway_opening',
    'bookings_opening',
  ],
  suppliers: ['payables_opening', 'purchase_orders'],
  categories: ['products'],
  brands: ['products'],
  products: [
    'inventory_adjustments',
    'org_inventory_adjustments',
    'price_tier_overrides',
    'recipes',
    'menu_items',
    'purchase_orders',
    'serial_numbers',
    'product_images_zip',
    'inventory_batches',
    'layaway_opening',
  ],
  /** The adjustment of the initial stock carries its batch. */
  inventory_batches: ['inventory_adjustments'],
  membership_plans: ['memberships'],
  service_stations: ['services'],
  memberships: [],
  crm_segment_members: [],
  employees: [],
  services: ['bookings_opening'],
  menu_items: [],
  recipes: [],
  price_tier_overrides: [],
  serial_numbers: [],
  product_images_zip: [],
  rooms: [],
  inventory_adjustments: [],
  org_inventory_adjustments: [],
  purchase_orders: [],
  expenses: [],
  bank_statement: [],
  receivables_opening: [],
  payables_opening: [],
  opening_balances: [],
  wallets_opening: [],
  layaway_opening: [],
  bookings_opening: [],
  journal_entries: [],
  document_lines: [],
  received_documents_xml: [],
};

/**
 * Soft dependents: shown with a warning and the «Deshacer también» box
 * (checked by default). Stock, receivables/payables, customer balances and
 * layaway plans loaded WITHOUT entry because the balance included them (D17,
 * §18.6.1).
 */
export const IMPORT_REVERT_SOFT_DEPENDENCIES: Readonly<
  Partial<Record<ImportRevertNode, readonly ImportRevertNode[]>>
> = {
  opening_balances: [
    'inventory_adjustments',
    'org_inventory_adjustments',
    'inventory_batches',
    'receivables_opening',
    'payables_opening',
    'wallets_opening',
    'layaway_opening',
  ],
};

// ─── Deciders and formats ───────────────────────────────────────────────────

/** Who took a decision (shown as «Lo reconocimos», «Recordado», …). */
export const IMPORT_DECIDERS = [
  'rule',
  'cache',
  'classifier',
  'llm',
  'user',
  'context',
] as const;

export type Decider = (typeof IMPORT_DECIDERS)[number];

/** Format classes the detector assigns to each source (§3.1 etapa 1, §7.2 E0). */
export const IMPORT_FORMAT_CLASSES = [
  'sheet',
  'pdf',
  'image',
  'json',
  'text',
  'xml',
  'zip',
  'bank',
] as const;

export type ImportFormatClass = (typeof IMPORT_FORMAT_CLASSES)[number];

// ─── Tables, fields and relations ───────────────────────────────────────────

/** Any extracted table, before classification. */
export interface RawTable {
  /** Stable id inside the run. */
  table_id: string;
  source_id: string;
  /** Human locator: sheet name, «pág. 3», «tabla 2 de Hoja1». */
  locator: string;
  headers: string[];
  rows: unknown[][];
  /** Extraction confidence, 0..1 (1 for deterministic parsers). */
  confidence: number;
}

/** A merged range of a sheet: 1-based source rows, 0-based columns, inclusive. */
export interface RawTableMergedRange {
  first_row: number;
  last_row: number;
  first_col: number;
  last_col: number;
}

/** One chunk of an extractor (≤ 1.000 rows), written to staging one by one. */
export interface RawTableChunk {
  /** Opaque: `s<n>` per sheet, `p<n>` per page, `ai-…` for L tables. */
  table_key: string;
  locator: string;
  headers?: string[];
  rows: unknown[][];
  first_row_number: number;
  done: boolean;
  /**
   * Merged ranges of the WHOLE table (spreadsheets), only in its first chunk:
   * the normalizer needs them before the first row.
   */
  merges?: RawTableMergedRange[];
  /**
   * 0-based columns whose «d.ddd» figures are all numbers of the workbook
   * («1.250» is 1.25 there, never 1250), only in the first chunk.
   */
  native_decimals?: number[];
}

export interface ImportColumnDecision {
  column: string;
  /** `null` = ignored column. */
  field: string | null;
  /** `null` when the decider does not report one. */
  confidence: number | null;
  decided_by: Decider;
  /** Stock column inside Products (`column_movement`, §5.3.2 b). */
  movement?: MovementKind;
}

/** Deterministic formatting operations of the `format` question (§7.7). */
export type ImportFormatOp =
  | { op: 'date_order'; column: string; order: 'dmy' | 'mdy' | 'ymd' }
  | { op: 'decimal_separator'; column: string; separator: ',' | '.' }
  | { op: 'unit'; column: string; unit: string }
  | { op: 'split'; column: string; into: string[]; pattern: string };

export interface ClassifiedTable {
  table_id: string;
  target: {
    key: ImportTargetKey;
    confidence: number | null;
    decided_by: Decider;
  };
  movement: {
    kind: MovementKind;
    confidence: number | null;
    decided_by: Decider;
    alternatives: MovementKind[];
  };
  /** Known source system (Siigo, Alegra, plantilla Vendix…), if detected. */
  source_system?: string;
  column_map: ImportColumnDecision[];
  /** Answer of the `format` question (§7.7); applied deterministically. */
  format_ops?: ImportFormatOp[];
}

export type FieldSpecType =
  | 'string'
  | 'text'
  | 'number'
  | 'integer'
  | 'money'
  | 'percent'
  | 'boolean'
  | 'date'
  | 'email'
  | 'phone'
  | 'document'
  | 'enum'
  | 'reference';

/** Destination schema of one field of a target. */
export interface FieldSpec {
  key: string;
  /** Spanish label shown in the panel. */
  label: string;
  type: FieldSpecType;
  required: boolean;
  /** Header synonyms used by the rule level and the mapper. */
  synonyms: string[];
  examples?: string[];
  /** Allowed values when `type === 'enum'`. */
  enum_values?: string[];
  max_length?: number;
  /** Unit its figure is kept in («kg»): a cell in another unit is not converted in silence. */
  unit?: string;
  description?: string;
}

/** A field that points to another entity. */
export interface RelationSpec {
  /** Field of this target that holds the reference (e.g. `category`). */
  field: string;
  target: ImportRelationTarget;
  /** Field of the target matched by value (e.g. `name`, `sku`, `document`). */
  target_field: string;
  cardinality: 'many_to_one' | 'many_to_many';
  /**
   * What to do when the referenced record does not exist:
   * - `ask_create`: mandatory decision card before creating it.
   * - `error`: the row fails.
   * - `leave_empty`: the reference stays empty.
   */
  on_missing: 'ask_create' | 'error' | 'leave_empty';
  required?: boolean;
}

// ─── Opaque row reference (§3.5) ────────────────────────────────────────────

/**
 * Opaque row id of staging and items: NEVER a file name nor a cell value,
 * ≤ 120 characters. Sheets `<source_id>:<table_key>:<row_number>`; PDF and
 * photos `<source_id>:p<page>:f<row>` (photos with strips
 * `<source_id>:p1:t<strip>:f<row>`). The readable location is built from
 * `table_id`, never from the `source_id` inside a row_ref.
 */
export type ImportRowRef = string;

export const IMPORT_ROW_REF_MAX_LENGTH = 120;

const ROW_REF_SHEET = /^[1-9]\d*:[a-z][a-z0-9-]{0,63}:[1-9]\d*$/;
const ROW_REF_DOCUMENT = /^[1-9]\d*:p[1-9]\d*(?::t[1-9]\d*)?:f[1-9]\d*$/;
const TABLE_KEY = /^[a-z][a-z0-9-]{0,63}$/;

const positiveInt = (value: number): boolean =>
  Number.isInteger(value) && value > 0;

/** Row of a sheet / delimited table. */
export function importSheetRowRef(
  sourceId: number,
  tableKey: string,
  rowNumber: number,
): ImportRowRef {
  if (!positiveInt(sourceId) || !positiveInt(rowNumber) || !TABLE_KEY.test(tableKey)) {
    throw new Error('Invalid row_ref parts: opaque ids and positive integers only');
  }
  return `${sourceId}:${tableKey}:${rowNumber}`;
}

/** Row read from a PDF page or a photo (strip optional). */
export function importDocumentRowRef(
  sourceId: number,
  page: number,
  row: number,
  strip?: number,
): ImportRowRef {
  if (
    !positiveInt(sourceId) ||
    !positiveInt(page) ||
    !positiveInt(row) ||
    (strip !== undefined && !positiveInt(strip))
  ) {
    throw new Error('Invalid row_ref parts: positive integers only');
  }
  return strip === undefined
    ? `${sourceId}:p${page}:f${row}`
    : `${sourceId}:p${page}:t${strip}:f${row}`;
}

/** Shape check only (row_ref is never parsed for display). */
export const isImportRowRef = (value: unknown): value is ImportRowRef =>
  typeof value === 'string' &&
  value.length <= IMPORT_ROW_REF_MAX_LENGTH &&
  (ROW_REF_SHEET.test(value) || ROW_REF_DOCUMENT.test(value));

// ─── Staging ────────────────────────────────────────────────────────────────

export type ImportRowAction = 'create' | 'update' | 'skip' | 'error';

export type ImportRowStatus = 'valid' | 'warning' | 'error' | 'excluded';

export interface ImportRowIssue {
  field?: string;
  code: string;
  message: string;
  severity: 'error' | 'warning';
  suggestion?: string;
}

/** `IMPORT_EXISTING_CHOICES` (import-decisions.ts) as a row carries it. */
export type ImportRowChoice = 'keep' | 'update' | 'replace' | 'create_separate';

/** One editable staging row (table `import_staging_rows`). */
export interface ImportStagingRow {
  id: number;
  table_id: string;
  row_ref: ImportRowRef;
  row_number: number;
  data: Record<string, unknown>;
  action: ImportRowAction;
  status: ImportRowStatus;
  existing_id?: number | null;
  /** What the person does with the record it repeats (§18.4.3); `keep` by default. */
  existing_choice?: ImportRowChoice | null;
  issues: ImportRowIssue[];
  /** Opaque: the row_ref of the head row of the group (§4.6). */
  group_key?: string | null;
  match_key?: string | null;
  raw?: Record<string, unknown> | null;
  edited?: boolean;
  row_version?: number;
  extraction_confidence?: number | null;
}

/** Result of `ImportTargetHandler.validateRows` for one row. */
export interface ImportRowValidation {
  row_id: number;
  status: Exclude<ImportRowStatus, 'excluded'>;
  action: ImportRowAction;
  existing_id?: number | null;
  /** Normalized payload, when the validator rewrites values. */
  data?: Record<string, unknown>;
  issues: ImportRowIssue[];
}

// ─── Decisions (§3.3, §14.5) ────────────────────────────────────────────────

/** Closed list = the rows of §14.5 (no `| string`). */
export const IMPORT_DECISION_KINDS = [
  'target',
  'column',
  'format',
  'relation',
  'movement',
  'column_movement',
  'location',
  'supplier',
  'purchase_lines',
  'segment',
  'duplicate',
  'price_change',
  'row_limit',
  'staging_capacity',
  'approval',
  'period',
  'balance_columns',
  'balance_sign',
  'result_accounts',
  'opening_plug',
  'opening_includes_subledgers',
  /** Customer balances and layaway plans against the balance: one card per account (§18.6.1). */
  'opening_includes_advances',
  /** Expenses dated up to the cut-off of the opening balances: one card for the whole import (§5.3.3, u5-41). */
  'opening_includes_expenses',
  'opening_double_count',
  'opening_exists',
  'opening_overlap',
  'auto_entries_overlap',
  /** Historical entries another import already loaded (§6.5, u5-33). */
  'journal_repeated',
  /** The entries of an import do not bring the initial stock it took out whole (§6.5.1, u5-33). */
  'stock_difference',
  /** Opening portfolio and historical entries that move the same account (§6.4, u5-33). */
  'portfolio_overlap',
  /** Historical entries without a voucher number: how their rows are grouped (§6.5, u3-11). */
  'journal_grouping',
  /** Current layaway plans without enough stock to set aside what they have (§18.3, u6-10). */
  'layaway_stock',
  'puc_seed',
  'puc_intermediate',
  'puc_existing_conflict',
  'puc_nature_conflict',
  'puc_leaf_with_entries',
  'puc_leaf_mapped',
  'reactivate_inactive',
  'fiscal_not_ready',
  /** The printed total of a document is not the sum of its lines (§7.5, u4-03). */
  'document_total',
] as const;

export type ImportDecisionKind = (typeof IMPORT_DECISION_KINDS)[number];

/** Cards that block `ready` until resolved (besides every open high-impact one). */
export const IMPORT_BLOCKING_DECISION_KINDS: readonly ImportDecisionKind[] = [
  'row_limit',
  'staging_capacity',
  'fiscal_not_ready',
  'approval',
  'segment',
];

export type ImportDecisionImpact = 'low' | 'high';
export type ImportDecisionStatus = 'open' | 'resolved' | 'obsolete';
/** Whether the person chose, or the suggestion stayed. */
export type ImportDecisionChosenBy = 'user' | 'suggested';
/** Who suggested. */
export type ImportDecisionSuggestedBy = 'rule' | 'cache' | 'classifier';

export interface ImportDecisionOption {
  value: string;
  label: string;
  description?: string;
}

/** A decision card as the UI receives it (§14.12). */
export interface ImportDecisionView {
  id: string;
  kind: ImportDecisionKind;
  table_id?: string | null;
  column?: string | null;
  impact: ImportDecisionImpact;
  status: ImportDecisionStatus;
  chosen?: string | null;
  chosen_by?: ImportDecisionChosenBy | null;
  suggested?: string | null;
  suggested_by?: ImportDecisionSuggestedBy | null;
  options: ImportDecisionOption[];
  requires_typed_confirmation: boolean;
  /**
   * Kind-specific data without values: e.g. `fiscal_not_ready.missing`,
   * `opening_double_count.subtree`, `row_limit.reason`.
   */
  details?: Record<string, unknown>;
}

/** `details` of the blocking `fiscal_not_ready` card. */
export interface ImportFiscalNotReadyDetails {
  missing: string[];
}

/** `details` of `opening_double_count` (subtree selector). */
export interface ImportOpeningDoubleCountDetails {
  subtree_options: { key: string; label: string }[];
}

/**
 * Answers of `opening_includes_advances` (§18.6.1): what the balance of that
 * account already includes. What is included loads without entry; the rest,
 * with its own. One answer for both is not enough: the balance may bring one.
 */
export const IMPORT_OPENING_ADVANCES_ANSWERS = ['both', 'wallets', 'layaway', 'none'] as const;

export type ImportOpeningAdvancesAnswer = (typeof IMPORT_OPENING_ADVANCES_ANSWERS)[number];

/**
 * `details` of `opening_includes_advances`. One card per account the mapping
 * keys resolve to: two cards on the same account would each match alone.
 */
export interface ImportOpeningAdvancesDetails {
  account_code: string;
  account_name: string;
  /** What the balance brings in the account. */
  balance: number;
  wallets: number;
  layaway: number;
  /** `wallets + layaway`. */
  total: number;
  /** `balance - total`. */
  difference: number;
  /**
   * How much the balance is short of, only for the answers that declare more
   * than it brings: choosing one of them asks for the typed confirmation.
   */
  missing: Partial<Record<ImportOpeningAdvancesAnswer, number>>;
}

/**
 * Answers of `opening_includes_expenses` (§5.3.3, u5-41). The value carries the
 * cut-off it was given for: `included:2026-12-31`.
 */
export const IMPORT_OPENING_EXPENSES_ANSWERS = ['included', 'not_included'] as const;

export type ImportOpeningExpensesAnswer = (typeof IMPORT_OPENING_EXPENSES_ANSWERS)[number];

/** `details` of `opening_includes_expenses`. */
export interface ImportOpeningExpensesDetails {
  /** The whole question, with its figures. */
  message: string;
  /** Expenses of the import dated up to the cut-off, and what they add up to. */
  count: number;
  amount: number;
  /** AAAA-MM-DD. */
  cutoff_date: string;
}

/** `GET store/imports/:public_id/decisions` */
export interface ImportDecisionsResponse {
  revision: number;
  decisions: ImportDecisionView[];
}

/** `PATCH store/imports/:public_id/decisions/:id` and batch answers. */
export interface ImportResolveDecisionsRequest {
  /** Must equal the current revision; every accepted change bumps it. */
  revision: number;
  answers: { decision_id: string; value: string; typed_confirmation?: string }[];
}

// ─── AI: consent, usage, batches, actions (§7.2, §8.2–§8.5) ─────────────────

export const IMPORT_AI_READ_MODES = ['all', 'range', 'skip'] as const;
export type AiReadMode = (typeof IMPORT_AI_READ_MODES)[number];

export interface ImportAiRange {
  source_id: number;
  from: number;
  to: number;
}

export interface ImportAiEstimatePage {
  n: number;
  mode: string;
  tokens: number;
  /**
   * Photos only (`mode: 'strip'`): strips measured when estimating (§8.3).
   * The store's calibration divides a photo's real tokens by it.
   */
  strips?: number;
}

/** Stable estimate, computed ONCE when entering `needs_input/ai_consent`. */
export interface ImportAiEstimate {
  tokens: number;
  /** `⌈tokens × 1,2⌉`: what is shown and, over what was accepted, the spend cap. */
  tokens_with_margin: number;
  /** Over the monthly plan cap; `null` when that cap is 0 or unreadable. */
  plan_month_percent: number | null;
  /** Mandatory L work only (§3.3). */
  by_source: { source_id: number; pages: ImportAiEstimatePage[] }[];
}

/**
 * `import_runs.ai_consent`: stable values only. No `pages` field: rereads are
 * `mode: 'reread'` batches of `import_sources.ai_batches` (§7.6). The pause
 * number is `import_runs.ai_pause_seq`.
 */
export interface ImportAiConsent {
  mode: AiReadMode;
  ranges?: ImportAiRange[];
  accepted_by: number;
  accepted_at: string;
  estimate: ImportAiEstimate;
  /** Base of the spend cap (§8.4); rewritten on resume with the pending pages. */
  accepted_estimate: { tokens_with_margin: number };
  /** Fixed server text (§3.4 rule 10) the UI paints literally; `null` without images. */
  provider_note: string | null;
  /** Code of a resume job that could not read (§8.5). */
  resume_error?: string;
}

export type ImportAiAvailableState = 'ok' | 'exhausted' | 'unknown';

/** `ai_consent` as the run view serves it (computed on read, §8.3). */
export type ImportAiConsentView = ImportAiConsent & {
  available_state: ImportAiAvailableState;
  /**
   * Live balance (§8.3): a number with `ok` (and `0` with `exhausted`);
   * `null` only with `unknown` (pool unreadable).
   */
  available?: number | null;
  percent_of_available: number | null;
  resets_at?: string;
  /** Deferred-kinds note of the card (§7.2); `null` without deferred kinds. */
  deferred_note?: string | null;
  /** N of `read_range` (§8.4); `null` when everything fits within the limits. */
  read_range_pages?: number | null;
};

/** One AI attempt that got a response (the engine only charges successes). */
export interface ImportAiUsageEntry {
  /** `import:<public_id>:s<source_id>:<batch>:<attempt>` for L; K uses its pool key. */
  dedup_id: string;
  call_id: string;
  lane: 'classifier' | 'llm';
  tokens_in: number;
  tokens_out: number;
  total_tokens: number;
  /** Charged by estimation (no `usage` in the response). */
  estimated?: boolean;
}

/** `import_runs.ai_usage`: one entry per attempt with a response (§8.2, §13.4). */
export interface ImportAiUsage {
  total: number;
  /** L batches only, since the last acceptance (spend cap, §7.2 E3). */
  since_consent: number;
  entries: ImportAiUsageEntry[];
  classifier_batches?: { tables: number; tokens: number }[];
}

export const IMPORT_AI_BATCH_MODES = ['image', 'strip', 'free_text', 'reread'] as const;
export type ImportAiBatchMode = (typeof IMPORT_AI_BATCH_MODES)[number];

export const IMPORT_AI_BATCH_STATUSES = ['in_flight', 'saved', 'failed', 'excluded'] as const;
export type ImportAiBatchStatus = (typeof IMPORT_AI_BATCH_STATUSES)[number];

/** Codes of a failed / excluded batch and of its `failed_ai` pages (§7.2). */
export const IMPORT_AI_BATCH_REASONS = [
  'provider_error',
  'invalid_output',
  /** The page did not fit in one answer: it was cut and charged, and nothing of it could be kept. */
  'truncated',
  'rate_limited',
  'deferred',
  'skipped',
] as const;
export type ImportAiBatchReason = (typeof IMPORT_AI_BATCH_REASONS)[number];

/** One entry of `import_sources.ai_batches` (no page values). */
export interface ImportAiBatch {
  pages: number[];
  mode: ImportAiBatchMode;
  estimate: number;
  tokens_in: number;
  tokens_out: number;
  calls: number;
  dedup_id: string;
  status: ImportAiBatchStatus;
  reason?: ImportAiBatchReason;
  accepted_by?: number;
  accepted_at?: string;
  /**
   * u4-02: a batch cut by `truncated` and replaced by its halves (2 pages →
   * 1 + 1, strips 10 → 5 + 5). Kept as `excluded`/`skipped` only to record
   * its charge and so a resume does not ask it again; its pages were NOT
   * excluded (the halves read them). Whoever counts excluded pages from
   * `ai_batches` skips entries with `split: true` ({@link isSplitAiBatch}).
   */
  split?: true;
  /** u4-02: saved batch whose single page was still cut (rows in doubt). */
  truncated?: true;
  /**
   * u4-02: while `in_flight`, where each staged table of the batch was before
   * writing it, so an orphan's half-written rows are dropped on resume.
   * Removed once the batch is `saved`. `opened`: the table did not exist
   * before it (u6-23), so without the batch it goes whole.
   *
   * A reread batch (`mode: 'reread'`) also carries `asked` next to it while it
   * is read, internal of the reader and its rescue (`ImportRereadBatch`,
   * `analysis/import-reread-rescue.service.ts`): the call in the air, to count
   * its estimate if its answer is lost, or `null` when the last one failed
   * without charge. Never in a closed batch, never in a view.
   */
  staged_from?: { table_key: string; after: number; opened?: boolean }[];
}

/** A batch replaced by its halves (see {@link ImportAiBatch.split}): not an exclusion. */
export const isSplitAiBatch = (batch: Pick<ImportAiBatch, 'split'> | null | undefined): boolean =>
  batch?.split === true;

/** Ids of `ImportRunView.available_actions` (labels in copy/common.ts, §14.9). */
export const IMPORT_RUN_ACTION_IDS = [
  'read_all',
  'read_range',
  'skip_ai',
  'read_at_reset',
  'resume_now',
  'resume_at_reset',
  'buy_topup',
  'continue_partial',
  'manual_entry',
  'go_to_subscription',
  'retry_pages',
  'exclude_pages',
  'improve_pages',
] as const;

export type ImportRunActionId = (typeof IMPORT_RUN_ACTION_IDS)[number];

/** Error codes of a source (`ImportSourceView.error.code`). */
export const IMPORT_SOURCE_ERROR_CODES = [
  /** HEIC without decoder: source `failed`, offers `manual_entry`, no charge. */
  'heic_unsupported',
  'file_unreadable',
  'format_unsupported',
  /** Platform-side AI configuration error (`import_ai_config_error`). */
  'ai_config_error',
] as const;

export type ImportSourceErrorCode = (typeof IMPORT_SOURCE_ERROR_CODES)[number];

// ─── Run view (GET store/imports/:public_id; §3.5 and §14.12) ───────────────

/** Who started the run (same values as the «Vía» of the history, §2.6). */
export type ImportRunOrigin = 'importer' | 'vex';

/** Origin of a repeated file (C4, §2.6); `legacy` is not a value. */
export type ImportDuplicateVia = 'importer' | 'template' | 'vex';

export type ImportExtractedBy = 'sheet' | 'pdf_text' | 'ai' | 'manual';

/** `import_runs.counters`; travels in the SSE. */
export interface ImportRunCounters {
  created: number;
  updated: number;
  skipped: number;
  errors: number;
  reverted: number;
  blocked: number;
  ai_tokens: number;
}

export interface ImportTableCounts {
  total: number;
  create: number;
  update: number;
  skip: number;
  error: number;
  warning: number;
  excluded: number;
}

export interface ImportDocumentHeaderField {
  key: string;
  label: string;
  value: string;
  extracted_by: ImportExtractedBy;
  required: boolean;
}

/**
 * What happened (or will happen) to one received row. Every row of the file
 * ends in exactly one of them (§18.1).
 */
export const IMPORT_ROW_OUTCOMES = [
  'created',
  'updated',
  'unchanged',
  /** Already in the store, or a possible duplicate: not loaded (§18.4.1). */
  'existing',
  'excluded',
  'error',
  'pending',
  /** Its table does not load in this delivery (deferred or unsupported). */
  'out_of_scope',
  /** Totals, blank or repeated header rows the reader dropped. */
  'discarded',
] as const;

export type ImportRowOutcome = (typeof IMPORT_ROW_OUTCOMES)[number];

/** Data of a row that matched a record of the store (§18.4.1). */
export type ImportExistingMatchBy =
  | 'sku'
  | 'barcode'
  | 'document'
  | 'email'
  | 'code'
  | 'nit'
  | 'name';

export interface ImportExistingMatch {
  by: ImportExistingMatchBy;
  value?: string;
  existing_id?: number;
  label?: string;
  /** Customer of another store of the organization: no name, id nor link. */
  other_store?: true;
  /** The row repeats another row of the same file. */
  same_file_row?: ImportRowRef;
  /** What the file would change in the existing record. */
  changes?: ImportExistingFieldChange[];
}

/** One field of an existing record, before and after the load (§18.4.3). */
export interface ImportExistingFieldChange {
  field: string;
  before: string | null;
  after: string | null;
  /** The quantity of a product that is already in the store: a count, with its entry. */
  high_impact?: true;
  /** Warehouse of the count. */
  location?: string;
}

/** `PATCH …/rows/:row_ref/existing-choice`: one repeated row (and its product). */
export interface ImportSetExistingChoiceRequest {
  revision: number;
  choice: ImportRowChoice;
}

/** `PATCH …/rows/existing-choice`: every repeated row of the table, or the ones of `match`. */
export interface ImportSetExistingChoicesRequest extends ImportSetExistingChoiceRequest {
  match?: 'existing' | 'possible' | 'other_store';
}

export interface ImportSetExistingChoiceResult {
  revision: number;
  /** Rows that now have the choice. */
  updated: number;
  /** Repeated rows it does not apply to: they stay as they were. */
  left: number;
}

/** Count of one table: `received` = sum of `outcomes` (§18.1). */
export interface ImportTableTally {
  table_id: string;
  source_id: number;
  /** `null`: analysed before its rows were counted; it has to be analysed again. */
  received: number | null;
  outcomes: Record<ImportRowOutcome, number> | null;
  /** Created without the stock the file brought; outside the sum. */
  created_without_stock: number;
  /** The same for the rows that changed or brought back a product the store had; missing = 0. */
  updated_without_stock?: number;
  /** The same for the rows that only brought a count: their product stayed as it was. */
  unchanged_without_stock?: number;
  /** Loaded, or left as it was, and with something left to check (a tax not approved, a NIT of another supplier); missing = 0. */
  loaded_with_notice?: number;
  /** Only the rows a retry took from its parent. */
  retry?: true;
}

/** One table of the count, as the screen shows it. */
export interface ImportTableTallyView extends ImportTableTally {
  file_name: string;
  /** Name of the sheet (or place) in the file. */
  locator: string;
  /** Module it loads into, or why it does not load («Hoja oculta»). */
  label: string;
  /** Why some products were created without their stock. */
  stock_reasons: { code: string; count: number; text: string }[];
  /** The same for the ones that were already in the store; missing = none. */
  updated_stock_reasons?: { code: string; count: number; text: string }[];
  /** The same of `unchanged_without_stock`; missing = none. */
  unchanged_stock_reasons?: { code: string; count: number; text: string }[];
  /** Present when the table has no count. */
  notice?: string;
}

/** Count of a run (§18.1), the same a month later. */
export interface ImportRunTallyView {
  tables: ImportTableTallyView[];
  /** Sum of the tables that were counted. */
  total: { received: number; outcomes: Record<ImportRowOutcome, number>; created_without_stock: number; updated_without_stock?: number; unchanged_without_stock?: number; loaded_with_notice?: number };
  /** Tables that say nothing until they are analysed again. */
  uncounted_tables: number;
}

/** «3 reintentadas en la importación #N»: the other run of a retry. Their counts are never added. */
export interface ImportRetryLink {
  public_id: string;
  number: number;
  rows: number;
  text: string;
}

/** «Saldos iniciales reemplazados por la importación #N». */
export interface ImportReplacedBy {
  public_id: string;
  number: number;
}

export interface ImportRunCountView {
  /** `null` until the load ends. */
  tally: ImportRunTallyView | null;
  /** Run whose rows this one retries. */
  retry_of: ImportRetryLink | null;
  /** Runs that retried rows of this one. */
  retries: ImportRetryLink[];
  /** Import whose «Reemplazar» undid this one; absent when the person undid it. */
  replaced_by?: ImportReplacedBy;
}

export interface ImportStockEntryAccount {
  code: string;
  name: string;
}

/** A product or variant whose stock was loaded and has no entry. */
export interface ImportStockEntryProduct {
  product_id: number;
  variant_id: number | null;
  sku: string | null;
  name: string;
  /** Value of the entry, in the currency of the store. */
  amount: string;
}

/** Entries of the counts that add units, or of the ones that take them. */
export interface ImportStockCountEntries {
  entries_count: number;
  /** Decimal string, two decimals. */
  total: string;
  debit_account: ImportStockEntryAccount | null;
  credit_account: ImportStockEntryAccount | null;
  created?: number;
  in_process?: number;
  missing?: number;
}

/**
 * Entries of the initial stock of a run (§18.4.2): the inventory account
 * against the opening balance, one per product or variant with a cost and per
 * warehouse. Before loading, the ones it will make; from «Cargar» on, also
 * `created`, `in_process` and `missing`, read from the ledger.
 */
export interface ImportStockEntryView {
  /** The store posts its inventory by itself; `false` = no entry and no block. */
  applies: boolean;
  entries_count: number;
  /** Decimal string, two decimals. */
  total: string;
  debit_account: ImportStockEntryAccount | null;
  credit_account: ImportStockEntryAccount | null;
  /** Stock without a cost: it is loaded and makes no entry. */
  without_cost: number;
  /**
   * Rows with stock that nobody said to which warehouse it goes (card
   * `location`): it is not loaded nor counted above. Always 0 once loaded.
   */
  without_location: number;
  /**
   * The tables with stock cannot be loaded: an account does not work (`path`
   * says where to fix it), they could not be checked now, or the store has no
   * active warehouse (`path` null and no keys: `message` says what to do).
   */
  block: { message: string; mapping_keys: string[]; path: string | null } | null;
  /**
   * Before loading: products or variants whose initial stock is written, by
   * `table_id`, whatever their entries. A table that is not here writes none.
   */
  initial_lines?: Record<string, number>;
  /** Before loading: name of the warehouse, when all the initial stock goes to one. */
  location?: string;
  created?: number;
  /** Still to be answered by the accounting engine. */
  in_process?: number;
  /** The engine could not make them; `missing_products` says of what (the first 200). */
  missing?: number;
  missing_products?: ImportStockEntryProduct[];
  /**
   * Of `created`, the ones the engine posted to «Partidas por clasificar»: an
   * account stopped working after «Cargar». Absent when it could not be read.
   */
  unclassified?: number;
  /**
   * Counts of the products the store already had (`existing_choice` update or
   * replace, §18.4.3): the difference with their stock, apart from the
   * initial stock above. Absent when the import counts nothing.
   */
  counts?: { surplus: ImportStockCountEntries; shrinkage: ImportStockCountEntries; without_cost: number };
  /**
   * Stock of an organization (u5-25): the same figures of each store, in its
   * own accounts; the ones above are their sum, with an account only when all
   * use the same. Absent when the stock is of one store, the one of the run.
   */
  by_store?: ImportStockEntryStoreView[];
}

/** Entries of the stock one store holds; `store_id: null` = the central warehouse. */
export interface ImportStockEntryStoreView
  extends Pick<
    ImportStockEntryView,
    | 'applies'
    | 'entries_count'
    | 'total'
    | 'debit_account'
    | 'credit_account'
    | 'without_cost'
    | 'counts'
    | 'created'
    | 'in_process'
    | 'missing'
    | 'unclassified'
  > {
  store_id: number | null;
  store_name: string;
  /** Before loading: rows of initial stock without an entry, because the balance of the store already includes them (D17). */
  in_balance?: number;
}

/**
 * Inventory against its account once the opening balances are loaded (§6.4):
 * what the stock is worth and what accounting says. Decimal strings.
 */
export interface ImportInventoryReconciliationView {
  inventory: string;
  /** Group of the inventory account of the store, as «1435». */
  account_code: string;
  balance: string;
  matches: boolean;
  /** They differ because the opening balances of this import did not load: its stock came in without an entry, counting on them (D17 = «Sí»). */
  opening_missing?: true;
}

/** A non-blocking notice of a table: copy key and its parameters (§14.9). */
export interface ImportTableNotice {
  key: string;
  params?: Record<string, string>;
}

/** Charge a document prints apart from its lines. */
export type ImportDocumentAdjustmentKind = 'tax' | 'discount' | 'freight' | 'charge' | 'withholding';

/** Printed total of a document against the sum of its lines (§7.2 E4, §7.5). */
export interface ImportDocumentTotalCheck {
  /** `subtotal` when the document prints no total. */
  against: 'total' | 'subtotal';
  balanced: boolean;
  printed: number;
  /** Sum of the lines that stay in the load, and how many they are. */
  lines: number;
  line_count: number;
  /** Charges counted to compare; discounts and withholdings are negative. */
  adjustments: { kind: ImportDocumentAdjustmentKind; amount: number }[];
  /** `lines` plus `adjustments`. */
  expected: number;
  /** `printed - expected`; 0 when it is balanced. */
  difference: number;
  /** «El total impreso (…) no coincide con la suma de las líneas (…)…»; `null` when balanced. */
  message: string | null;
}

/** What the check of a table read from a document found (u4-03). */
export interface ImportDocumentCheckView {
  /** Rows of «Solo filas con dudas» (`GET …/rows?doubtful=true`). */
  doubtful_rows: number;
  /** Refs of the columns without a value in any row. */
  empty_columns: string[];
  /** Data of the document that could not be read, by its `document_header` key. */
  header_doubts: { key: string; code: string; message: string }[];
  /** The same in every table of the document. Absent without a total or lines to compare. */
  total?: ImportDocumentTotalCheck;
  /** Journals only: debits against credits. */
  debit_credit?: { balanced: boolean; debit: number; credit: number; difference: number; message: string | null };
}

export interface ImportTableView {
  table_id: string;
  source_id: number;
  locator: string;
  target: ImportTargetKey | null;
  movement: MovementKind | null;
  source_system: string | null;
  decided_by: string;
  extracted_by: ImportExtractedBy;
  layout: 'grid' | 'raw' | null;
  document_header?: {
    fields: ImportDocumentHeaderField[];
    match?: { id: number; label: string };
  };
  /** Only a table read from a document (PDF, photo, pasted text). */
  document_check?: ImportDocumentCheckView;
  /** text+image pages (§3.3). */
  can_improve_with_ai?: boolean;
  ignored_reason?: 'totals' | 'empty' | 'duplicate';
  deferred_kind?: ImportDeferredKind;
  unsupported_kind?: ImportUnsupportedKind;
  /** document_lines (u3-16): handed to POP or dispatch notes. */
  delivery?: 'assistant';
  /** Built by the server. */
  handoff_url?: string;
  counts: ImportTableCounts;
  /** What the analysis wants to say about the table without asking (`imports.notice.*`). */
  notices?: ImportTableNotice[];
}

export interface ImportRelationView {
  decision_id?: string;
  from_table_id: string;
  to_target: ImportTargetKey;
  from_column?: string;
  to_field?: string;
  new_count: number;
  matched_count: number;
  /** ≤ 3 masked example keys. */
  derived_preview: string[];
}

/**
 * What the person does with a file over the reading cap (§18.2, u6-12):
 * - `archive`: «Guardar todo para consulta», nothing is loaded;
 * - `periods`: the entries of several years, shared out by year and month in
 *   imports that load one after the other.
 */
export const IMPORT_LARGE_MODES = ['archive', 'periods'] as const;
export type ImportLargeMode = (typeof IMPORT_LARGE_MODES)[number];

/** Lines and sums of a file of entries, as the file brings them (amounts as text, two decimals). */
export interface ImportPeriodTotals {
  rows: number;
  debit: string;
  credit: string;
}

/** What one part of a file shared out by periods has. Months: `YYYY-MM`. */
export interface ImportPeriodPart extends ImportPeriodTotals {
  part: number;
  /** `null`: lines without a date. */
  from: string | null;
  to: string | null;
  /** Of a part that loaded: lines that did not load and are not a total nor a line in zero. Missing: none. */
  left_out_rows?: number;
}

/** A file of entries shared out by year and month: one confirmation and one progress for all of it. */
export interface ImportPeriodsView {
  parts: ImportPeriodPart[];
  years: (ImportPeriodTotals & { year: string | null })[];
  total: ImportPeriodTotals;
  /** The person confirmed the first part: the others go on by themselves. */
  started: boolean;
  /** The part that waits for the person; the ones after it wait too. */
  stopped_at?: number;
  /** Only while it waits: until when the files of the parts left are kept (ISO). */
  files_until?: string;
}

/** The parts of a divided import: 2 of «Dividir», N of a file shared out by periods (u6-12). */
export interface ImportSplitView {
  group_id: string;
  /** From 1 to `total`. */
  part: number;
  total: number;
  requested: boolean;
  /** Empty until stage 5 closes. */
  siblings: {
    public_id: string;
    number: number;
    part: number;
    status: ImportRunStatus;
    /** It is being loaded and waits for approvals: it is not a part left to start. */
    waits_approval?: true;
    /** The person went on without it: nobody waits for it any more (u6-12). */
    left_out?: true;
  }[];
  /** The same, of this part. */
  left_out?: true;
  /** «Carga primero la parte 1»: the earlier part that has to end first. */
  blocked_by_part?: number;
  /** Only a file shared out by year and month. */
  periods?: ImportPeriodsView;
}

/** The count (`tally`, `retry_of`, `retries`) comes in `GET store/imports/:public_id`. */
export interface ImportRunView extends Partial<ImportRunCountView> {
  public_id: string;
  /** «Importación #123»: per-store sequence (`import_runs.number`). */
  number: number;
  origin: ImportRunOrigin;
  status: ImportRunStatus;
  needs_input_reason: NeedsInputReason | null;
  /** Only with status `failed`; text and action in §14.9. */
  failure_code: ImportRunFailureCode | null;
  /** Already filtered by author and permissions. */
  available_actions: ImportRunActionId[];
  revision: number;
  can_confirm: boolean;
  /**
   * `load`: at least one row to load. `save_only`: none (all out of scope,
   * repeated, excluded or with errors) and no decision blocks; confirming
   * only saves the file («Guardar archivo», §18.2) and needs no permission of
   * the target modules.
   */
  confirm_mode: 'load' | 'save_only';
  close_reason: ImportRunCloseReason | null;
  expires_at: string;
  can_extend: boolean;
  completed_at: string | null;
  undo_until: string | null;
  /** `undo_until − 1 h` to «Continuar» a partial (§13.2). */
  can_continue_until: string | null;
  /** `summary` past the 7-day window (D15). */
  detail_level: 'full' | 'summary';
  /** Module hint the run was opened from. */
  context_hint?: ImportTargetKey | null;
  actor?: { name: string; is_me: boolean };
  /** «Dividir en 2» (§12.1, u2-10), at run level. */
  split?: ImportSplitView;
  /** `false` when the monthly AI cap of the plan is 0 (§8.3). */
  ai_plan_enabled: boolean;
  ai_consent: ImportAiConsentView | null;
  /** Classifier only (§3.3); outside `ai_consent`. */
  classifier_estimate: { tokens: number; percent_of_available: number | null } | null;
  counters: ImportRunCounters;
  eta_range: [number, number] | null;
  message_key: string;
  /** Only `status = 'open'` (§3.3). */
  decisions_open: number;
  sources: ImportSourceView[];
  tables: ImportTableView[];
  relations: ImportRelationView[];
  /** `null` when the run loads no initial stock. */
  stock_entry?: ImportStockEntryView | null;
  /** Only for its author, in the result of a run with opening balances, also when they failed. */
  inventory_reconciliation?: ImportInventoryReconciliationView | null;
  /** Only in `needs_input(approval)`: adjustments that need an approval, and the ones that have it. */
  approval?: {
    required: number;
    approved: number;
    /** Some page was already applied (the server's own rule): from then on it is stopped, never discarded. */
    applied?: true;
    /** Adjustments still to load, approved or not: what «Excluir ajustes y seguir» leaves out. Absent when there are none. */
    adjustments?: number;
  };
  /** Modules it loads, in load order, until the load ends; while loading, how far each one is. */
  load_modules?: ImportLoadModule[];
  /** The last load stopped before writing anything and the import is `ready` again, with nothing changed since (§13.4). */
  load_interrupted?: true;
  /**
   * Categories and brands that come out of the columns of Productos: before
   * loading, the ones it will create; from «Cargar» on, the ones it created.
   * They are not rows of the file. Absent when there are none.
   */
  new_references?: { categories: number; brands: number };
  /** Undone, but an entry of it counts again (its reversal was voided in Contabilidad): it can be undone once more. */
  counts_again?: true;
}

export interface ImportSourceView {
  source_id: number;
  file_name: string;
  format: ImportFormatClass;
  size: number;
  pages_total: number | null;
  pages_done: number | null;
  pages_unread: number[];
  /** §13.4; with any, the tables of the source cannot confirm. */
  pages_failed_ai: { page: number; code: ImportAiBatchReason }[];
  /** u4-06 (§7.6): pages whose last reread did not work; they keep the rows they had and do not block. */
  pages_reread_failed?: { page: number; code: ImportAiBatchReason }[];
  /** Pages left out or written by hand: `POST …/pages/reread` refuses them (§7.6). */
  pages_not_rereadable?: number[];
  status: string;
  /** The kept original (§18.2). `none`: there is no copy; a file only gets one when the load is confirmed. */
  original?: 'kept' | 'deleted' | 'none';
  source_system?: string;
  error?: { code: ImportSourceErrorCode };
  duplicate_of?: {
    via: ImportDuplicateVia;
    loaded_at: string;
    run_public_id?: string;
  };
  row_limit?: {
    rows: number;
    /** 50.000 rows read, or the rows to load of the delivery (`max_rows`). */
    max: number;
    /** 100.000 */
    split_max: number;
    /** `null` = decided when stage 5 closes; `false` = cannot be split. */
    can_split: boolean | null;
    /** Only with `false`: the text to show (§14.9). */
    reason?: string;
    /** What can still be done with a file over the cap, besides taking it out (§18.2, u6-12). */
    large_options?: ImportLargeMode[];
  };
}

// ─── Progress (SSE, §13.1) ──────────────────────────────────────────────────

export const IMPORT_STAGE_KEYS = [
  'reading',
  'detecting',
  'classifying',
  'relating',
  'validating',
  'preview',
  'apply',
  'revert',
] as const;

export type ImportStageKey = (typeof IMPORT_STAGE_KEYS)[number];

export type ImportProgressPhase = 'analysis' | 'preload' | 'apply' | 'revert';

export type ImportStageUnit = 'bytes' | 'pages' | 'tables' | 'rows';

export interface ImportRowCounts {
  total: number;
  processed: number;
  created: number;
  updated: number;
  failed: number;
  skipped: number;
}

/** How far the load of one module is, all its tables together (§14.4 «Cargando»). */
export interface ImportLoadModule {
  target: ImportTargetKey;
  /** `waiting`: not finished, and it is not the one being written. */
  state: 'waiting' | 'loading' | 'done';
  /** Records created or updated, and rows with an error. Absent when a table was started without counting them. */
  written?: number;
  errors?: number;
}

export interface StageProgress {
  stage: ImportStageKey;
  phase: ImportProgressPhase;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  unit: ImportStageUnit;
  done: number;
  /** `null` while the total is unknown. */
  total: number | null;
  /** Source in progress (AI lane page by page, u2-09); never its file name. */
  source_id?: number;
  /**
   * AI lane: pages of `source_id` read (`0..pages_total`) and to read in THIS
   * job («página N de M»). On a continuation (`retry_pages`), `pages_total` is
   * the remaining pages of that source; full source totals stay in
   * `ImportRunView.sources[].pages_done/pages_total`.
   */
  pages_done?: number;
  pages_total?: number;
  target?: ImportTargetKey;
  /** Load only: every module, in load order. */
  modules?: ImportLoadModule[];
  counts?: ImportRowCounts;
  eta_seconds?: number | null;
  slow?: boolean;
  message?: string;
  started_at?: string | null;
  finished_at?: string | null;
}

/** SSE event name published on the starting user's own subject only. */
export const IMPORT_PROGRESS_EVENT = 'import.progress';

/**
 * Payload of `import.progress` (§13.1): no file names, no row data.
 * `counters.ai_tokens` feeds the «IA usada» chip; `source_id` / `target` are
 * the source or table in progress (u2-09).
 */
export interface ImportProgressEvent {
  type: typeof IMPORT_PROGRESS_EVENT;
  public_id: string;
  status: ImportRunStatus;
  needs_input_reason: NeedsInputReason | null;
  stage: ImportStageKey;
  /** 0..100, integer. */
  percent: number;
  counters: ImportRunCounters;
  eta_range: [number, number] | null;
  message_key: string;
  source_id?: number;
  target?: ImportTargetKey;
  /**
   * AI lane (`imports.progress.reading_ai`): pages of `source_id` already read
   * (`0..pages_total`) and planned in THIS job («Leyendo la página N de M»).
   * On continuations (`retry_pages`) `pages_total` is the remaining batch of
   * that source; the UI decides whether to label `pages_done` or
   * `Math.min(pages_done + 1, pages_total)` as «página N».
   */
  pages_done?: number;
  pages_total?: number;
  /** Same as `ImportRunView.load_modules`, only while loading. */
  load_modules?: ImportLoadModule[];
}

/** New `notification_type_enum` values (u1-01), only to the run's author. */
export const IMPORT_NOTIFICATION_TYPES = [
  'import_needs_review',
  'import_completed',
  'import_undo_expiring',
] as const;

export type ImportNotificationType = (typeof IMPORT_NOTIFICATION_TYPES)[number];

// ─── Undo and audit (§9.2, §4.6) ────────────────────────────────────────────

export const IMPORT_RUN_ITEM_ACTIONS = [
  'created',
  'updated',
  'stock_set',
  'posted',
  'provisioned',
  'price_set',
  'linked',
] as const;

export type ImportRunItemAction = (typeof IMPORT_RUN_ITEM_ACTIONS)[number];

export type ImportUndoMode = 'exact' | 'best_effort';

export type ImportItemRevertStatus =
  | 'pending'
  | 'reverted'
  | 'blocked'
  | 'failed'
  | 'not_applicable';

/** Employees only: what the run created, so undo touches nothing else. */
export interface ImportProvisioningReceipt {
  employee_id: number;
  user_id: number | null;
  user_created: boolean;
  store_user_created: boolean;
  role_ids_added: number[];
}

/** Opening receivable / payable: the ids the undo needs. */
export interface ImportOpeningReceipt {
  ar_id?: number;
  ap_id?: number;
  opening_entry_id: number;
}

export const IMPORT_REVERT_BLOCK_REASONS = [
  'used_downstream',
  'changed_after_import',
  'window_expired',
  'period_closed',
  'payroll_settled',
  'user_logged_in_after_import',
  'not_found',
  'already_reverted',
  'stock_moved_after',
  'cost_layer_consumed',
  'entry_reconciled',
  'entry_pending',
  'declaration_presented',
  'payment_registered',
  'approval_required',
  /** The code, document or email it had before is of another record now. */
  'key_taken',
  /** It would give back a tax, and who undoes may not approve it (T37.5). */
  'tax_not_approved',
  /** Its warehouse is of a store this undo did not lock (organization stock). */
  'location_store_changed',
] as const;

/** Typed reason of a blocked (or already reverted) item (§9.3). */
export type RevertBlockReason = (typeof IMPORT_REVERT_BLOCK_REASONS)[number];

/** One affected record (table `import_run_items`). Dates are ISO strings. */
export interface ImportRunItem {
  id: number;
  run_id: number;
  store_id: number;
  table_id: string;
  row_ref: ImportRowRef;
  entity: ImportTargetKey | ImportLookupEntity;
  /** `null` only while a historical entry is written in the same transaction. */
  entity_id: number | null;
  action: ImportRunItemAction;
  movement: MovementKind;
  group_key: string | null;
  undo_mode: ImportUndoMode;
  /** Applied rows (`{row_ref, data}[]` after a merge); NULL past `undo_until`. */
  normalized_row: unknown;
  /** Only the changed fields; NULL past `undo_until`. */
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  after_hash: string | null;
  receipt: ImportProvisioningReceipt | ImportOpeningReceipt | null;
  applied_at: string;
  revert_status: ImportItemRevertStatus;
  revert_reason: RevertBlockReason | null;
  revert_message: string | null;
  revert_ref: { ref_table: string; ref_id: number } | null;
  revert_id: number | null;
  reverted_at: string | null;
}

/** Closed list, same as §9.2; the compensation goes in `compensated_by_ref_id`. */
export const IMPORT_EFFECT_KINDS = [
  'inventory_adjustment',
  'inventory_movement',
  'cost_layer',
  'cost_layer_consumed',
  'accounting_entry',
  'price_change',
  'relation_link',
  'user_provisioning',
  /** Cost that `calculateCostOnReceipt` rewrites (§4.2 rule 5, §9.4). */
  'cost_price_change',
] as const;

export type EffectKind = (typeof IMPORT_EFFECT_KINDS)[number];

/** Only for `accounting_entry`. */
export const IMPORT_EFFECT_REF_STATUSES = [
  'posted',
  'pending',
  'none',
  'skipped_by_decision',
  'emit_pending',
] as const;

export type EffectRefStatus = (typeof IMPORT_EFFECT_REF_STATUSES)[number];

/** One side effect of an item (table `import_run_effects`); ids and numbers only. */
export interface ImportRunEffect {
  id: number;
  run_id: number;
  item_id: number;
  kind: EffectKind;
  ref_table: string;
  ref_id: number | null;
  product_id: number | null;
  variant_id: number | null;
  location_id: number | null;
  qty: string | null;
  amount: string | null;
  /** Only `cost_price_change`. */
  value_before: string | null;
  value_after: string | null;
  ref_status: EffectRefStatus | null;
  compensated_by_ref_id: number | null;
}

/** Later activity found by the probe, without writing nor throwing (§9.3). */
export interface LaterActivity {
  item_id: number;
  reason: RevertBlockReason;
  /** e.g. `{ref_table: 'orders', ref_id: 123}` → «Vendido en la orden #123». */
  ref?: { ref_table: string; ref_id: number };
  effect_kind?: EffectKind;
  /** Copy key that says more than the reason: the way out of an entry of a closed month (PERLA-U311 Q5). */
  message_key?: string;
}

/** Outcome of reverting one item (there is no `skipped`). */
export interface RevertOutcome {
  item_id: number;
  status: Exclude<ImportItemRevertStatus, 'pending'>;
  /** `already_reverted` keeps status `reverted`. */
  reason?: RevertBlockReason;
  /** Copy key for the history screen. */
  message_key?: string;
  ref?: { ref_table: string; ref_id: number };
  /** Compensating record created instead of deleting (stock, accounting). */
  compensation?: { ref_table: string; ref_id: number; effect_id?: number };
}

/** Statuses an undo starts from (§13.2). */
export const IMPORT_UNDOABLE_STATUSES = ['completed', 'partial', 'partially_reverted'] as const satisfies readonly ImportRunStatus[];

/**
 * Whether a run offers «Deshacer importación» to who looks at it (§11.1,
 * §14.4): the ONE rule of the history and of «Listo». Each side adds whether
 * the delivery has the undo (`IMPORT_ENABLED_SCOPE.undo`); the server checks
 * everything again, and also the permission of each module.
 */
export function importRunOffersUndo(
  run: {
    status: string;
    undo_until: Date | string | null | undefined;
    created: number;
    updated: number;
    is_author: boolean;
    save_only?: boolean;
  },
  can: (permission: string) => boolean,
  now: Date,
): boolean {
  if (!(IMPORT_UNDOABLE_STATUSES as readonly string[]).includes(run.status) || run.save_only || !run.undo_until) return false;
  if (now.getTime() >= new Date(run.undo_until).getTime()) return false;
  if (!can(IMPORT_PERMISSIONS.revert) || (!run.is_author && !can(IMPORT_PERMISSIONS.read))) return false;
  // Only a finished load that wrote nothing is sure to have nothing to undo.
  return run.status !== 'completed' || run.created + run.updated > 0;
}

/**
 * How an undo leaves one module, counted as the person counts (u5-06a): a
 * product is ONE record with its sizes and the stock the import loaded on it.
 * That stock is only counted apart, in `inventory_adjustments`, when it does
 * not go the way of its product.
 */
export interface ImportRevertRecords {
  target: ImportRevertNode;
  /** Sizes added to a product that was already in the store: not one more product. */
  sizes?: true;
  /** Undone, or about to be. */
  reverted: number;
  blocked: number;
  /** They stay until somebody approves undoing their stock; a rejected one is `blocked`. */
  approval: number;
  failed: number;
  /** They no longer existed. */
  gone: number;
  /** Of `reverted`, the ones whose stock goes with them. */
  with_stock: number;
}

/** Approvals of an undo somebody rejected, the same person and reason together (u5-22). */
export interface ImportRevertRejection {
  /** `null` when the request does not say who. */
  by: string | null;
  reason: string | null;
  /** Adjustments that stay because of it. */
  count: number;
}

/**
 * What an undo wrote instead of deleting (u5-22): the compensating adjustments
 * or the reversal entries, only for who can open them. `first` = the newest ones.
 */
export interface ImportRevertDocuments {
  kind: 'adjustment' | 'entry';
  total: number;
  /** `number`: the one of the entry; an adjustment only has its id. */
  first: { id: number; number: string | null }[];
}

/**
 * Posted entries an undo would reverse (u5-06), the ones of the stock included,
 * only for who can open them. `first` = the oldest ones of this store.
 */
export interface ImportRevertEntries {
  total: number;
  first: { id: number; number: string }[];
  /** Every reversal keeps the date of its entry: all their periods are open. */
  same_date: boolean;
}

/** Undo preview (u3-13, §9.5). */
export interface ImportRevertPreview {
  to_revert: number;
  blocked: {
    file_name: string;
    locator: string;
    label: string;
    revert_reason: RevertBlockReason;
    effect_kind?: EffectKind;
    /** The reason in words, when it says more than `revert_reason` («XL quedó en 0…»). */
    message?: string;
  }[];
  blocked_total: number;
  already_reverted: number;
  dragged: { target: ImportRevertNode; count: number }[];
  soft_dependencies: {
    target: ImportRevertNode;
    count: number;
    direction: 'opening_only' | 'subledger_only';
    /** `subledger_only`: modules of this undo the balance already included (u5-06). */
    included?: ImportRevertNode[];
    /** Its warning, the same text as in `notices`: who paints it here does not repeat it there. */
    notice?: string;
  }[];
  missing_permissions: { target: ImportTargetKey }[];
  approval?: {
    required: number;
    requested: number;
    approved: number;
    rejected: number;
    pending: number;
    /** Adjustments nobody has asked for yet; absent when it cannot be told. */
    unrequested?: number;
    /** Who rejected the ones that no longer wait, and why; also the ones somebody else asked for, which `rejected` leaves out. */
    rejections?: ImportRevertRejection[];
  };
  /** Of `to_revert`, what the last undo left blocked or failed and can be tried again now. */
  retryable?: { blocked: number; failed: number };
  /** What this selection does, by module and in records (`to_revert` and `blocked_total` count items). */
  records?: ImportRevertRecords[];
  /** The records that stay (the first ones), one line each; without the ones that wait for an approval. */
  blocked_records?: ImportRevertPreview['blocked'];
  /** Modules with something of this selection still in the store. */
  nodes?: ImportRevertNode[];
  /** How the undos so far left the whole import, in the same records; only after one. */
  so_far?: ImportRevertRecords[];
  /** Entries this undo reverses; absent when there are none or this person cannot open them. */
  entries?: ImportRevertEntries;
  /** Records of the scope whose module has no undo: they stay in the store. */
  unavailable: number;
  /** The same ones by module, to name what stays. */
  unavailable_by_module: { target: ImportRevertNode; count: number }[];
  /** Rows of a cut load whose record we cannot recognise: they stay, to check by hand. */
  unrecognised: number;
  /** Texts to show as they come: soft dependencies (D17, §9.5) and who may use an approval. */
  notices: string[];
}

// ─── source_module marks and job ids (always public_id) ─────────────────────

/** `inventory_movements.source_module` of a load: `imports:<run_public_id>`. */
export const importSourceModule = (runPublicId: string): string =>
  `imports:${runPublicId}`;

/** Compensation of an undo: `import_revert:<revert_public_id>`. */
export const importRevertSourceModule = (revertPublicId: string): string =>
  `import_revert:${revertPublicId}`;

/**
 * Deferred resume job of the `ai_pause_seq` pause:
 * `import-ai-resume-<public_id>-p<n>` (≤ 64, no `:`, BullMQ rejects it).
 */
export const importAiResumeJobId = (runPublicId: string, pauseSeq: number): string =>
  `import-ai-resume-${runPublicId}-p${pauseSeq}`;

/** Immediate resume job (`resume_now`). */
export const importAiResumeNowJobId = (runPublicId: string, pauseSeq: number): string =>
  `${importAiResumeJobId(runPublicId, pauseSeq)}-now`;

/** `dedup_id` of one L attempt: `import:<public_id>:s<source_id>:<batch>:<attempt>`. */
export const importAiBatchDedupId = (
  runPublicId: string,
  sourceId: number,
  batch: number,
  attempt: number,
): string => `import:${runPublicId}:s${sourceId}:${batch}:${attempt}`;

// ─── Error catalogue (the IMPORT_* codes of error-codes.ts, §13.5) ──────────

/**
 * Closed list of `IMPORT_*` codes; `error-codes.ts` holds exactly these (the
 * contract spec checks both directions). Other units consume, never add.
 */
export const IMPORT_ERROR_CODES = [
  'IMPORT_RUN_NOT_FOUND',
  'IMPORT_RUN_NOT_CANCELLABLE',
  'IMPORT_RUN_RATE_LIMITED',
  'IMPORT_RUN_ENQUEUE_FAILED',
  'IMPORT_RUN_AUTHOR_ONLY',
  'IMPORT_RUN_STATE_CONFLICT',
  'IMPORT_RUN_REVISION_CONFLICT',
  'IMPORT_RUN_ROW_LIMIT',
  'IMPORT_RUN_AI_REVIEW_REQUIRED',
  'IMPORT_SPLIT_ORDER',
  'IMPORT_UNDO_WINDOW_CLOSED',
  'IMPORT_SOURCE_NOT_FOUND',
  'IMPORT_SOURCE_HASH_INVALID',
  'IMPORT_ATTACHMENT_NOT_FOUND',
  'IMPORT_AI_CONSENT_REQUIRED',
  'IMPORT_AI_RANGE_INVALID',
  'IMPORT_AI_QUOTA_STILL_PAUSED',
  'IMPORT_VEX_HANDOFF_REQUIRED',
  'IMPORT_TABLE_LAYOUT_INVALID',
  'IMPORT_TABLE_OPENING_EXISTS',
  'IMPORT_TABLE_SOURCE_ID_RANGE',
  'IMPORT_TABLE_CODE_CONFLICT',
  'IMPORT_ROW_RELATION_MISSING',
  'IMPORT_ROW_INVALID',
  'IMPORT_INFRA_UNAVAILABLE',
] as const;

export type ImportErrorCode = (typeof IMPORT_ERROR_CODES)[number];

/** `details.reason` of `IMPORT_AI_RANGE_INVALID` (422). */
export type ImportAiRangeInvalidReason =
  | 'unknown_source'
  | 'out_of_bounds'
  | 'over_limit'
  | 'not_ai_page';

// ─── Agent guard vocabulary (u5-12a / u5-12b) ───────────────────────────────

/**
 * Marks of `@AgentImportGuard(...)`, active only with `X-Vendix-Agent`:
 * legacy paths (`rows`, `stock`, `accounting`, `file`, `ai_rows`) answer 409
 * `IMPORT_VEX_HANDOFF_REQUIRED`; `chat` routes are allowed to the agent;
 * `importer_only` routes of store/imports are never callable by the agent.
 */
export const IMPORT_AGENT_GUARD_MARKS = [
  'rows',
  'stock',
  'accounting',
  'file',
  'ai_rows',
  'chat',
  'importer_only',
] as const;

export type ImportAgentGuardMark = (typeof IMPORT_AGENT_GUARD_MARKS)[number];

// ─── API DTOs (store/imports) ───────────────────────────────────────────────

export interface ImportRunContext {
  module: ImportTargetKey;
  movement?: MovementKind;
  /** `organization` for runs over several stores (u3-19). */
  scope?: 'store' | 'organization';
}

/** A file announced at creation; > presign threshold goes by presigned PUT. */
export interface ImportSourceDeclaration {
  file_name: string;
  size_bytes: number;
  mime: string;
}

/** `POST store/imports` (small files travel as multipart next to this body). */
export interface ImportCreateRunRequest {
  context?: ImportRunContext;
  files?: ImportSourceDeclaration[];
  /** Vex chat attachments, copied to `imports/`. */
  attachment_ids?: string[];
  pasted_text?: string;
}

/** `POST store/imports/:public_id/upload-url` */
export interface ImportUploadUrlRequest {
  file_name: string;
  size_bytes: number;
  mime: string;
  sha256: string;
}

export interface ImportUploadUrlResponse {
  source_id: number;
  upload_url: string;
  /** Headers the client must send with the PUT (encryption, length, type). */
  headers: Record<string, string>;
  expires_at: string;
}

/** `GET store/imports/:public_id/rows` */
export interface ImportStagingRowsQuery {
  table_id: string;
  page?: number;
  /** Capped at `IMPORT_LIMITS.stagingPageSize`. */
  page_size?: number;
  status?: ImportRowStatus;
  action?: ImportRowAction;
  search?: string;
}

export interface ImportStagingRowsPage {
  table_id: string;
  revision: number;
  page: number;
  page_size: number;
  total: number;
  rows: ImportStagingRow[];
}

/** `POST store/imports/:public_id/ai-read` */
export interface ImportAiReadRequest {
  mode: AiReadMode;
  ranges?: ImportAiRange[];
  /** `read_at_reset`: accept now, read when the quota comes back. */
  at_reset?: boolean;
  revision: number;
}

/** `POST store/imports/:public_id/confirm` — only the current revision loads. */
export interface ImportConfirmRequest {
  revision: number;
  /** Load the valid rows and leave the rows with errors out. */
  skip_invalid: boolean;
  /** Required when the run has rows read by AI (`IMPORT_RUN_AI_REVIEW_REQUIRED`). */
  ai_review_ack?: boolean;
}

export interface ImportConfirmResponse {
  public_id: string;
  status: ImportRunStatus;
  revision: number;
}

// ─── Unique names ───────────────────────────────────────────────────────────

/** BullMQ queue of the fast analysis lane (stages 1–6). */
export const IMPORT_ANALYZE_QUEUE = 'import-analyze';
/** BullMQ queue of the AI reading lane (§3.2). */
export const IMPORT_ANALYZE_AI_QUEUE = 'import-analyze-ai';
/** BullMQ queue of loads and undos (one per store, §3.2). */
export const IMPORT_APPLY_QUEUE = 'import-apply';

/** Legacy job type kept for the store lock key (`bulkJobLockKey(store, 'import')`). */
export const IMPORT_JOB_TYPE = 'import';

/** panel_ui visibility key (separate from permissions). */
export const IMPORTS_PANEL_UI_KEY = 'settings_imports';

/** Fallback chain for stores whose panel_ui predates the key. */
export const IMPORTS_PANEL_UI_FALLBACK: readonly string[] = [
  'settings_imports',
  'settings_general',
  'settings',
];

export const IMPORTS_S3_PREFIX = 'imports/';

/** `imports/<org>/<store>/<public_id>/<sha256>`. */
export const importSourceS3Key = (
  organizationId: number,
  storeId: number,
  publicId: string,
  sha256: string,
): string =>
  `${IMPORTS_S3_PREFIX}${organizationId}/${storeId}/${publicId}/${sha256}`;

/** Prefix of everything of a run in S3 (original and `pages/`), deleted as a whole (D5). */
export const importRunS3Prefix = (
  organizationId: number,
  storeId: number,
  publicId: string,
): string => `${IMPORTS_S3_PREFIX}${organizationId}/${storeId}/${publicId}/`;

/** Redis counter of running analyses of a store (TTL-bound). */
export const importAnalyzeActiveKey = (storeId: number): string =>
  `import:analyze:active:${storeId}`;

/** Redis semaphore of the AI readers of a store (§8.4). */
export const importAiReadersKey = (storeId: number): string =>
  `import:ai-readers:${storeId}`;

/** Cooperative cancellation key (TTL 24 h, §13.3). */
export const importCancelKey = (publicId: string): string =>
  `import:cancel:${publicId}`;

/** Store lock of a load; same shape as `bulkJobLockKey(store, 'import')`. */
export const importApplyLockKey = (storeId: number): string =>
  `bulk-upload:active:${storeId}:${IMPORT_JOB_TYPE}`;

/** Legacy type lock taken by a run (`bulkJobLockKey(store, type)`). */
export const importLegacyLockKey = (storeId: number, type: string): string =>
  `bulk-upload:active:${storeId}:${type}`;

/** Value the importer writes in every lock it holds (C5). */
export const importLockValue = (publicId: string): string => `import:${publicId}`;

/** Monthly platform-wide classifier calls (UTC month): a ceiling that alerts. */
export const importClassifierGlobalKey = (at: Date): string =>
  `import:classifier:global:${at.toISOString().slice(0, 7)}`;

/** New runs of a store in one UTC hour (abuse rate limit). */
export const importRunsHourlyKey = (storeId: number, at: Date): string =>
  `import:runs:hourly:${storeId}:${at.toISOString().slice(0, 13)}`;

/** `quotaKey` passed to the AI extraction of a run. */
export const importQuotaKey = (publicId: string): string =>
  `import:${publicId}`;

/** Fixed `request_id` of a run. */
export const importRunRequestId = (publicId: string): string =>
  `import-run-${publicId}`;
