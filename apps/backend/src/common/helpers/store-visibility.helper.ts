/**
 * F1 · T1.3 / T1.4 (R4, R7, R10 · DT-32 / R32) — qué filas de la entidad
 * fiscal y de la organización ve una petición de TIENDA.
 *
 * Fuente única del `where` de las tablas A y B del ODD de F1 (§5). La usan los
 * servicios de lectura y de acción de tienda (y `StorePrismaService` para la
 * tabla B); un spec de cobertura falla si una lectura de estos modelos en
 * `domains/store`, `domains/fiscal-operations`, `domains/received-documents` o
 * `ai-engine/tools` no pasa por aquí ni está en la lista de exclusión.
 *
 * Invariante: una tienda nunca recibe filas de otra tienda. Lo de la entidad o
 * de la organización (`store_id null`) solo cuando es configuración o proceso
 * del NIT. Asientos automáticos, numeración, jobs y cierres siguen leyendo la
 * entidad entera: por eso esto NO es un filtro global de `StorePrismaService`
 * para la tabla A.
 */

export type StoreVisibilityFiscalScope = 'STORE' | 'ORGANIZATION' | null;

export interface StoreVisibilityContext {
  /** `fiscal_scope` resuelto de la organización. */
  fiscal_scope: StoreVisibilityFiscalScope;
  /** Tienda de la petición; `null` = petición de organización (no filtra). */
  store_id: number | null | undefined;
}

/** Tabla A · los 12 modelos de la entidad fiscal con `store_id`. */
export const STORE_VISIBILITY_ENTITY_MODELS = [
  'accounting_entries',
  'payroll_runs',
  'payroll_settlements',
  'withholding_calculations',
  'fiscal_transmissions',
  'fiscal_evidences',
  'fiscal_operation_events',
  'fiscal_close_sessions',
  'fiscal_obligations',
  'tax_declaration_drafts',
  'invoice_resolutions',
  'accounting_account_mappings',
] as const;

/** Tabla B · modelos de alcance organización con `store_id` (o por empleado). */
export const STORE_VISIBILITY_ORG_MODELS = [
  'accounts_payable',
  'accounts_receivable',
  'payroll_novelties',
  'fixed_assets',
  'budgets',
  'employee_advances',
  'bank_accounts',
  'late_withholdings',
] as const;

export type StoreVisibilityModel =
  | (typeof STORE_VISIBILITY_ENTITY_MODELS)[number]
  | (typeof STORE_VISIBILITY_ORG_MODELS)[number];

/**
 * `resource_type` de los eventos de Operación fiscal de la entidad
 * (`store_id null`) que una tienda puede ver: solo los de obligaciones,
 * declaraciones y cierres del NIT.
 */
export const STORE_VISIBLE_ENTITY_EVENT_RESOURCE_TYPES = [
  'fiscal_obligation',
  'tax_declaration_draft',
  'fiscal_close_session',
  'fiscal_close_check',
] as const;

/** Rótulo de lo que es de la organización y la tienda solo lee (R10, F1-R9). */
export const ORGANIZATION_OWNED_LABEL = 'De la organización';

/**
 * Modelos de la tabla B cuyas filas `store_id null` la tienda ve solo en
 * lectura, rotuladas y sin acciones (R10, como B).
 */
export const ORG_READ_ONLY_FOR_STORE_MODELS = [
  'payroll_novelties',
  'fixed_assets',
  'budgets',
] as const;

const OWN_OR_ORGANIZATION = (store_id: number) => ({
  OR: [{ store_id }, { store_id: null }],
});

/**
 * Fragmento `where` para `model` en el contexto dado. `{}` = no agrega nada
 * (petición de organización, o tabla A con `fiscal_scope` STORE, donde la
 * entidad ya es de la tienda y la salida debe quedar idéntica a la base).
 */
