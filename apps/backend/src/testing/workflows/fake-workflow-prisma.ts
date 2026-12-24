/**
 * In-memory stand-in for the Prisma calls the Flujos engine uses (no DB).
 *
 * Honours what the engine relies on: `updateMany` count semantics (CAS),
 * unique constraints (`P2002` with `meta.target`), the automatic store scope of
 * `StorePrismaService` (where + create), `{ increment }`, and a per-transaction
 * undo log so a thrown error rolls back that transaction's own writes.
 */
import { RequestContextService } from '@common/context/request-context.service';

type Row = Record<string, any>;

const SCOPED = new Set([
  'workflow_definitions',
  'workflow_versions',
  'work_groups',
  'work_group_members',
  'workflow_instances',
  'workflow_tasks',
  'workflow_task_votes',
  'workflow_instance_events',
  'workflow_outbox',
  'stored_files',
  'dossiers',
  'dossier_items',
  'workflow_instance_comments',
  'workflow_public_links',
  'workflow_webhook_endpoints',
  'workflow_webhook_deliveries',
  'workflow_approval_gates',
  'signature_requests',
  'signature_signers',
  'signature_evidence_events',
  'issued_documents',
  'store_users',
  'document_checks',
  'document_file_profiles',
  'document_retention_policies',
  'document_purge_runs',
  'document_purge_items',
  'workflow_audit_log',
  'workflow_usage_counters',
  'workflow_entry_claims',
  'workflow_exports',
]);

const UNIQUES: Record<string, string[][]> = {
  workflow_instance_events: [
    ['instance_id', 'seq'],
    ['store_id', 'idempotency_key'],
  ],
  workflow_task_votes: [['task_id', 'user_id']],
  workflow_webhook_deliveries: [['endpoint_id', 'event_id']],
  workflow_public_links: [['token_hash']],
  signature_signers: [['token_hash']],
  signature_evidence_events: [['request_id', 'seq']],
  workflow_audit_log: [['store_id', 'seq']],
  workflow_entry_claims: [['store_id', 'definition_id', 'entity', 'entity_key']],
  workflow_usage_counters: [['store_id', 'period', 'metric']],
  document_file_profiles: [['file_id']],
  document_retention_policies: [['store_id', 'key']],
  workflow_instances: [['store_id', 'reference']],
  workflow_definitions: [['store_id', 'key']],
  workflow_versions: [['definition_id', 'version']],
  work_groups: [['store_id', 'key']],
  work_group_members: [['work_group_id', 'user_id']],
  workflow_approval_gates: [['store_id', 'operation', 'entity_id', 'revision']],
  stored_files: [['s3_key']],
  dossiers: [
    ['store_id', 'reference'],
    ['workflow_instance_id'],
  ],
};

