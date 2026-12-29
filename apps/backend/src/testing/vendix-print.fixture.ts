import { RequestContextService } from '@common/context/request-context.service';
import { matchesWhere } from './prisma-where-matcher';
import { PrintAgentHubService } from '../domains/store/vendix-print/services/print-agent-hub.service';
import { PrintAgentJobsService } from '../domains/store/vendix-print/services/print-agent-jobs.service';
import { PrintAgentsService } from '../domains/store/vendix-print/services/print-agents.service';
import { PrintDestinationsService } from '../domains/store/vendix-print/services/print-destinations.service';
import { PrintJobsService } from '../domains/store/vendix-print/services/print-jobs.service';
import { PrintRoutesService } from '../domains/store/vendix-print/services/print-routes.service';

/**
 * Base en memoria para los specs de Vendix Print. Guarda filas de VARIAS tiendas
 * y aplica el filtro de tienda del contexto en cada operación, igual que
 * `StorePrismaService`; las claves únicas son las de la migración.
 */
type Row = Record<string, any>;

const UNIQUE: Record<string, (row: Row) => string> = {
  print_agents: (r) => `${r.store_id}|${r.installation_id}`,
  print_printers: (r) => `${r.agent_id}|${r.printer_key}`,
  print_routes: (r) =>
    `${r.store_id}|${r.format_type}|${r.kds_id ?? 0}|${r.cash_register_id ?? 0}`,
  print_sheet_routes: (r) => `${r.store_id}|${r.format_type}|${r.cash_register_id ?? 0}`,
  print_jobs: (r) => `${r.store_id}|${r.dedupe_key}`,
  kitchen_print_tasks: (r) => `${r.store_id}|${r.document_id}`,
};

const DEFAULTS: Record<string, () => Row> = {
  print_agents: () => ({ 
    token_hash: null, last_seen_at: null, revoked_at: null, kind: 'app', prints_all: false, is_backup: false,
    roll_printer_id: null, sheet_printer_id: null, only_cash_register_ids: [], only_kds_ids: [], only_user_ids: [],
  }),
  print_printers: () => ({ is_active: true, is_available: true, status_message: null }),
  print_routes: () => ({ copies: null, copy_printer_ids: [], kds_id: null, cash_register_id: null }),
  print_sheet_routes: () => ({ copies: null, copy_printer_ids: [], cash_register_id: null }),
  print_jobs: () => ({
    format_type: null, status: 'pending', copies: 1, attempts: 0, claim_id: null, lease_expires_at: null,
    printing_started_at: null, printed_at: null, error_code: null, error_message: null,
  }),
  kitchen_print_tasks: () => ({
    status: 'pending', item_ids: [], print_job_ids: [], attempts: 0, claim_id: null, lease_expires_at: null,
    error_code: null, error_message: null, requested_by: null, queued_at: new Date(), alerted_at: null, printed_at: null,
  }),
};

/** `{ agent: { ... } }` es la forma corta de Prisma de `{ agent: { is: { ... } } }`. */
const expandRelations = (where?: Row): Row | undefined =>
  where &&
  Object.fromEntries(
    Object.entries(where).map(([key, cond]) => {
      if (key === 'OR' || key === 'AND') return [key, [cond].flat().map(expandRelations)];
      return key === 'agent' || key === 'printer' ? [key, { is: expandRelations(cond) }] : [key, cond];
    }),
  );

export class FakeStoreDb {
  readonly tables: Record<string, Row[]> = {};
  private nextId = 1000;

  rows(name: string): Row[] {
    return (this.tables[name] ??= []);
  }

  add(name: string, row: Row): Row {
    const full = {
      id: this.nextId++,
      created_at: new Date(),
      updated_at: new Date(),
      ...DEFAULTS[name]?.(),
      ...row,
    };
    this.rows(name).push(full);
    return full;
  }

  /** Relaciones que usan los filtros y los `select` del módulo. */
  private related(name: string, row: Row): Row {
    const one = (table: string, id: unknown) => {
      const found = this.rows(table).find((r) => r.id === id);
      return found && this.related(table, found);
    };
    switch (name) {
      case 'print_agents':
        return {
          ...row,
          store: { name: `Tienda ${row.store_id}`, organization_id: row.store_id * 10 },
          printers: this.rows('print_printers').filter((p) => p.agent_id === row.id),
        };
      case 'print_printers': {
        const agent = this.rows('print_agents').find((a) => a.id === row.agent_id);
        return { ...row, agent };
      }
      case 'print_routes':
      case 'print_sheet_routes':
      case 'print_jobs':
        return { ...row, printer: one('print_printers', row.printer_id) };
      default:
        return row;
    }
  }

  private find(name: string, scoped: boolean, where?: Row): Row[] {
    const storeId = RequestContextService.getStoreId();
    if (scoped && !storeId) throw new Error(`${name}: sin tienda en el contexto`);
    return this.rows(name).filter(
      (r) =>
        (!scoped || r.store_id === storeId) &&
        matchesWhere(this.related(name, r), expandRelations(where)),
    );
  }

