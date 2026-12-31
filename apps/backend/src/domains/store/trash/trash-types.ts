import { Prisma } from '@prisma/client';

/**
 * What the recycle bin shows (QUI-1530). There is no "trash" table: an item is
 * in the bin while its own soft-delete mark is set, so restoring it takes it
 * out by itself.
 *
 * Left out on purpose:
 * - `ai_conversations`: private to each person, with their own purge.
 * - `stored_files`, `import_sources`: ruled by their retention policies.
 * - fiscal rows (`invoice_resolutions`, received documents, rule sets).
 * - `subscription_plans`: platform level.
 * - models whose delete only sets `is_active = false`: a paused row and a
 *   deleted one look the same.
 * - `recipes`: switching one off also archives it, and the app promises it can
 *   be restored. Recipes has its own permanent delete, with its kitchen checks.
 */
export const TRASH_TYPES = [
  'products',
  'categories',
  'brands',
  'suppliers',
  'taxes',
  'memberships',
  'membership_credentials',
  'customers',
  'workflow_records',
  'workflow_collections',
  'workflows',
  'crm_pipelines',
  'document_templates',
  'media',
  'webhooks',
] as const;
export type TrashType = (typeof TRASH_TYPES)[number];

/** A rule that is not a reference: `when` (over alias `t`) blocks with `reason`. */
export interface TrashGuard {
  readonly reason: string;
  when(storeId: number): Prisma.Sql;
}

export interface TrashTypeDefinition {
  readonly label: string;
  readonly table: string;
  /** Row of alias `t` that is in this store's bin. */
  inTrash(storeId: number): Prisma.Sql;
  /** SQL expressions over alias `t`. */
  readonly name: string;
  readonly detail?: string;
  readonly deletedAt: string;
  readonly deletedBy?: string;
  /**
   * `audit_logs.resource` and actions of the soft delete, to know who did it.
   * The generic `DELETE` only where no other route writes the same resource:
   * for products, categories and customers it also names images, expense
   * categories or CRM tags with the same number.
   */
  readonly audit?: { readonly resource: string; readonly actions: readonly string[] };
  readonly guards?: readonly TrashGuard[];
  /** Nothing of this type is ever deleted for good: "empty" must not promise it. */
  readonly alwaysKept?: boolean;
}

const archived = (storeId: number) =>
  Prisma.sql`t.store_id = ${storeId} AND t.state = 'archived'`;
const customerName = (column: string) =>
  `(SELECT NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') FROM users u WHERE u.id = ${column})`;

/**
 * In deletion order: emptying the bin removes first what others depend on
 * (a product before its brand).
 */