const DEFAULTS: Record<string, Row> = {
  workflow_definitions: {
    is_enabled: true,
  },
  workflow_approval_gates: {
    instance_id: null,
    revision: 1,
    status: 'pending',
    reason: null,
    context: {},
    request: null,
    requested_by_user_id: null,
    resolved_at: null,
    consumed_at: null,
  },
  workflow_tasks: {
    status: 'open',
    assignee_user_id: null,
    assignee_role_id: null,
    assignee_group_id: null,
    claimed_at: null,
    due_at: null,
    outcome: null,
    outcome_comment: null,
    completed_by_user_id: null,
    completed_at: null,
    branch_key: null,
  },
  workflow_instances: {
    status: 'active',
    stage_due_at: null,
    stage_entry_seq: 1,
    stage_last_reminded_at: null,
    stage_escalated_at: null,
    cancel_reason: null,
    subject_type: null,
    subject_id: null,
    completed_at: null,
    row_version: 0,
    data: {},
    runtime: {},
    parent_instance_id: null,
    parent_stage_key: null,
    parent_entry_seq: null,
  },
  workflow_outbox: {
    status: 'pending',
    attempts: 0,
    last_error: null,
    instance_id: null,
  },
  workflow_instance_events: {
    from_stage_key: null,
    to_stage_key: null,
    actor_id: null,
    idempotency_key: null,
    payload: {},
  },
  stored_files: {
    source: 'upload',
    uploaded_by_id: null,
    retention_until: null,
    legal_hold: false,
    deleted_at: null,
    purged_at: null,
  },
  dossiers: {
    subject_type: null,
    subject_id: null,
    workflow_instance_id: null,
    closed_at: null,
  },
  dossier_items: {
    requirement_key: null,
    stage_key: null,
    field_key: null,
    file_id: null,
    note: null,
    status: 'received',
    supersedes_id: null,
    added_by_id: null,
  },
  work_group_members: { is_lead: false, is_available: true },
  workflow_webhook_endpoints: { is_active: true, description: null, event_types: [] },
  workflow_webhook_deliveries: {
    status: 'pending',
    attempts: 0,
    status_code: null,
    last_error: null,
    next_retry_at: null,
    delivered_at: null,
  },
  workflow_public_links: { is_active: true, expires_at: null, last_used_at: null },
  work_groups: { is_active: true },
  document_file_profiles: {
    doc_type: null,
    tags: [],
    extracted_text: null,
    valid_until: null,
    expiry_alerted_for: null,
    expiry_alerted_at: null,
    updated_by_user_id: null,
  },
  document_retention_policies: { subject_type: null, doc_type: null, is_active: true },
  document_purge_runs: {
    status: 'running',
    files_purged: 0,
    bytes_purged: 0,
    skipped_legal_hold: 0,
    error: null,
    started_by_user_id: null,
    finished_at: null,
  },
  signature_requests: {
    status: 'pending',
    sealed_file_id: null,
    sealed_sha256: null,
    created_by_id: null,
    completed_at: null,
    cancelled_at: null,
  },
  signature_signers: {
    order: 1,
    status: 'pending',
    document_number: null,
    email: null,
    phone: null,
    role_label: null,
    slot_key: null,
    otp_hash: null,
    otp_attempts: 0,
    otp_sent_at: null,
    otp_expires_at: null,
    otp_verified_at: null,
    viewed_at: null,
    signed_at: null,
    signed_ip: null,
    signed_user_agent: null,
    signature_file_id: null,
    declined_reason: null,
  },
  signature_evidence_events: { signer_id: null, ip_address: null, user_agent: null, payload: {}, prev_hash: null },
  workflow_audit_log: {
    actor_id: null,
    actor_label: null,
    target_id: null,
    definition_id: null,
    instance_id: null,
    details: {},
    ip_address: null,
    user_agent: null,
    prev_hash: null,
  },
  workflow_usage_counters: { count: 0 },
  workflow_exports: {
    status: 'pending',
    requested_by_user_id: null,
    s3_key: null,
    size_bytes: null,
    file_count: 0,
    counts: {},
    error: null,
    started_at: null,
    completed_at: null,
    expires_at: null,
  },
};

/** Columns Prisma fills with `now()` when the caller omits them. */
const TIMESTAMPS: Record<string, string[]> = {
  workflow_definitions: ['created_at', 'updated_at'],
  workflow_instances: ['created_at'],
  workflow_tasks: ['created_at'],
  workflow_instance_comments: ['created_at'],
  workflow_public_links: ['created_at'],
  workflow_versions: ['published_at'],
  workflow_instance_events: ['occurred_at'],
  stored_files: ['created_at'],
  dossiers: ['created_at', 'updated_at'],
  dossier_items: ['created_at'],
  workflow_webhook_endpoints: ['created_at', 'updated_at'],
  workflow_webhook_deliveries: ['created_at'],
  document_file_profiles: ['created_at', 'updated_at'],
  document_retention_policies: ['created_at', 'updated_at'],
  document_purge_runs: ['started_at'],
  document_purge_items: ['created_at'],
  signature_requests: ['created_at', 'updated_at'],
  signature_signers: ['created_at', 'updated_at'],
  signature_evidence_events: ['occurred_at'],
  workflow_audit_log: ['created_at'],
  workflow_usage_counters: ['updated_at'],
  workflow_exports: ['created_at'],
};

