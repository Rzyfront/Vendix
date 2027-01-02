import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type {
  ApplyCtx,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import type {
  ImportRunEffect,
  ImportRunItem,
  ImportStagingRow,
} from '../../contracts/imports-contract';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import {
  CUSTOMER_PROBE_DEPENDENTS,
  CUSTOMER_PROBE_EXCLUSIONS,
  CustomersImportTargetAdapter,
} from './customers-import-target.adapter';
import {
  MEMBER_PROFILE_TABLE,
  MembershipsImportTargetAdapter,
  membershipCollateralItems,
} from './memberships-import-target.adapter';
import {
  PARTY_REACTIVATE_INACTIVE_CODE,
  PARTY_REACTIVATE_NEEDS_UPDATE_CODE,
  PARTY_WILL_REACTIVATE_CODE,
  PARTY_REACTIVATION_KEEPS_DATA_CODE,
} from './party-import-target.adapter';
import { SuppliersImportTargetAdapter } from './suppliers-import-target.adapter';
import { USED_IN_OTHER_STORE_KEY } from '../../revert/import-revert-words';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type HarnessValue,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';

/**
 * u3-04 · terceros sobre el contrato v2, con filas en la base
 * (odd/tasks/importador-universal.md §5.3.1, §5.5, §9.3, §9.4; S4, S12).
 *
 * Como dueño de un gimnasio que importó su lista de socios en el Importador,
 * quiero que «Deshacer» retire la membresía y archive también el cliente que
 * la importación creó para ese socio —salvo que ese cliente ya tenga una
 * venta u otro uso—, que reimportar un cliente archivado por ese deshacer lo
 * reactive en vez de duplicarlo, y que solo quien puede editar clientes pueda
 * deshacer, para recuperar el estado anterior sin romper lo que pasó después.
 *
 * Pasos en pantalla: Importador → «socios.xlsx» → Cargar → Historial →
 * Deshacer: la membresía queda cancelada y el cliente nuevo archivado; si el
 * cliente ya compró, el diálogo dice «Ya se usó en ventas». Reimportar el
 * mismo archivo: la fila del cliente dice «Se reactivará». Una persona con
 * «Crear clientes» pero sin «Editar clientes» ve el deshacer bloqueado.
 *
 * Real, disposable Postgres with the two-store harness (always rolled back):
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/party/party-import-targets.postgres.spec.ts
 */

const REVERT_ALL = [
  'store:imports:revert',
  'store:customers:update',
  'store:memberships:update',
  'store:inventory:suppliers:update',
];

function inner(entity: string, permission: string): BulkImportEntityHandler {
  return {
    entity,
    defaultUploadType: entity,
    defaultApplyEndpoint: `store/bulk-import/${entity}/apply`,
    requiredPermission: permission,
    dryRun: jest.fn(),
    applyPage: jest.fn(),
  } as unknown as BulkImportEntityHandler;
}

/**
 * The harness transaction as the adapters' `StorePrismaService`: no scope at
 * all, so every tenant predicate the assertions rely on is the adapter's own.
 */
function storePrisma(tx: Prisma.TransactionClient): StorePrismaService {
  return new Proxy(tx as unknown as object, {
    get(target, prop) {
      if (prop === 'withoutScope') return () => target;
      if (prop === '$transaction') {
        return (fn: (client: unknown) => unknown) => fn(target);
      }
      const value = Reflect.get(target, prop, target);
      if (prop === 'import_staging_rows' && !value) {
        // The rows these specs validate are not persisted (no siblings to
        // read), and a Prisma client generated from an older schema may not
        // have the delegate yet: an empty read is what the base gets anyway.
        return { findMany: () => Promise.resolve([]) };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as StorePrismaService;
}

interface World {
  h: TwoStoreHarness;
  run: HarnessRun;
  customers: CustomersImportTargetAdapter;
  memberships: MembershipsImportTargetAdapter;
  suppliers: SuppliersImportTargetAdapter;
  roleId: number;
  as<T>(permissions: string[], fn: () => Promise<T>, store?: HarnessStore): Promise<T>;
  customer(values?: Record<string, HarnessValue>, store?: HarnessStore): Promise<number>;
  item(values: Record<string, HarnessValue>, run?: HarnessRun): Promise<ImportRunItem>;
  revertCtx(): RevertCtx;
  state(table: 'users' | 'suppliers', id: number): Promise<string>;
}

let seq = 0;
const uid = (): string => `${process.pid}-${Date.now().toString(36)}-${++seq}`;

async function world(h: TwoStoreHarness): Promise<World> {
  const prisma = storePrisma(h.tx);
  const run = await h.createRun(h.a);
  const roleId = (await h.insert('roles', {
    name: 'customer',
    organization_id: h.a.organization_id,
  })) as number;
  let itemSeq = 0;
  const w: World = {
    h,
    run,
    roleId,
    customers: new CustomersImportTargetAdapter(
      inner('customers', 'store:customers:create'),
      prisma,
    ),
    memberships: new MembershipsImportTargetAdapter(
      inner('memberships', 'store:memberships:bulk_import'),
      prisma,
    ),
    suppliers: new SuppliersImportTargetAdapter(
      inner('suppliers', 'store:inventory:suppliers:create'),
      prisma,
    ),
    as: (permissions, fn, store = h.a) => {
      const context: RequestContext = {
        user_id: store.user_id,
        organization_id: store.organization_id,
        store_id: store.store_id,
        is_super_admin: false,
        is_owner: false,
        permissions,
      };
      return RequestContextService.runIsolated(context, fn);
    },
    customer: async (values = {}, store = h.a) => {
      const tag = uid();
      const id = (await h.insert('users', {
        organization_id: store.organization_id,
        username: `c-${tag}`.slice(0, 50),
        email: `c-${tag}@harness.test`,
        first_name: 'Ana',
        last_name: 'Pérez',
        password: 'not-a-real-hash',
        state: 'active',
        document_type: 'CC',
        document_number: `10${seq}${Date.now() % 100000}`,
        ...values,
      })) as number;
      await h.insert('user_roles', { user_id: id, role_id: roleId });
      await h.insert('store_users', { store_id: store.store_id, user_id: id });
      return id;
    },
    item: async (values, forRun = run) => {
      itemSeq += 1;
      const row: Record<string, HarnessValue> = {
        run_id: forRun.id,
        store_id: forRun.store_id,
        organization_id: forRun.organization_id,
        table_id: forRun.table_id,
        row_ref: `s1:r${itemSeq}`,
        action: 'created',
        applied_at: new Date(),
        ...values,
      };
      const id = (await h.insert('import_run_items', row)) as number;
      return {
        id,
        run_id: forRun.id,
        store_id: forRun.store_id,
        table_id: String(forRun.table_id),
        row_ref: String(row.row_ref),
        entity: row.entity as ImportRunItem['entity'],
        entity_id: (row.entity_id as number | undefined) ?? null,
        action: row.action as ImportRunItem['action'],
        movement: 'create',
        group_key: (row.group_key as string | undefined) ?? null,
        undo_mode: 'exact',
        normalized_row: null,
        before: (row.before as Record<string, unknown> | undefined) ?? null,
        after: (row.after as Record<string, unknown> | undefined) ?? null,
        after_hash: (row.after_hash as string | undefined) ?? null,
        receipt: null,
        applied_at: (row.applied_at as Date).toISOString(),
        revert_status:
          (row.revert_status as ImportRunItem['revert_status'] | undefined) ??
          'pending',
        revert_reason: null,
        revert_message: null,
        revert_ref: null,
        revert_id: null,
        reverted_at: null,
      };
    },
    revertCtx: () => ({ tx: h.tx, revert_public_id: `rv-${uid()}`, now: new Date() }),
    state: async (table, id) => {
      const [row] = await h.tx.$queryRaw<{ state: string }[]>(
        table === 'users'
          ? Prisma.sql`SELECT state::text AS state FROM users WHERE id = ${id}`
          : Prisma.sql`SELECT state::text AS state FROM suppliers WHERE id = ${id}`,
      );
      return row.state;
    },
  };
  return w;
}

/** `after` + `after_hash` of a created record, as the runner captures them. */
function captured(after: Record<string, HarnessValue>): Record<string, HarnessValue> {
  return {
    after,
    after_hash: computeImportAfterHash(after, Object.keys(after)),
  };
}

const CUSTOMER_AFTER = { first_name: 'Ana', state: 'active' };

/** Fixed clock of an undo (whole seconds: the column keeps it exact). */
const REVERT_NOW = new Date('2026-12-10T15:30:00.000Z');

async function membership(
  w: World,
  customerId: number,
  values: Record<string, HarnessValue> = {},
): Promise<number> {
  const planId = (await w.h.insert('membership_plans', {
    store_id: w.h.a.store_id,
    code: `P-${uid()}`.slice(0, 60),
    name: 'Mensual',
  })) as number;
  return (await w.h.insert('memberships', {
    store_id: w.h.a.store_id,
    customer_id: customerId,
    plan_id: planId,
    status: 'active',
    ...values,
  })) as number;
}

function stagingRow(id: number, data: Record<string, unknown>): ImportStagingRow {
  return {
    id,
    table_id: '1',
    row_ref: `Hoja1!${id}`,
    row_number: id,
    data,
    action: 'create',
    status: 'valid',
    existing_id: null,
    issues: [],
  };
}

describeTwoStores('u3-04 · party targets on Postgres (two stores)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  describe('memberships with the customer they create (§5.3.1, D2)', () => {
    it('undoing a new member cancels the membership and archives the customer the import created', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const customerId = await w.customer();
        const membershipId = await membership(w, customerId);
        const customerItem = await w.item({
          entity: 'customers',
          entity_id: customerId,
          group_key: 'g1',
          ...captured(CUSTOMER_AFTER),
        });
        const membershipItem = await w.item({
          entity: 'memberships',
          entity_id: membershipId,
          group_key: 'g1',
          ...captured({ status: 'active' }),
        });

        // Pre-pass of «Deshacer todo»: the run's own live membership does not
        // keep its customer alive (it is undone first, reverse order).
        await w.as(REVERT_ALL, async () => {
          expect(
            await w.customers.laterActivity([customerItem], w.revertCtx()),
          ).toEqual([]);
          expect(
            await w.memberships.laterActivity([membershipItem], w.revertCtx()),
          ).toEqual([]);

          const [m] = await w.memberships.revertItems([membershipItem], [], {
            ...w.revertCtx(),
            now: REVERT_NOW,
          });
          expect(m).toMatchObject({ item_id: membershipItem.id, status: 'reverted' });
          const [c] = await w.customers.revertItems([customerItem], [], w.revertCtx());
          expect(c).toMatchObject({ item_id: customerItem.id, status: 'reverted' });
        });

        const [row] = await h.tx.$queryRaw<{ status: string; deleted_at: Date }[]>(
          Prisma.sql`SELECT status::text AS status, deleted_at FROM memberships WHERE id = ${membershipId}`,
        );
        // The soft delete carries the undo engine's clock (`ctx.now`).
        expect(row).toEqual({ status: 'cancelled', deleted_at: REVERT_NOW });
        expect(await w.state('users', customerId)).toBe('archived');
      });
    });

    it('a member customer with a sale stays: the membership is cancelled and the customer is blocked', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const customerId = await w.customer();
        const membershipId = await membership(w, customerId);
        const orderId = (await h.insert('orders', {
          store_id: h.a.store_id,
          customer_id: customerId,
          order_number: `O-${uid()}`.slice(0, 50),
        })) as number;
        const customerItem = await w.item({
          entity: 'customers',
          entity_id: customerId,
          group_key: 'g1',
          ...captured(CUSTOMER_AFTER),
        });
        const membershipItem = await w.item({
          entity: 'memberships',
          entity_id: membershipId,
          group_key: 'g1',
          ...captured({ status: 'active' }),
        });

        await w.as(REVERT_ALL, async () => {
          const [m] = await w.memberships.revertItems([membershipItem], [], w.revertCtx());
          expect(m.status).toBe('reverted');
          const [c] = await w.customers.revertItems([customerItem], [], w.revertCtx());
          expect(c).toEqual({
            item_id: customerItem.id,
            status: 'blocked',
            reason: 'used_downstream',
            message_key: 'import_revert.used_downstream',
            ref: { ref_table: 'orders', ref_id: orderId },
          });
        });
        expect(await w.state('users', customerId)).toBe('active');
      });
    });

    it('a membership with a payment or access records is not withdrawn', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const customerId = await w.customer();
        const orderId = (await h.insert('orders', {
          store_id: h.a.store_id,
          customer_id: customerId,
          order_number: `O-${uid()}`.slice(0, 50),
        })) as number;
        const paid = await membership(w, customerId, { source_order_id: orderId });
        const used = await membership(w, customerId);
        const logId = (await h.insert('membership_access_logs', {
          store_id: h.a.store_id,
          membership_id: used,
          customer_id: customerId,
        })) as number;
        const paidItem = await w.item({
          entity: 'memberships',
          entity_id: paid,
          action: 'updated',
          ...captured({ status: 'active' }),
        });
        const usedItem = await w.item({
          entity: 'memberships',
          entity_id: used,
          ...captured({ status: 'active' }),
        });

        await w.as(REVERT_ALL, async () => {
          const found = await w.memberships.laterActivity(
            [paidItem, usedItem],
            w.revertCtx(),
          );
          expect(found).toEqual([
            {
              item_id: paidItem.id,
              reason: 'payment_registered',
              ref: { ref_table: 'orders', ref_id: orderId },
            },
            {
              item_id: usedItem.id,
              reason: 'used_downstream',
              ref: { ref_table: 'membership_access_logs', ref_id: logId },
            },
          ]);
        });
      });
    });

    it('the writer result yields the created customer as its own item, never a reused one', () => {
      expect(
        membershipCollateralItems({
          row: 1,
          status: 'created',
          id: 910,
          customer_id: 303,
          customer_created: true,
        }),
      ).toEqual([{ entity: 'customers', entity_id: 303, action: 'created' }]);
      expect(
        membershipCollateralItems({
          row: 2,
          status: 'updated',
          id: 911,
          customer_id: 77,
          customer_created: false,
        }),
      ).toEqual([]);
      expect(
        membershipCollateralItems({ row: 3, status: 'failed', customer_id: 5, customer_linked: true }),
      ).toEqual([{ entity: 'customers', entity_id: 5, action: 'linked' }]);
    });

    it('the profile the run created goes with its membership; one edited later stays', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const appliedAt = new Date('2026-12-01T10:00:00.000Z');
        const load = async (updatedAt: Date) => {
          const customerId = await w.customer();
          const membershipId = await membership(w, customerId);
          const profileId = (await h.insert('membership_profiles', {
            store_id: h.a.store_id,
            customer_id: customerId,
            medical_notes: 'Asma',
            updated_at: updatedAt,
          })) as number;
          const membershipItem = await w.item({
            entity: 'memberships',
            entity_id: membershipId,
            applied_at: appliedAt,
            ...captured({ status: 'active' }),
          });
          const effect = {
            id: profileId,
            item_id: membershipItem.id,
            kind: 'relation_link',
            ref_table: MEMBER_PROFILE_TABLE,
            ref_id: profileId,
          } as unknown as ImportRunEffect;
          return { profileId, membershipItem, effect };
        };
        const untouched = await load(new Date('2026-12-01T09:59:59.000Z'));
        const edited = await load(new Date('2026-12-05T09:00:00.000Z'));

        const outcomes = await w.as(REVERT_ALL, () =>
          w.memberships.revertItems(
            [untouched.membershipItem, edited.membershipItem],
            [untouched.effect, edited.effect],
            w.revertCtx(),
          ),
        );
        expect(outcomes.map((o) => o.status)).toEqual(['reverted', 'reverted']);
        const left = await h.tx.$queryRaw<{ id: number }[]>(
          Prisma.sql`SELECT id FROM membership_profiles WHERE id IN (${untouched.profileId}, ${edited.profileId})`,
        );
        expect(left).toEqual([{ id: edited.profileId }]);
      });
    });
  });

  describe('customers: later activity (§9.3)', () => {
    it('a customer with a later sale is blocked with its reason, also from a sister store; another organization never counts', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const soldInC = await w.customer();
        const linkedToC = await w.customer();
        const free = await w.customer();
        await h.insert('orders', {
          store_id: h.c.store_id,
          customer_id: soldInC,
          order_number: `O-${uid()}`.slice(0, 50),
        });
        await h.insert('store_users', { store_id: h.c.store_id, user_id: linkedToC });
        // A row of another organization pointing at the id proves nothing.
        await h.insert('orders', {
          store_id: h.b.store_id,
          customer_id: free,
          order_number: `O-${uid()}`.slice(0, 50),
        });
        const sold = await w.item({ entity: 'customers', entity_id: soldInC, ...captured(CUSTOMER_AFTER) });
        const linked = await w.item({ entity: 'customers', entity_id: linkedToC, ...captured(CUSTOMER_AFTER) });
        const unused = await w.item({ entity: 'customers', entity_id: free, ...captured(CUSTOMER_AFTER) });

        const found = await w.as(REVERT_ALL, () =>
          w.customers.laterActivity([sold, linked, unused], w.revertCtx()),
        );
        expect(found).toEqual([
          {
            item_id: sold.id,
            reason: 'used_downstream',
            message_key: USED_IN_OTHER_STORE_KEY,
            ref: { ref_table: 'stores', ref_id: h.c.store_id },
          },
          {
            item_id: linked.id,
            reason: 'used_downstream',
            message_key: USED_IN_OTHER_STORE_KEY,
            ref: { ref_table: 'stores', ref_id: h.c.store_id },
          },
        ]);
      });
    });

    it('a wallet with balance or movements, a CRM note or a segment membership is a use; an empty wallet is not', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const emptyWallet = await w.customer();
        const withBalance = await w.customer();
        const withMovement = await w.customer();
        const noted = await w.customer();
        const segmented = await w.customer();
        await h.insert('wallets', {
          store_id: h.a.store_id,
          organization_id: h.a.organization_id,
          customer_id: emptyWallet,
        });
        await h.insert('wallets', {
          store_id: h.c.store_id,
          organization_id: h.a.organization_id,
          customer_id: withBalance,
          balance: '15000.00',
        });
        const movementWallet = (await h.insert('wallets', {
          store_id: h.a.store_id,
          organization_id: h.a.organization_id,
          customer_id: withMovement,
        })) as number;
        await h.insert('wallet_transactions', { wallet_id: movementWallet, type: 'credit' });
        const noteId = (await h.insert('crm_notes', {
          store_id: h.a.store_id,
          customer_id: noted,
          body: 'Llamar el lunes',
        })) as number;
        const segmentId = (await h.insert('crm_segments', {
          store_id: h.a.store_id,
          name: `Frecuentes ${uid()}`.slice(0, 100),
          filter: {},
        })) as number;
        await h.insert('crm_segment_members', {
          store_id: h.a.store_id,
          segment_id: segmentId,
          customer_id: segmented,
        });
        const items: Awaited<ReturnType<typeof w.item>>[] = [];
        for (const id of [emptyWallet, withBalance, withMovement, noted, segmented]) {
          items.push(await w.item({ entity: 'customers', entity_id: id, ...captured(CUSTOMER_AFTER) }));
        }

        const found = await w.as(REVERT_ALL, () =>
          w.customers.laterActivity(items, w.revertCtx()),
        );
        expect(found).toEqual([
          { item_id: items[1].id, reason: 'used_downstream', message_key: USED_IN_OTHER_STORE_KEY, ref: { ref_table: 'stores', ref_id: h.c.store_id } },
          { item_id: items[2].id, reason: 'used_downstream', ref: { ref_table: 'wallets', ref_id: movementWallet } },
          { item_id: items[3].id, reason: 'used_downstream', ref: { ref_table: 'crm_notes', ref_id: noteId } },
          { item_id: items[4].id, reason: 'used_downstream', ref: { ref_table: 'crm_segment_members', ref_id: segmentId } },
        ]);
      });
    });

    it('the opening balance its own import gave goes first (u6-09): only one that stays, or a later movement, is a use', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const otherRun = await h.createRun(h.a);
        /** A customer of this import with an opening balance of 50.000, as `status` left it. */
        const opened = async (status: string, { run, balance = '50000.00', held = '0.00', undone = false }: { run?: typeof otherRun; balance?: string; held?: string; undone?: boolean } = {}) => {
          const customer = await w.customer();
          const wallet_id = (await h.insert('wallets', { store_id: h.a.store_id, organization_id: h.a.organization_id, customer_id: customer, balance, held_balance: held })) as number;
          const credit = (await h.insert('wallet_transactions', { wallet_id, type: 'credit', amount: '50000.00', reference_type: 'import_opening' })) as number;
          if (undone) await h.insert('wallet_transactions', { wallet_id, type: 'debit', amount: '50000.00', reference_type: 'import_opening', reference_id: credit });
          const item = await w.item({ entity: 'customers', entity_id: customer, ...captured(CUSTOMER_AFTER) });
          await w.item({ entity: 'wallets_opening', entity_id: credit, revert_status: status } as never, run);
          return { item, wallet_id };
        };
        const free = [await opened('pending'), await opened('reverted', { balance: '0.00', undone: true })];
        const used = [
          await opened('blocked'),
          await opened('pending', { run: otherRun }),
          await opened('pending', { balance: '20000.00' }),
          await opened('pending', { held: '1000.00' }),
        ];
        const found = await w.as(REVERT_ALL, () => w.customers.laterActivity([...free, ...used].map((o) => o.item), w.revertCtx()));
        expect(found).toEqual(used.map(({ item, wallet_id }) => ({ item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'wallets', ref_id: wallet_id } })));
      });
    });

    it('a customer edited after the import is changed_after_import; one of another store is not_found', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const edited = await w.customer({ first_name: 'Ana María' });
        const editedItem = await w.item({ entity: 'customers', entity_id: edited, ...captured(CUSTOMER_AFTER) });
        const otherRun = await h.createRun(h.b);
        const foreign = await w.item(
          { entity: 'customers', entity_id: edited, ...captured(CUSTOMER_AFTER) },
          otherRun,
        );
        const found = await w.as(REVERT_ALL, () =>
          w.customers.laterActivity([editedItem, foreign], w.revertCtx()),
        );
        expect(found).toEqual([
          { item_id: editedItem.id, reason: 'changed_after_import' },
          { item_id: foreign.id, reason: 'not_found' },
        ]);
      });
    });
  });

  describe('customers: links the run created (§5.3.1 «retirar el vínculo … si no tiene actividad»)', () => {
    it('undoing a linked customer removes only its link with the store; activity here blocks it, activity in its own store does not', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        // Customers of the sister store C that the members load linked to A.
        const linkToA = async (values: Record<string, HarnessValue> = {}) => {
          const id = await w.customer({}, h.c);
          const linkId = (await h.insert('store_users', {
            store_id: h.a.store_id,
            user_id: id,
            ...values,
          })) as number;
          return { id, linkId };
        };
        const order = async (storeId: number, customerId: number) =>
          (await h.insert('orders', {
            store_id: storeId,
            customer_id: customerId,
            order_number: `O-${uid()}`.slice(0, 50),
          })) as number;
        const free = await linkToA();
        await order(h.c.store_id, free.id);
        const sold = await linkToA();
        const orderId = await order(h.a.store_id, sold.id);
        const edited = await linkToA({ crm_last_contact_at: new Date() });
        const gone = await w.customer({}, h.c);
        const items: ImportRunItem[] = [];
        for (const id of [free.id, sold.id, edited.id, gone]) {
          items.push(await w.item({ entity: 'customers', entity_id: id, action: 'linked' }));
        }

        const outcomes = await w.as(REVERT_ALL, () =>
          w.customers.revertItems(items, [], w.revertCtx()),
        );
        expect(outcomes).toEqual([
          expect.objectContaining({ item_id: items[0].id, status: 'reverted' }),
          expect.objectContaining({
            item_id: items[1].id,
            status: 'blocked',
            reason: 'used_downstream',
            ref: { ref_table: 'orders', ref_id: orderId },
          }),
          expect.objectContaining({
            item_id: items[2].id,
            status: 'blocked',
            reason: 'changed_after_import',
            ref: { ref_table: 'store_users', ref_id: edited.linkId },
          }),
          expect.objectContaining({
            item_id: items[3].id,
            status: 'reverted',
            reason: 'already_reverted',
          }),
        ]);
        const links = await h.tx.$queryRaw<{ user_id: number; store_id: number }[]>(
          Prisma.sql`SELECT user_id, store_id FROM store_users WHERE user_id IN (${free.id}, ${sold.id}) ORDER BY user_id, store_id`,
        );
        expect(links.filter((l) => l.user_id === free.id)).toEqual([
          { user_id: free.id, store_id: h.c.store_id },
        ]);
        expect(links.filter((l) => l.user_id === sold.id)).toHaveLength(2);
        // The customer itself is not the run's: never archived.
        expect(await w.state('users', free.id)).toBe('active');
      });
    });

    it('an existing customer that only received an address has nothing to restore', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const updated = await w.item({
          entity: 'customers',
          entity_id: await w.customer(),
          action: 'updated',
        });
        const [outcome] = await w.as(REVERT_ALL, () =>
          w.customers.revertItems([updated], [], w.revertCtx()),
        );
        expect(outcome).toEqual({
          item_id: updated.id,
          status: 'not_applicable',
          message_key: 'import_revert.nothing_to_restore',
        });
      });
    });

    it('every customer foreign key of the schema is a dependent of the probe or an exclusion with its reason', async () => {
      await withTwoStores(async (h) => {
        const keys = await h.tx.$queryRaw<{ table: string; column: string }[]>(
          Prisma.sql`
            SELECT DISTINCT c.conrelid::regclass::text AS "table", a.attname::text AS "column"
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
            WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass
              AND a.attname LIKE '%customer%'`,
        );
        const probed = new Set(CUSTOMER_PROBE_DEPENDENTS.dependents.map((d) => d.table));
        const unclassified = keys
          .map((key) => key.table.replace(/"/g, ''))
          .filter((table) => !probed.has(table) && !(table in CUSTOMER_PROBE_EXCLUSIONS));
        expect(keys.length).toBeGreaterThan(30);
        expect(unclassified).toEqual([]);
      });
    });
  });

  describe('memberships: plans the run created (§5.3.1 «archiva … plan … del run»)', () => {
    it('undoing a plan the run created deactivates it after its memberships; a membership outside the run keeps it', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const planId = (await h.insert('membership_plans', {
          store_id: h.a.store_id,
          code: `PREMIUM-${uid()}`.slice(0, 60),
          name: 'Mensual Premium',
        })) as number;
        const usedPlanId = (await h.insert('membership_plans', {
          store_id: h.a.store_id,
          code: `ORO-${uid()}`.slice(0, 60),
          name: 'Oro',
        })) as number;
        const customerId = await w.customer();
        const runMembership = (await h.insert('memberships', {
          store_id: h.a.store_id,
          customer_id: customerId,
          plan_id: planId,
          status: 'active',
        })) as number;
        const foreignMembership = (await h.insert('memberships', {
          store_id: h.a.store_id,
          customer_id: await w.customer(),
          plan_id: usedPlanId,
          status: 'active',
        })) as number;
        const applyCtx = { tx: h.tx, snapshot: { store_id: h.a.store_id }, run_public_id: w.run.public_id } as ApplyCtx;
        const capture = await w.as(['store:memberships:create'], () =>
          w.memberships.captureCollateralAfter('membership_plans', [planId, usedPlanId], applyCtx),
        );
        expect(capture[planId].after).toEqual({
          code: expect.stringMatching(/^PREMIUM-/),
          name: 'Mensual Premium',
          duration_days: 30,
          is_active: true,
        });
        const planItem = await w.item({
          entity: 'membership_plans',
          entity_id: planId,
          group_key: 'g1',
          after: capture[planId].after as Record<string, HarnessValue>,
          after_hash: capture[planId].after_hash,
        });
        const usedPlanItem = await w.item({
          entity: 'membership_plans',
          entity_id: usedPlanId,
          after: capture[usedPlanId].after as Record<string, HarnessValue>,
          after_hash: capture[usedPlanId].after_hash,
        });
        const membershipItem = await w.item({
          entity: 'memberships',
          entity_id: runMembership,
          group_key: 'g1',
          ...captured({ status: 'active' }),
        });

        await w.as(REVERT_ALL, async () => {
          // Pre-pass: the run's live membership does not keep its plan; a
          // membership a person created on the other plan does.
          expect(
            await w.memberships.laterActivity(
              [planItem, usedPlanItem, membershipItem],
              w.revertCtx(),
            ),
          ).toEqual([
            {
              item_id: usedPlanItem.id,
              reason: 'used_downstream',
              ref: { ref_table: 'memberships', ref_id: foreignMembership },
            },
          ]);
          const outcomes = await w.memberships.revertItems(
            [membershipItem, planItem, usedPlanItem],
            [],
            w.revertCtx(),
          );
          expect(outcomes).toEqual([
            expect.objectContaining({ item_id: membershipItem.id, status: 'reverted' }),
            expect.objectContaining({ item_id: planItem.id, status: 'reverted' }),
            expect.objectContaining({
              item_id: usedPlanItem.id,
              status: 'blocked',
              reason: 'used_downstream',
              ref: { ref_table: 'memberships', ref_id: foreignMembership },
            }),
          ]);
        });

        const plans = await h.tx.$queryRaw<{ id: number; is_active: boolean }[]>(
          Prisma.sql`SELECT id, is_active FROM membership_plans WHERE id IN (${planId}, ${usedPlanId}) ORDER BY id`,
        );
        expect(plans).toEqual([
          { id: planId, is_active: false },
          { id: usedPlanId, is_active: true },
        ]);
      });
    });

    it('a plan the run created and someone renamed afterwards stays (changed_after_import)', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const planId = (await h.insert('membership_plans', {
          store_id: h.a.store_id,
          code: `PREMIUM-${uid()}`.slice(0, 60),
          name: 'Mensual Premium',
        })) as number;
        const applyCtx = { tx: h.tx, snapshot: { store_id: h.a.store_id }, run_public_id: w.run.public_id } as ApplyCtx;
        const capture = await w.as(['store:memberships:create'], () =>
          w.memberships.captureCollateralAfter('membership_plans', [planId], applyCtx),
        );
        const planItem = await w.item({
          entity: 'membership_plans',
          entity_id: planId,
          after: capture[planId].after as Record<string, HarnessValue>,
          after_hash: capture[planId].after_hash,
        });
        await h.tx.$executeRaw(
          Prisma.sql`UPDATE membership_plans SET name = 'Premium 2027' WHERE id = ${planId}`,
        );
        const [outcome] = await w.as(REVERT_ALL, () =>
          w.memberships.revertItems([planItem], [], w.revertCtx()),
        );
        expect(outcome).toMatchObject({ status: 'blocked', reason: 'changed_after_import' });
      });
    });

    it('without after_hash (what the runner stores today) an untouched plan is deactivated and one edited after the load stays', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const plan = async (updatedAt: string) =>
          w.item({
            entity: 'membership_plans',
            entity_id: (await h.insert('membership_plans', {
              store_id: h.a.store_id,
              code: `P-${uid()}`.slice(0, 60),
              name: 'Mensual',
              updated_at: new Date(updatedAt),
            })) as number,
            applied_at: new Date('2026-12-01T10:00:00.000Z'),
          });
        const untouched = await plan('2026-12-01T09:59:59.000Z');
        const edited = await plan('2026-12-05T09:00:00.000Z');
        const outcomes = await w.as(REVERT_ALL, () =>
          w.memberships.revertItems([untouched, edited], [], w.revertCtx()),
        );
        expect(outcomes).toEqual([
          expect.objectContaining({ status: 'reverted' }),
          expect.objectContaining({ status: 'blocked', reason: 'changed_after_import' }),
        ]);
      });
    });
  });

  describe('empty pages (m4)', () => {
    it('captureCollateralAfter and applyReactivations answer {} to no ids, in the three targets', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const applyCtx = {
          tx: h.tx,
          snapshot: { store_id: h.a.store_id },
          run_public_id: w.run.public_id,
        } as ApplyCtx;
        await w.as([], async () => {
          for (const target of [w.customers, w.suppliers, w.memberships]) {
            await expect(
              target.captureCollateralAfter('membership_plans', [], applyCtx),
            ).resolves.toEqual({});
            await expect(target.applyReactivations([], applyCtx)).resolves.toEqual({});
          }
        });
      });
    });
  });

  describe('suppliers: documents and restore', () => {
    it('a purchase order in a sister store blocks a created supplier; an updated one gets its data back; one of another organization is not touched', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const supplier = async (store: HarnessStore, name: string): Promise<number> =>
          (await h.insert('suppliers', {
            organization_id: store.organization_id,
            store_id: store.store_id,
            name,
            code: `S-${uid()}`.slice(0, 50),
            state: 'active',
          })) as number;
        const bought = await supplier(h.a, 'Comprado');
        const updated = await supplier(h.a, 'Acme Nuevo');
        const foreign = await supplier(h.b, 'Ajeno');
        const locationId = (await h.insert('inventory_locations', {
          organization_id: h.a.organization_id,
          store_id: h.c.store_id,
          name: 'Bodega C',
          code: `B-${uid()}`.slice(0, 50),
        })) as number;
        await h.insert('purchase_orders', {
          organization_id: h.a.organization_id,
          supplier_id: bought,
          location_id: locationId,
          order_number: `OC-${uid()}`.slice(0, 50),
        });
        const items = [
          await w.item({ entity: 'suppliers', entity_id: bought, ...captured({ state: 'active' }) }),
          await w.item({
            entity: 'suppliers',
            entity_id: updated,
            action: 'updated',
            before: { name: 'Acme' },
            ...captured({ name: 'Acme Nuevo' }),
          }),
          await w.item({ entity: 'suppliers', entity_id: foreign, ...captured({ state: 'active' }) }),
        ];
        const outcomes = await w.as(REVERT_ALL, () =>
          w.suppliers.revertItems(items, [], w.revertCtx()),
        );
        expect(outcomes).toEqual([
          expect.objectContaining({
            status: 'blocked',
            reason: 'used_downstream',
            message_key: USED_IN_OTHER_STORE_KEY,
            ref: { ref_table: 'stores', ref_id: h.c.store_id },
          }),
          expect.objectContaining({ status: 'reverted' }),
          expect.objectContaining({ status: 'not_applicable', reason: 'not_found' }),
        ]);
        const [row] = await h.tx.$queryRaw<{ name: string }[]>(
          Prisma.sql`SELECT name FROM suppliers WHERE id = ${updated}`,
        );
        expect(row.name).toBe('Acme');
        expect(await w.state('suppliers', foreign)).toBe('active');
      });
    });
  });

  describe('suppliers: linked products (§5.3.1 «productos ligados»)', () => {
    it('a product linked later from the supplier page blocks its undo; a link of a product of the same run does not', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const supplier = async (code: string): Promise<number> =>
          (await h.insert('suppliers', {
            organization_id: h.a.organization_id,
            store_id: h.a.store_id,
            name: `Proveedor ${code}`,
            code,
            state: 'active',
          })) as number;
        const product = async (name: string): Promise<number> =>
          (await h.insert('products', {
            store_id: h.a.store_id,
            name,
            slug: `${name.toLowerCase()}-${uid()}`,
            base_price: 1,
          })) as number;
        const linked = await supplier(`L-${uid()}`.slice(0, 50));
        const ownLinked = await supplier(`O-${uid()}`.slice(0, 50));
        const foreignProduct = await product('Leche');
        const runProduct = await product('Queso');
        const link = (await h.insert('supplier_products', {
          supplier_id: linked,
          product_id: foreignProduct,
        })) as number;
        await h.insert('supplier_products', { supplier_id: ownLinked, product_id: runProduct });
        const SUPPLIER_AFTER = { state: 'active' };
        const linkedItem = await w.item({ entity: 'suppliers', entity_id: linked, ...captured(SUPPLIER_AFTER) });
        const ownItem = await w.item({ entity: 'suppliers', entity_id: ownLinked, ...captured(SUPPLIER_AFTER) });
        await w.item({ entity: 'products', entity_id: runProduct, ...captured({ name: 'Queso' }) });

        const found = await w.as(REVERT_ALL, () =>
          w.suppliers.laterActivity([linkedItem, ownItem], w.revertCtx()),
        );
        expect(found).toEqual([
          {
            item_id: linkedItem.id,
            reason: 'used_downstream',
            ref: { ref_table: 'supplier_products', ref_id: link },
          },
        ]);
        const outcomes = await w.as(REVERT_ALL, () =>
          w.suppliers.revertItems([linkedItem, ownItem], [], w.revertCtx()),
        );
        expect(outcomes.map((o) => o.status)).toEqual(['blocked', 'reverted']);
        expect(await w.state('suppliers', linked)).toBe('active');
        expect(await w.state('suppliers', ownLinked)).toBe('archived');
      });
    });
  });

  describe('reactivation (§5.3.1 «Reactivar lo que un deshacer desactivó»)', () => {
    it('a customer archived by a previous import undo comes back as update «Se reactivará»; one archived by a person asks «Reactivar / Omitir»', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const byUndo = await w.customer({ state: 'archived', document_number: '5550001' });
        const byPerson = await w.customer({ state: 'archived', document_number: '5550002' });
        // Same person, archived later in another organization (newer id): it
        // must never hide the reactivation of this organization's customer.
        const foreign = await w.customer(
          { state: 'archived', document_number: '5550001' },
          h.b,
        );
        expect(foreign).toBeGreaterThan(byUndo);
        const previousRun = await h.createRun(h.a);
        await w.item(
          {
            entity: 'customers',
            entity_id: byUndo,
            revert_status: 'reverted',
            reverted_at: new Date(),
          },
          previousRun,
        );
        const rows = [
          stagingRow(1, { first_name: 'Ana', document_type: 'CC', document_number: '5550001' }),
          stagingRow(2, { first_name: 'Luis', document_type: 'CC', document_number: '5550002' }),
        ];

        const open = await w.as(['store:customers:create'], () =>
          w.customers.validateRows(rows, { table_id: '1', movement: 'upsert' }),
        );
        expect(open[0]).toMatchObject({
          row_id: 1,
          action: 'update',
          existing_id: byUndo,
          issues: [
            { code: PARTY_WILL_REACTIVATE_CODE, message: 'Se reactivará', severity: 'warning' },
            {
              code: PARTY_REACTIVATION_KEEPS_DATA_CODE,
              message:
                'Solo se reactivará: los demás datos de la fila no se actualizan. Si cambiaron, edítalos en la ficha.',
              severity: 'warning',
            },
          ],
        });
        expect(open[1]).toMatchObject({
          row_id: 2,
          action: 'error',
          existing_id: byPerson,
        });
        expect(open[1].issues.map((i) => i.code)).toEqual([
          PARTY_REACTIVATE_INACTIVE_CODE,
        ]);

        const skipped = await w.as(['store:customers:create'], () =>
          w.customers.validateRows([rows[1]], {
            table_id: '1',
            movement: 'upsert',
            decisions: { reactivate_inactive: 'skip' },
          }),
        );
        expect(skipped[0]).toMatchObject({ action: 'skip', existing_id: byPerson });
        const chosen = await w.as(['store:customers:create'], () =>
          w.customers.validateRows([rows[1]], {
            table_id: '1',
            movement: 'upsert',
            decisions: { reactivate_inactive: 'reactivate' },
          }),
        );
        expect(chosen[0]).toMatchObject({ action: 'update', existing_id: byPerson });
      });
    });

    it('the reactivation is written in the runner tx and its undo archives the customer again', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const customerId = await w.customer({ state: 'archived' });
        const applyCtx = {
          tx: h.tx,
          snapshot: {
            run_id: w.run.id,
            public_id: w.run.public_id,
            store_id: h.a.store_id,
            organization_id: h.a.organization_id,
            user_id: h.a.user_id,
            roles: [],
            permissions: ['store:customers:create', 'store:customers:update'],
            request_id: 'r',
          },
          run_public_id: w.run.public_id,
        } as ApplyCtx;

        const written = await w.as(['store:customers:create'], () =>
          w.customers.applyReactivations([customerId], applyCtx),
        );
        expect(written[customerId]).toEqual({
          before: { state: 'archived' },
          after: { state: 'active' },
          after_hash: computeImportAfterHash({ state: 'active' }, ['state']),
        });
        expect(await w.state('users', customerId)).toBe('active');

        const reactivated = await w.item({
          entity: 'customers',
          entity_id: customerId,
          action: 'updated',
          before: written[customerId].before,
          after: written[customerId].after,
          after_hash: written[customerId].after_hash,
        });
        const [outcome] = await w.as(REVERT_ALL, () =>
          w.customers.revertItems([reactivated], [], w.revertCtx()),
        );
        expect(outcome).toMatchObject({ status: 'reverted' });
        expect(await w.state('users', customerId)).toBe('archived');
      });
    });

    it('the undo of a reactivation of what an import undo archived is blocked by a later sale; the older sales of one a person archived are not', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const byUndo = await w.customer({ state: 'active' });
        const byPerson = await w.customer({ state: 'active' });
        const previousRun = await h.createRun(h.a);
        await w.item(
          { entity: 'customers', entity_id: byUndo, revert_status: 'reverted', reverted_at: new Date() },
          previousRun,
        );
        // Sales after the reactivation (the one of byPerson may predate the
        // import: a person-archived customer can carry old sales).
        const orderId = (await h.insert('orders', {
          store_id: h.c.store_id,
          customer_id: byUndo,
          order_number: `O-${uid()}`.slice(0, 50),
        })) as number;
        await h.insert('orders', {
          store_id: h.a.store_id,
          customer_id: byPerson,
          order_number: `O-${uid()}`.slice(0, 50),
        });
        const reactivation = {
          action: 'updated',
          before: { state: 'archived' },
          after: { state: 'active' },
          after_hash: computeImportAfterHash({ state: 'active' }, ['state']),
        };
        const fromUndo = await w.item({ entity: 'customers', entity_id: byUndo, ...reactivation });
        const fromPerson = await w.item({ entity: 'customers', entity_id: byPerson, ...reactivation });

        const found = await w.as(REVERT_ALL, () =>
          w.customers.laterActivity([fromUndo, fromPerson], w.revertCtx()),
        );
        expect(found).toEqual([
          {
            item_id: fromUndo.id,
            reason: 'used_downstream',
            ref: { ref_table: 'orders', ref_id: orderId },
          },
        ]);
        const outcomes = await w.as(REVERT_ALL, () =>
          w.customers.revertItems([fromUndo, fromPerson], [], w.revertCtx()),
        );
        expect(outcomes).toEqual([
          {
            item_id: fromUndo.id,
            status: 'blocked',
            reason: 'used_downstream',
            message_key: 'import_revert.used_downstream',
            ref: { ref_table: 'orders', ref_id: orderId },
          },
          {
            item_id: fromPerson.id,
            status: 'reverted',
            message_key: 'import_revert.reverted',
          },
        ]);
        expect(await w.state('users', byUndo)).toBe('active');
        expect(await w.state('users', byPerson)).toBe('archived');
      });
    });

    /**
     * QUI-1471 · Como dueño de dos tiendas, quiero que al deshacer en una no se
     * archive el cliente que la otra volvió a usar, ni uno al que ya le vendí.
     */
    it('a customer a person archived and the run brought back stays when any store used them since; older uses do not count', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const loaded = new Date(Date.now() - 2 * 3600_000);
        const older = new Date(Date.now() - 48 * 3600_000);
        const order = (store: HarnessStore, customer_id: number, created_at: Date) =>
          h.insert('orders', { store_id: store.store_id, customer_id, order_number: `O-${uid()}`.slice(0, 50), created_at });
        const back = async (action: 'updated' | 'linked', state = 'archived') => {
          const id = await w.customer({}, action === 'linked' ? h.c : h.a);
          const item = await w.item({
            entity: 'customers', entity_id: id, action, applied_at: loaded, before: { state }, after: { state: 'active' },
            after_hash: computeImportAfterHash({ state: 'active' }, ['state']),
          });
          return { id, item };
        };
        const [soldHere, deactivated, soldThere, joined, old] = [
          await back('updated'), await back('updated', 'inactive'), await back('updated'), await back('updated'), await back('updated'),
        ];
        const orderId = await order(h.a, soldHere.id, new Date());
        await order(h.a, deactivated.id, new Date());
        await order(h.c, soldThere.id, new Date());
        await h.insert('store_users', { store_id: h.c.store_id, user_id: joined.id, createdAt: new Date() });
        await h.insert('store_users', { store_id: h.c.store_id, user_id: old.id, createdAt: older });
        await order(h.c, old.id, older);
        // Linked here by the run: only the link goes when its own store used them again.
        const [usedAgain, asBefore] = [await back('linked'), await back('linked')];
        await h.tx.store_users.updateMany({ where: { store_id: h.c.store_id, user_id: { in: [usedAgain.id, asBefore.id] } }, data: { createdAt: older } });
        for (const { id } of [usedAgain, asBefore]) await h.insert('store_users', { store_id: h.a.store_id, user_id: id, createdAt: loaded });
        await order(h.c, usedAgain.id, new Date());
        await order(h.c, asBefore.id, older);

        const all = [soldHere, deactivated, soldThere, joined, old, usedAgain, asBefore];
        const outcomes = await w.as(REVERT_ALL, () => w.customers.revertItems(all.map(({ item }) => item), [], w.revertCtx()));

        const inC = { status: 'blocked', message_key: USED_IN_OTHER_STORE_KEY, ref: { ref_table: 'stores', ref_id: h.c.store_id } };
        expect(outcomes).toEqual([
          expect.objectContaining({ status: 'blocked', reason: 'used_downstream', ref: { ref_table: 'orders', ref_id: orderId } }),
          expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }),
          expect.objectContaining(inC),
          expect.objectContaining(inC),
          expect.objectContaining({ status: 'reverted' }),
          expect.objectContaining({ status: 'reverted' }),
          expect.objectContaining({ status: 'reverted' }),
        ]);
        const states: unknown[] = [];
        for (const { id } of all) states.push(await w.state('users', id));
        expect(states).toEqual(['active', 'active', 'active', 'active', 'archived', 'active', 'archived']);
        const here = await h.tx.store_users.count({ where: { store_id: h.a.store_id, user_id: { in: [usedAgain.id, asBefore.id] } } });
        expect(here).toBe(0);
      });
    });

    it('a supplier archived by an import undo comes back as update «Se reactivará»', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const supplierId = (await h.insert('suppliers', {
          organization_id: h.a.organization_id,
          store_id: h.a.store_id,
          name: 'Lácteos del Sur',
          code: 'PROV-77',
          state: 'archived',
        })) as number;
        const previousRun = await h.createRun(h.a);
        await w.item(
          { entity: 'suppliers', entity_id: supplierId, revert_status: 'reverted' },
          previousRun,
        );
        const [validation] = await w.as(['store:inventory:suppliers:create'], () =>
          w.suppliers.validateRows(
            [stagingRow(1, { name: 'Lácteos del Sur', code: 'PROV-77' })],
            { table_id: '1', movement: 'upsert' },
          ),
        );
        expect(validation).toMatchObject({
          action: 'update',
          existing_id: supplierId,
          issues: [
            { code: PARTY_WILL_REACTIVATE_CODE, message: 'Se reactivará' },
            // The legacy supplier writer is skipped: the row's other data
            // (phone, email…) is not written, and the row says so.
            { code: PARTY_REACTIVATION_KEEPS_DATA_CODE },
          ],
        });
      });
    });

    it('with the create movement, a record a person archived cannot be reactivated (needs «Crear o actualizar»); one archived by an undo still comes back', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const byUndo = await w.customer({ state: 'archived', document_number: '5550011' });
        const byPerson = await w.customer({ state: 'archived', document_number: '5550012' });
        const previousRun = await h.createRun(h.a);
        await w.item(
          { entity: 'customers', entity_id: byUndo, revert_status: 'reverted', reverted_at: new Date() },
          previousRun,
        );
        const rows = [
          stagingRow(1, { first_name: 'Ana', document_type: 'CC', document_number: '5550011' }),
          stagingRow(2, { first_name: 'Luis', document_type: 'CC', document_number: '5550012' }),
        ];
        const chosen = await w.as(['store:customers:create'], () =>
          w.customers.validateRows(rows, {
            table_id: '1',
            movement: 'create',
            decisions: { reactivate_inactive: 'reactivate' },
          }),
        );
        expect(chosen[0]).toMatchObject({
          action: 'update',
          existing_id: byUndo,
          issues: [
            { code: PARTY_WILL_REACTIVATE_CODE },
            { code: PARTY_REACTIVATION_KEEPS_DATA_CODE },
          ],
        });
        expect(chosen[1]).toMatchObject({ action: 'error', existing_id: byPerson });
        expect(chosen[1].issues).toEqual([
          {
            code: PARTY_REACTIVATE_NEEDS_UPDATE_CODE,
            message:
              'Este registro está desactivado. Para reactivarlo, cambia el movimiento a «Crear o actualizar»; si no, omite la fila.',
            severity: 'error',
          },
        ]);
        const skipped = await w.as(['store:customers:create'], () =>
          w.customers.validateRows([rows[1]], {
            table_id: '1',
            movement: 'create',
            decisions: { reactivate_inactive: 'skip' },
          }),
        );
        expect(skipped[0]).toMatchObject({ action: 'skip', existing_id: byPerson });
        expect(await w.state('users', byPerson)).toBe('archived');
      });
    });

    it('a supplier a person archived asks «Reactivar / Omitir» and honours the choice', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const supplierId = (await h.insert('suppliers', {
          organization_id: h.a.organization_id,
          store_id: h.a.store_id,
          name: 'Harinas',
          code: 'PROV-88',
          state: 'inactive',
        })) as number;
        const rows = [stagingRow(1, { name: 'Harinas', code: 'PROV-88' })];
        const [open] = await w.as(['store:inventory:suppliers:create'], () =>
          w.suppliers.validateRows(rows, { table_id: '1', movement: 'upsert' }),
        );
        expect(open).toMatchObject({ action: 'error', existing_id: supplierId });
        expect(open.issues.map((i) => i.code)).toEqual([PARTY_REACTIVATE_INACTIVE_CODE]);
        const [skip] = await w.as(['store:inventory:suppliers:create'], () =>
          w.suppliers.validateRows(rows, {
            table_id: '1',
            movement: 'upsert',
            decisions: { reactivate_inactive: 'skip' },
          }),
        );
        expect(skip).toMatchObject({ action: 'skip', existing_id: supplierId });
        const [reactivate] = await w.as(['store:inventory:suppliers:create'], () =>
          w.suppliers.validateRows(rows, {
            table_id: '1',
            movement: 'upsert',
            decisions: { reactivate_inactive: 'reactivate' },
          }),
        );
        expect(reactivate).toMatchObject({ action: 'update', existing_id: supplierId });
      });
    });
  });

  describe('permissions of the undo (§5.5)', () => {
    it('store:customers:create without store:customers:update cannot undo customers; memberships also need store:memberships:update', async () => {
      await withTwoStores(async (h) => {
        const w = await world(h);
        const customerId = await w.customer();
        const membershipId = await membership(w, customerId);
        const customerItem = await w.item({ entity: 'customers', entity_id: customerId, ...captured(CUSTOMER_AFTER) });
        const membershipItem = await w.item({
          entity: 'memberships',
          entity_id: membershipId,
          ...captured({ status: 'active' }),
        });

        await expect(
          w.as(['store:imports:revert', 'store:customers:create'], () =>
            w.customers.revertItems([customerItem], [], w.revertCtx()),
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
          w.as(
            ['store:imports:revert', 'store:customers:update', 'store:memberships:create'],
            () => w.memberships.revertItems([membershipItem], [], w.revertCtx()),
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(await w.state('users', customerId)).toBe('active');
      });
    });
  });
});