export function storeVisibilityWhere(
  model: StoreVisibilityModel,
  ctx: StoreVisibilityContext,
): Record<string, unknown> {
  const store_id = ctx.store_id;
  if (store_id == null) return {};

  switch (model) {
    // ── Tabla B: en STORE y en ORGANIZATION ──────────────────────────────
    case 'accounts_payable':
    case 'payroll_novelties':
    case 'fixed_assets':
    case 'budgets':
      return OWN_OR_ORGANIZATION(store_id);
    case 'accounts_receivable':
      return { store_id };
    case 'late_withholdings':
      // QUI-1142 — la retención tardía es de la compra de UNA tienda (nace del
      // documento soporte, `invoices.store_id` NOT NULL): solo esa tienda la
      // ve y la decide. La organización las ve todas desde su propio endpoint.
      // Excepción a propósito: el pago al proveedor busca las aplazadas del
      // mismo proveedor fuera de este filtro y las acota según el alcance
      // fiscal (`applyOnPaymentInTx`: un NIT → toda la organización; NIT por
      // tienda → solo la tienda que paga).
      return { store_id };
    case 'employee_advances':
      return {
        employee: {
          employee_stores: { some: { store_id, status: 'active' } },
        },
      };
    case 'bank_accounts':
      // Política de QUI-1061 (`bank-accounts.service.ts`), sin segundo filtro.
      return {};
  }

  // ── Tabla A: solo cambia algo bajo fiscal_scope ORGANIZATION ─────────────
  if (ctx.fiscal_scope !== 'ORGANIZATION') return {};

  switch (model) {
    case 'accounting_entries':
    case 'payroll_runs':
    case 'payroll_settlements':
    case 'withholding_calculations':
    case 'fiscal_transmissions':
      // Los de la entidad (`store_id null`) solo desde la organización.
      return { store_id };
    case 'fiscal_close_sessions':
    case 'fiscal_obligations':
    case 'tax_declaration_drafts':
      return OWN_OR_ORGANIZATION(store_id);
    case 'fiscal_evidences':
      return {
        OR: [
          { store_id },
          {
            store_id: null,
            // Solo si el padre es uno que la tienda ve (suyo o del NIT): una
            // evidencia del NIT colgada de algo de la tienda hermana, no.
            OR: [
              { fiscal_obligations: { some: OWN_OR_ORGANIZATION(store_id) } },
              { tax_declarations: { some: OWN_OR_ORGANIZATION(store_id) } },
              {
                operation_events: {
                  some: {
                    close_session: { is: OWN_OR_ORGANIZATION(store_id) },
                  },
                },
              },
            ],
          },
        ],
      };
    case 'fiscal_operation_events':
      return {
        OR: [
          { store_id },
          {
            store_id: null,
            resource_type: {
              in: [...STORE_VISIBLE_ENTITY_EVENT_RESOURCE_TYPES],
            },
          },
        ],
      };
    case 'invoice_resolutions':
    case 'accounting_account_mappings':
      // Configuración del NIT: completa en lectura.
      return {};
  }
  return {};
}

/** `true` si la fila es de la organización y la tienda la ve en contexto de tienda. */
export function isOrganizationOwnedForStore(
  row: { store_id?: number | null } | null | undefined,
  ctx: StoreVisibilityContext,
): boolean {
  return ctx.store_id != null && row != null && row.store_id == null;
}

/**
 * `where` del llamador con la visibilidad por tienda agregada en `AND`, para
 * no pisar sus propios `OR`. Si no hay nada que agregar, devuelve el mismo
 * objeto (la consulta queda idéntica a la base).
 */
export function withStoreVisibility<T extends Record<string, any>>(
  where: T | undefined,
  model: StoreVisibilityModel,
  ctx: StoreVisibilityContext,
): T {
  const visibility = storeVisibilityWhere(model, ctx);
  if (Object.keys(visibility).length === 0) return (where ?? {}) as T;
  if (!where || Object.keys(where).length === 0) return visibility as T;
  return { AND: [where, visibility] } as unknown as T;
}