function eq(a: any, b: any): boolean {
  if (a instanceof Date || b instanceof Date) {
    return new Date(a as any).getTime() === new Date(b as any).getTime();
  }
  return a === b;
}

function cmp(a: any, b: any): number {
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  return x < y ? -1 : x > y ? 1 : 0;
}

function matchValue(actual: any, cond: any): boolean {
  // JSON path filter: `{ path: ['k'], equals: v }`
  if (cond && typeof cond === 'object' && Array.isArray(cond.path)) {
    const value = cond.path.reduce((acc: any, k: string) => acc?.[k], actual);
    return eq(value, cond.equals);
  }
  if (
    cond !== null &&
    typeof cond === 'object' &&
    !(cond instanceof Date) &&
    !Array.isArray(cond)
  ) {
    return Object.entries(cond).every(([op, v]) => {
      switch (op) {
        case 'in':
          return (v as any[]).some((x) => eq(x, actual));
        case 'notIn':
          return !(v as any[]).some((x) => eq(x, actual));
        case 'not':
          return !matchValue(actual, v);
        case 'equals':
          return (
            eq(actual, v) ||
            (cond.mode === 'insensitive' &&
              typeof actual === 'string' &&
              typeof v === 'string' &&
              actual.toLowerCase() === v.toLowerCase())
          );
        case 'startsWith':
          return typeof actual === 'string' && actual.startsWith(String(v));
        case 'contains':
          return (
            typeof actual === 'string' &&
            actual.toLowerCase().includes(String(v).toLowerCase())
          );
        case 'mode':
          return true;
        case 'some':
          return Array.isArray(actual) && actual.some((x) => matches(x, v as Row));
        case 'has':
          return Array.isArray(actual) && actual.includes(v);
        case 'lte':
          return actual != null && cmp(actual, v) <= 0;
        case 'lt':
          return actual != null && cmp(actual, v) < 0;
        case 'gte':
          return actual != null && cmp(actual, v) >= 0;
        case 'gt':
          return actual != null && cmp(actual, v) > 0;
        default:
          // Relation filter: `{ location: { store_id: 1 } }` on a seeded nested row.
          if (actual === null || actual === undefined) return false;
          if (typeof actual === 'object') {
            return matches(actual, { [op]: v });
          }
          throw new Error(`fake prisma: unsupported operator ${op}`);
      }
    });
  }
  if (cond === null) return actual === null || actual === undefined;
  return eq(actual, cond);
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]) => {
    if (k === 'AND') return (Array.isArray(v) ? v : [v]).every((w) => matches(row, w));
    if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
    if (k === 'NOT') return !(Array.isArray(v) ? v : [v]).some((w) => matches(row, w));
    return matchValue(row[k], v);
  });
}

type UndoFn = () => void;

export class FakeWorkflowDb {
  /** Row locks held by an open transaction (identified by its undo log). */
  private locks = new Map<Row, UndoFn[]>();
  tables: Record<string, Row[]> = {};
  private seq: Record<string, number> = {};
  /** Resolves `select: { roles: { select: { name } } }` on user_roles. */
  rawHandlers: Array<(text: string, values: any[]) => any | undefined> = [];

  table(name: string): Row[] {
    return (this.tables[name] ??= []);
  }

  insert(name: string, row: Row): Row {
    const t = this.table(name);
    const full: Row = { ...(DEFAULTS[name] ?? {}), ...row };
    for (const col of TIMESTAMPS[name] ?? []) {
      if (full[col] === undefined) full[col] = new Date();
    }
    if (full.id === undefined) {
      this.seq[name] = (this.seq[name] ?? 0) + 1;
      full.id = this.seq[name];
    } else {
      this.seq[name] = Math.max(this.seq[name] ?? 0, full.id);
    }
    this.checkUnique(name, full, t);
    t.push(full);
    return full;
  }