export const TRASH_DEFINITIONS: Readonly<Record<TrashType, TrashTypeDefinition>> = {
  products: {
    label: 'Producto',
    table: 'products',
    inTrash: archived,
    name: 't.name',
    detail: 't.sku',
    deletedAt: 't.updated_at',
    audit: { resource: 'products', actions: ['PRODUCT_ARCHIVE'] },
  },
  categories: {
    label: 'Categoría',
    table: 'categories',
    inTrash: archived,
    name: 't.name',
    // The table has no dates: the audit trail is the only source. Archived
    // before QUI-1530, the date is unknown: its `DELETE` row is not reliable.
    deletedAt: `(SELECT MAX(a.created_at) FROM audit_logs a
      WHERE a.resource = 'categories' AND a.resource_id = t.id AND a.action = 'CATEGORY_ARCHIVE'
        AND a.store_id = t.store_id)`,
    audit: { resource: 'categories', actions: ['CATEGORY_ARCHIVE'] },
  },
  brands: {
    label: 'Marca',
    table: 'brands',
    inTrash: archived,
    name: 't.name',
    deletedAt: 't.updated_at',
    audit: { resource: 'brands', actions: ['DELETE'] },
  },
  suppliers: {
    label: 'Proveedor',
    table: 'suppliers',
    // `store_id` null is a supplier of the whole organization: not this store's to destroy.
    inTrash: archived,
    name: 't.name',
    detail: 't.tax_id',
    // Suppliers archived before QUI-1530 kept their old `updated_at`: the audit trail has the real date.
    deletedAt: `GREATEST(t.updated_at, (SELECT MAX(a.created_at) FROM audit_logs a
      WHERE a.resource = 'suppliers' AND a.resource_id = t.id AND a.action = 'DELETE'
        AND (a.store_id = t.store_id OR a.organization_id = t.organization_id)))`,
    audit: { resource: 'suppliers', actions: ['DELETE'] },
  },
  taxes: {
    label: 'Impuesto',
    table: 'tax_categories',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.archived_at IS NOT NULL`,
    name: 't.name',
    deletedAt: 't.archived_at',
    audit: { resource: 'taxes', actions: ['DELETE'] },
    guards: [
      {
        reason:
          'No se puede eliminar porque es el impuesto de los gastos de reserva en los pedidos programados. Elige otro allí primero.',
        // The policy names the tax inside the settings JSON: no foreign key protects it.
        when: () => Prisma.sql`EXISTS (
          SELECT 1 FROM store_settings s
          WHERE s.store_id = t.store_id
            AND s.settings->'scheduled_orders'->'cancellation_policy'->>'tax_category_id' = t.id::text)`,
      },
    ],
  },
  memberships: {
    label: 'Membresía',
    table: 'memberships',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.deleted_at IS NOT NULL`,
    name: `COALESCE(${customerName('t.customer_id')}, 'Membresía')`,
    detail: '(SELECT p.name FROM membership_plans p WHERE p.id = t.plan_id)',
    deletedAt: 't.deleted_at',
    deletedBy: 't.deleted_by_user_id',
    guards: [
      {
        reason: 'No se puede eliminar porque se cobró en una venta.',
        when: () => Prisma.sql`t.source_order_id IS NOT NULL`,
      },
    ],
  },
  membership_credentials: {
    label: 'Acceso de membresía',
    table: 'membership_access_credentials',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.deleted_at IS NOT NULL`,
    name: `COALESCE(${customerName('t.customer_id')}, 'Acceso')`,
    // Never the value: it opens the door.
    detail: `CASE t.credential_type::text WHEN 'qr' THEN 'Código QR' WHEN 'pin' THEN 'PIN' ELSE 'Código externo' END`,
    deletedAt: 't.deleted_at',
  },
  customers: {
    label: 'Cliente',
    table: 'users',
    inTrash: (storeId) => Prisma.sql`t.state = 'archived'
      AND EXISTS (SELECT 1 FROM store_users su WHERE su.user_id = t.id AND su.store_id = ${storeId})
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                  WHERE ur.user_id = t.id AND r.name = 'customer')`,
    name: `COALESCE(NULLIF(TRIM(CONCAT_WS(' ', t.first_name, t.last_name)), ''), 'Cliente sin nombre')`,
    detail: 't.document_number',
    deletedAt: 't.updated_at',
    audit: { resource: 'customers', actions: ['CUSTOMER_ARCHIVE'] },
    guards: [
      {
        reason: 'No se puede eliminar porque también hace parte del equipo de trabajo.',
        when: () => Prisma.sql`EXISTS (
          SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = t.id AND r.name <> 'customer')`,
      },
      {
        reason: 'No se puede eliminar porque también es cliente de otra tienda.',
        when: (storeId) => Prisma.sql`(
          EXISTS (SELECT 1 FROM store_users su WHERE su.user_id = t.id AND su.store_id <> ${storeId})
          OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = t.id AND ur.store_id <> ${storeId}))`,
      },
    ],
  },
  workflow_records: {
    label: 'Registro',
    table: 'workflow_records',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.archived_at IS NOT NULL`,
    name: 't.title',
    detail: 't.reference',
    deletedAt: 't.archived_at',
    deletedBy: 't.updated_by_user_id',
  },
  workflow_collections: {
    label: 'Colección de registros',
    table: 'workflow_collections',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.is_archived`,
    name: 't.name',
    deletedAt: 't.updated_at',
    guards: [
      {
        reason: 'No se puede eliminar porque la usa un flujo.',
        // Flows name the collection by key, inside their JSON.
        when: () => Prisma.sql`EXISTS (
          SELECT 1 FROM workflow_definitions d
          LEFT JOIN workflow_versions v ON v.definition_id = d.id
          WHERE d.store_id = t.store_id
            AND (d.draft_definition->'subject'->>'collection' = t.key
              OR v.definition->'subject'->>'collection' = t.key))`,
      },
    ],
  },
  workflows: {
    label: 'Flujo',
    table: 'workflow_definitions',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.status = 'archived'`,
    name: 't.name',
    deletedAt: 't.updated_at',
    deletedBy: 't.updated_by_user_id',
  },
  crm_pipelines: {
    label: 'Embudo de ventas',
    table: 'crm_pipelines',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.is_archived`,
    name: 't.name',
    deletedAt: 't.updated_at',
  },
  document_templates: {
    label: 'Plantilla de documento',
    table: 'document_templates',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.status = 'archived'`,
    name: 't.name',
    deletedAt: 't.updated_at',
  },
  media: {
    label: 'Foto o video',
    table: 'store_app_media',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.deleted_at IS NOT NULL`,
    name: `COALESCE(NULLIF(TRIM(t.alt), ''), 'Archivo de la galería')`,
    deletedAt: 't.deleted_at',
    alwaysKept: true,
    guards: [
      {
        // Published pages, print formats and sent messages keep the file by
        // token or inside JSON: its uses cannot be listed with certainty.
        reason: 'Se conserva porque puede seguir en una página publicada, un formato impreso o un mensaje enviado.',
        when: () => Prisma.sql`TRUE`,
      },
    ],
  },
  webhooks: {
    label: 'Conexión de avisos (webhook)',
    table: 'api_webhook_subscriptions',
    inTrash: (storeId) => Prisma.sql`t.store_id = ${storeId} AND t.deleted_at IS NOT NULL`,
    name: `COALESCE(NULLIF(TRIM(t.description), ''), t.url)`,
    deletedAt: 't.deleted_at',
  },
};