  client(scoped: boolean): any {
    const model = (name: string) => {
      const sorted = (args: Row = {}) => {
        const nested = args.select?.printers?.where;
        const found = this.find(name, scoped, args.where)
          .map((r) => this.related(name, r))
          .map((r) => (nested ? { ...r, printers: r.printers.filter((p: Row) => matchesWhere(p, nested)) } : r));
        return args.orderBy?.id === 'desc' ? found.reverse() : found;
      };
      return {
        findFirst: async (args?: Row) => {
          const row = sorted(args)[0];
          return row ? { ...row } : null;
        },
        findMany: async (args: Row = {}) => {
          const seen = new Set<unknown>();
          return sorted(args)
            .filter((r) => {
              if (!args.distinct) return true;
              const key = r[args.distinct[0]];
              return !seen.has(key) && !!seen.add(key);
            })
            .slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? Infinity))
            .map((r) => ({ ...r }));
        },
        count: async (args: Row = {}) => sorted(args).length,
        createMany: async ({ data }: Row) => {
          let count = 0;
          for (const input of data) {
            const row = scoped
              ? { ...input, store_id: RequestContextService.getStoreId() }
              : input;
            const key = UNIQUE[name](row);
            if (this.rows(name).some((r) => UNIQUE[name](r) === key)) continue;
            this.add(name, row);
            count++;
          }
          return { count };
        },
        updateMany: async ({ where, data }: Row) => {
          const found = this.find(name, scoped, where);
          for (const row of found) {
            for (const [key, value] of Object.entries(data)) {
              row[key] =
                value && typeof value === 'object' && 'increment' in value
                  ? row[key] + (value as any).increment
                  : value;
            }
            row.updated_at = data.updated_at ?? new Date();
          }
          return { count: found.length };
        },
        deleteMany: async ({ where }: Row) => {
          const found = new Set(this.find(name, scoped, where));
          this.tables[name] = this.rows(name).filter((r) => !found.has(r));
          return { count: found.size };
        },
      };
    };
    const client: any = new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (name === '$transaction') return (run: (tx: unknown) => unknown) => run(client);
          // `SELECT … FOR UPDATE`: en memoria no hay nada que bloquear.
          if (name === '$executeRaw') return async () => 1;
          return model(name);
        },
      },
    );
    return client;
  }
}

/** Lo mínimo de Redis que usa la vinculación. */
class FakeRedis {
  readonly values = new Map<string, string>();
  async set(key: string, value: string, _ex: string, _ttl: number, _nx: string) {
    if (this.values.has(key)) return null;
    this.values.set(key, value);
    return 'OK';
  }
  multi() {
    const ops: (() => unknown)[] = [];
    const chain = {
      get: (key: string) => (ops.push(() => this.values.get(key) ?? null), chain),
      del: (key: string) => (ops.push(() => Number(this.values.delete(key))), chain),
      exec: async () => ops.map((op) => [null, op()]),
    };
    return chain;
  }
}

/** Por defecto, alguien de caja; `permissions` prueba otros roles. */
export const inStore = <T>(
  storeId: number,
  run: () => Promise<T>,
  userId?: number,
  permissions: string[] = ['store:pos:access'],
): Promise<T> =>
  RequestContextService.runIsolated(
    { store_id: storeId, organization_id: storeId * 10, user_id: userId, permissions, is_super_admin: false, is_owner: false },
    run,
  );

/** `client`: otra base en lugar de la de memoria (por ejemplo, Postgres real). */
export function buildVendixPrint(client?: any) {
  const db = new FakeStoreDb();
  const prisma = client ?? db.client(true);
  const hub = new PrintAgentHubService();
  const notify = jest.spyOn(hub, 'notify');
  const push = jest.spyOn(hub, 'notifyPanel');
  const render = jest.fn(async (
    _store: number, format: string, id: string, _engine?: string, _bodyOnly?: boolean, _roll?: number,
  ) => ({
    copies: 1,
    html: `<p>${format} ${id}</p>`,
    width_mm: 80,
    printable_width_mm: 72,
    content_width_mm: 72,
    is_roll: true,
    items_key: 'platos',
  }));
  /** Papel de la plantilla de cada documento. Sin decir nada, rollo. */
  const papers: Record<string, 'roll' | 'sheet'> = {};
  const gateway = {
    renderDocument: render,
    resolveEffectiveConfig: async (_store: number, format: string) => ({
      definition: { paper: { is_roll: papers[format] !== 'sheet' } },
    }),
  } as any;
  const routes = new PrintRoutesService(prisma, gateway);
  const destinations = new PrintDestinationsService(prisma, routes);
  const jobs = new PrintJobsService(
    prisma, gateway, destinations, hub, routes,
  );
  const agentJobs = new PrintAgentJobsService(prisma, jobs);
  const redis = new FakeRedis();
  const agents = new PrintAgentsService(
    prisma,
    { runInStoreContext: inStore } as any,
    hub,
    jobs,
    routes,
    redis as any,
  );

  /** Equipo vinculado con una impresora por nombre. */
  const linkAgent = (storeId: number, ...printers: string[]) => {
    const agent = db.add('print_agents', {
      store_id: storeId, name: `PC ${storeId}`, installation_id: `pc-${db.rows('print_agents').length}`,
      last_seen_at: new Date(),
    });
    return {
      agent,
      printers: printers.map((name) =>
        db.add('print_printers', {
          store_id: storeId, agent_id: agent.id, printer_key: name, name, connection: 'windows', paper_width_mm: 80,
        }),
      ),
    };
  };
  const route = (storeId: number, format_type: string, printer: Row, scope: Row = {}) =>
    db.add('print_routes', {
      store_id: storeId, format_type, printer_id: printer.id, kds_id: null, cash_register_id: null, ...scope,
    });

  return { db, redis, hub, notify, push, render, papers, routes, destinations, jobs, agentJobs, agents, linkAgent, route };
}