  private checkUnique(name: string, row: Row, t: Row[], self?: Row) {
    for (const cols of UNIQUES[name] ?? []) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      const clash = t.find(
        (o) => o !== self && cols.every((c) => eq(o[c], row[c])),
      );
      if (clash) {
        throw Object.assign(new Error(`Unique constraint failed on ${cols}`), {
          code: 'P2002',
          meta: { target: cols },
        });
      }
    }
  }

  /** Relations the document queries filter through, resolved from the tables. */
  withRelations(name: string, row: Row): Row {
    if (name === 'stored_files') {
      return {
        ...row,
        profile: this.table('document_file_profiles').find((p) => p.file_id === row.id) ?? null,
        items: this.table('dossier_items')
          .filter((i) => i.file_id === row.id)
          .map((i) => ({ ...i, dossier: this.table('dossiers').find((d) => d.id === i.dossier_id) ?? null })),
      };
    }
    if (name === 'dossier_items') {
      return { ...row, file: this.table('stored_files').find((f) => f.id === row.file_id) ?? null };
    }
    if (name === 'document_file_profiles') {
      return { ...row, file: this.table('stored_files').find((f) => f.id === row.file_id) ?? null };
    }
    if (name === 'dossiers') {
      return {
        ...row,
        instance: this.table('workflow_instances').find((i) => i.id === row.workflow_instance_id) ?? null,
      };
    }
    return row;
  }

  private scopeStore(): number | undefined {
    return RequestContextService.getContext()?.store_id;
  }

  private delegate(name: string, undo: UndoFn[] | null, scoped: boolean) {
    const db = this;
    const scopeWhere = (where: Row | undefined) => {
      if (!scoped || !SCOPED.has(name)) return where;
      const store = db.scopeStore();
      if (store === undefined) throw new Error('fake prisma: no store context');
      return where ? { AND: [where, { store_id: store }] } : { store_id: store };
    };
    const tick = () => new Promise<void>((r) => setImmediate(r));
    const project = (row: Row, args: Row) => {
      if (!args?.select) return { ...row };
      const out: Row = {};
      for (const [k, v] of Object.entries(args.select)) {
        if (!v) continue;
        if (k === 'roles' && name === 'user_roles') {
          const role = db.table('roles').find((r) => r.id === row.role_id);
          out.roles = role
            ? Object.fromEntries(
                Object.keys((v as Row).select ?? { name: true }).map((c) => [c, role[c] ?? null]),
              )
            : null;
        } else out[k] = row[k];
      }
      return out;
    };
    const find = (args: Row = {}) => {
      let rows = db.table(name).filter((r) => matches(db.withRelations(name, r), scopeWhere(args.where)));
      if (args.orderBy) {
        const keys = (Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy]).flatMap(
          (o: Row) => Object.entries(o) as [string, string][],
        );
        rows = [...rows].sort((a, b) => {
          for (const [k, spec] of keys as [string, any][]) {
            // `{ sort, nulls }` like Prisma; plain nulls sort last on asc, first on desc.
            const dir = typeof spec === 'string' ? spec : spec.sort;
            const nulls = typeof spec === 'string' ? undefined : spec.nulls;
            const an = a[k] === null || a[k] === undefined;
            const bn = b[k] === null || b[k] === undefined;
            if (an || bn) {
              if (an && bn) continue;
              const nullFirst = nulls ? nulls === 'first' : dir === 'desc';
              return an === nullFirst ? -1 : 1;
            }
            const c = cmp(a[k], b[k]) * (dir === 'desc' ? -1 : 1);
            if (c !== 0) return c;
          }
          return 0;
        });
      }
      if (args.skip !== undefined) rows = rows.slice(args.skip);
      if (args.take !== undefined) rows = rows.slice(0, args.take);
      return rows;
    };
    return {
      findFirst: async (args: Row = {}) => {
        await tick();
        const r = find(args)[0];
        return r ? project(r, args) : null;
      },
      findMany: async (args: Row = {}) => {
        await tick();
        return find(args).map((r) => project(r, args));
      },
      groupBy: async (args: Row) => {
        await tick();
        const groups = new Map<string, Row>();
        for (const r of find({ where: args.where })) {
          const id = JSON.stringify(args.by.map((k: string) => r[k]));
          let g = groups.get(id);
          if (!g) {
            g = Object.fromEntries(args.by.map((k: string) => [k, r[k]]));
            g._count = { _all: 0 };
            groups.set(id, g);
          }
          g._count._all += 1;
        }
        return [...groups.values()];
      },
      count: async (args: Row = {}) => {
        await tick();
        return find(args).length;
      },
      create: async (args: Row) => {
        await tick();
        const data = { ...args.data };
        if (scoped && SCOPED.has(name)) data.store_id = db.scopeStore();
        const row = db.insert(name, data);
        undo?.push(() => {
          const t = db.table(name);
          t.splice(t.indexOf(row), 1);
        });
        return project(row, args);
      },
      /** One transaction's `INSERT … ON CONFLICT DO NOTHING` (`skipDuplicates`). */
      createMany: async (args: Row) => {
        await tick();
        let count = 0;
        for (const item of args.data as Row[]) {
          const data = { ...item };
          if (scoped && SCOPED.has(name)) data.store_id = db.scopeStore();
          const clash = () =>
            db.table(name).find((o) =>
              (UNIQUES[name] ?? []).some((cols) => cols.every((c) => eq(o[c], data[c]))),
            );
          if (args.skipDuplicates) {
            // PostgreSQL waits for the transaction that holds the clashing row.
            for (let o = clash(); o && undo; o = clash()) {
              const owner = db.locks.get(o);
              if (owner === undefined || owner === undo) break;
              await tick();
            }
            if (clash()) continue;
          }
          const row = db.insert(name, data);
          count++;
          if (undo) db.locks.set(row, undo);
          undo?.push(() => {
            const t = db.table(name);
            t.splice(t.indexOf(row), 1);
          });
        }
        return { count };
      },
      updateMany: async (args: Row) => {
        await tick();
        // Row-level lock like PostgreSQL: wait for the other transaction to end,
        // then re-evaluate the WHERE on the fresh row (READ COMMITTED).
        let rows = find(args);
        while (undo) {
          const blocked = rows.some((r) => {
            const owner = db.locks.get(r);
            return owner !== undefined && owner !== undo;
          });
          if (!blocked) break;
          await tick();
          rows = find(args);
        }
        if (undo) rows.forEach((r) => db.locks.set(r, undo));
        for (const row of rows) {
          const before = { ...row };
          const next: Row = { ...row };
          for (const [k, v] of Object.entries(args.data)) {
            if (v && typeof v === 'object' && !(v instanceof Date) && 'increment' in (v as Row)) {
              next[k] = (row[k] ?? 0) + (v as Row).increment;
            } else next[k] = v;
          }
          db.checkUnique(name, next, db.table(name), row);
          Object.assign(row, next);
          undo?.push(() => {
            for (const k of Object.keys(row)) delete row[k];
            Object.assign(row, before);
          });
        }
        return { count: rows.length };
      },
      deleteMany: async (args: Row = {}) => {
        await tick();
        const rows = find(args);
        const t = db.table(name);
        for (const row of rows) {
          const idx = t.indexOf(row);
          t.splice(idx, 1);
          undo?.push(() => t.splice(idx, 0, row));
        }
        return { count: rows.length };
      },
    };
  }

  private client(undo: UndoFn[] | null, scoped: boolean): any {
    const db = this;
    const cache: Record<string, any> = {};
    return new Proxy(
      {},
      {
        get(_t, prop: string) {
          if (prop === '$queryRaw' || prop === '$executeRaw') {
            return (strings: any, ...values: any[]) => {
              const text = Array.isArray(strings)
                ? strings.join('?')
                : (strings?.sql ?? String(strings));
              return db.raw(text, values);
            };
          }
          if (prop === 'then') return undefined;
          return (cache[prop] ??= db.delegate(prop, undo, scoped));
        },
      },
    );
  }

  /** Emulates the two raw statements the engine issues. */
  private async raw(text: string, values: any[]): Promise<any> {
    await new Promise<void>((r) => setImmediate(r));
    for (const h of this.rawHandlers) {
      const out = h(text, values);
      if (out !== undefined) return out;
    }
    if (text.includes('FOR NO KEY UPDATE')) return [{ id: values[0] }];
    // P7.2 audit chain: the fake serializes nothing, so the lock is a no-op.
    if (text.includes('pg_advisory_xact_lock')) return 0;
    if (text.includes('FROM dossiers') && text.includes('MAX(CAST(SUBSTRING(reference')) {
      const store = values[0];
      const nums = this.table('dossiers')
        .filter((d) => d.store_id === store && /^EXP-\d+$/.test(d.reference))
        .map((d) => Number(d.reference.slice(4)));
      return [{ n: Math.max(0, ...nums) + 1 }];
    }
    if (text.includes('MAX(CAST(SUBSTRING(reference')) {
      const store = values[0];
      const nums = this.table('workflow_instances')
        .filter((i) => i.store_id === store && /^FLU-\d+$/.test(i.reference))
        .map((i) => Number(i.reference.slice(4)));
      return [{ n: Math.max(0, ...nums) + 1 }];
    }
    if (text.includes('UPDATE workflow_outbox')) {
      const now = Date.now();
      const claimed = this.table('workflow_outbox')
        .filter(
          (r) =>
            (r.status === 'pending' && r.available_at.getTime() <= now) ||
            (r.status === 'processing' &&
              (!text.includes('attempts < ') ||
                r.attempts < Number(/attempts < (\d+)/.exec(text)![1])) &&
              r.available_at.getTime() <= now - 600_000),
        )
        .sort((a, b) => a.available_at - b.available_at || a.id - b.id)
        .slice(0, values[1] ?? 20);
      for (const r of claimed) {
        r.status = 'processing';
        r.attempts += 1;
        r.available_at = new Date(now);
      }
      return claimed.map((r) => ({
        id: BigInt(r.id),
        store_id: r.store_id,
        instance_id: r.instance_id,
        kind: r.kind,
        payload: r.payload,
        attempts: r.attempts,
      }));
    }
    throw new Error(`fake prisma: unsupported raw SQL: ${text.slice(0, 60)}`);
  }

  /** Looks like `StorePrismaService` for the engine. */
  asStorePrisma(opts: { txScoped?: boolean } = {}): any {
    const db = this;
    const scoped = this.client(null, true);
    return new Proxy(scoped, {
      get(target, prop: string) {
        // Like production: `StorePrismaService.$transaction` runs on the scoped
        // client. `txScoped: false` drops the scope so the specs prove every
        // workflow query also carries its own `store_id` predicate.
        if (prop === '$transaction') {
          const txScoped = opts.txScoped !== false;
          return async (fn: (tx: any) => Promise<any>) => {
            const undo: UndoFn[] = [];
            try {
              return await fn(db.client(undo, txScoped));
            } catch (e) {
              for (const u of undo.reverse()) u();
              throw e;
            } finally {
              for (const [row, owner] of db.locks) {
                if (owner === undo) db.locks.delete(row);
              }
            }
          };
        }
        if (prop === 'withoutScope') {
          // Like the real base client: unscoped, with its own `$transaction`.
          return () =>
            new Proxy(db.client(null, false), {
              get(t, p: string) {
                if (p === '$transaction') {
                  return async (fn: (tx: any) => Promise<any>) => {
                    const undo: UndoFn[] = [];
                    try {
                      return await fn(db.client(undo, false));
                    } catch (e) {
                      for (const u of undo.reverse()) u();
                      throw e;
                    } finally {
                      for (const [row, owner] of db.locks) {
                        if (owner === undo) db.locks.delete(row);
                      }
                    }
                  };
                }
                return t[p];
              },
            });
        }
        if (prop === '$queryRaw') {
          return (sql: any) => db.raw(sql?.sql ?? String(sql), sql?.values ?? []);
        }
        return target[prop];
      },
    });
  }
}
