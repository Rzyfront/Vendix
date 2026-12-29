import { HttpException, Injectable, Logger } from '@nestjs/common';
import { user_state_enum, Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import type { ErrorCodeEntry } from 'src/common/errors';
import { customerVisibleName } from '../../../common/helpers/customer-display-name.helper';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  localInstantFilter,
  resolveStoreTimezoneOrDefault,
} from '../../../common/utils/store-timezone.util';
import { CustomersService } from './customers.service';
import {
  CUSTOMER_ROLE_NAME,
  LIST_ADDRESS_TYPES,
  bulkCustomerFilterWhere,
  creditWhere,
  debtWhere,
  purchaseWhere,
  type ResolvedFilterRanges,
} from './customer-bulk-filters.util';
import {
  recordConsentChanges,
  type ConsentChanges,
  type ConsentValue,
} from './consent/customer-consent';
import { CrmSegmentMembersService } from './crm/segments/crm-segment-members.service';
import {
  activeStoreStaffUserWhere,
  canSeeAllCrm,
  isActiveStoreStaff,
} from './crm/shared/crm-access';
import { RECEIVABLE_READ_PERMISSION } from './crm/shared/open-receivables';
import { storeAddressWhere } from './store-address-where';
import {
  customerPendingSurplus,
  HELD_PAYMENT_STATES,
} from '../payments/utils/credit-payment-legs.util';
import {
  paymentFullyReturned,
  RETURNED_PAYMENT_REFUND_SELECT,
} from '../payments/utils/gateway-refund-claim.util';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import {
  BulkCustomerFieldDiffDto,
  BulkCustomerFilters,
  BulkCustomerIdsDto,
  BulkCustomerItemStatus,
  BulkCustomerListQueryDto,
  BulkCustomerListRowDto,
  BulkCustomerOptionsDto,
  BulkCustomerPreviewItemDto,
  BulkCustomerPreviewResultDto,
  BulkCustomerResultDto,
  BulkCustomerResultItemDto,
  BulkCustomerTagActionMode,
  BulkEditableCustomerChangesDto,
  BulkEditCustomersDto,
  MAX_BULK_CUSTOMER_FILTER_IDS,
} from './dto/bulk-edit-customers.dto';

/**
 * Claves ESCALARES del contrato, en el orden del DTO.
 *
 * El diff se calcula EXCLUSIVAMENTE sobre esta lista y nunca sobre las claves
 * del payload: `price_tier_id` vive en `store_users` y `tag_action` es
 * relacional, así que los dos se comparan con su propio resolvedor.
 */
const BULK_CUSTOMER_SCALAR_FIELDS = [
  'first_name',
  'last_name',
  'legal_name',
  'phone',
  'person_type',
  'tax_regime',
  'is_withholding_agent',
  'ciiu_code',
  'fiscal_responsibilities',
] as const;

type BulkCustomerScalarField = (typeof BULK_CUSTOMER_SCALAR_FIELDS)[number];

/** Campos que exigen que el cliente quede con nombre o razón social. */
const IDENTITY_FIELDS = [
  'first_name',
  'last_name',
  'legal_name',
  'person_type',
] as const;

/** Cambios que quedan en la auditoría de la tienda, como en la ficha. */
const AUDITED_FIELDS = [
  'state',
  'source',
  'owner_user_id',
  'contact_consent',
  'smart_ads_consent',
];

/** Un responsable tiene que poder ver clientes. */
const CUSTOMER_OWNER_PERMISSION = 'store:customers:read';
const WALLET_READ_PERMISSION = 'store:wallets:read';
const SEGMENTS_MANAGE_PERMISSION = 'store:crm_segments:manage';
const MAX_PLACE_OPTIONS = 2000;
const MAX_STAFF_OPTIONS = 200;

/**
 * Fila de `users` leída para el preview/apply del lote.
 *
 * `users` NO está en la lista store-scoped de `StorePrismaService` (los clientes
 * son usuarios de la organización), así que CADA consulta de este servicio
 * incluye `store_users.some.store_id` a mano. Es la única barrera de
 * multi-tenant que hay aquí y no se delega.
 */
interface CustomerRow {
  id: number;
  first_name: string;
  last_name: string;
  legal_name: string | null;
  phone: string | null;
  person_type: string | null;
  tax_regime: string | null;
  is_withholding_agent: boolean;
  ciiu_code: string | null;
  fiscal_responsibilities: string[];
  state: string;
  email: string | null;
  document_type: string | null;
  document_number: string | null;
  email_verified?: boolean;
  store_users: CustomerMembership[];
  user_roles: { id: number }[];
}

/** Lo del cliente en ESTA tienda. */
interface CustomerMembership {
  price_tier_id: number | null;
  crm_source?: string | null;
  crm_owner?: PersonRef | null;
  whatsapp_consent?: ConsentValue;
  sms_consent?: ConsentValue;
  email_consent?: ConsentValue;
  ai_ads_consent?: ConsentValue;
}

interface PersonRef {
  id: number;
  first_name: string | null;
  last_name: string | null;
}

/** Lo que el lote pidió, ya validado contra la tienda (una sola vez). */
interface BatchContext {
  tier?: PriceTierContext;
  tags?: TagContext;
  /** Etiquetas actuales por cliente. */
  currentTags: Map<number, number[]>;
  segments?: {
    mode: BulkCustomerTagActionMode;
    items: { id: number; name: string }[];
  };
  /** De los segmentos del lote, en cuáles está puesto a mano cada cliente. */
  manualSegments: Map<number, Set<number>>;
  owner?: PersonRef | null;
  consents: ConsentChanges;
  account?: AccountContext;
}

/** Quiénes, de los del lote, necesitan cuidado al activar o desactivar. */
interface AccountContext {
  staff: Set<number>;
  other_store: Set<number>;
  debt: Set<number>;
  credit: Set<number>;
}

/** Tarifa resuelta del lote. `id: null` = limpiar; `undefined` = no tocar. */
interface PriceTierContext {
  id: number | null;
  name: string | null;
}

/** Una fila clasificada: lo que preview devuelve y apply re-verifica. */
interface ClassifiedRow {
  row: CustomerRow;
  id: number;
  name: string;
  status: BulkCustomerItemStatus;
  changes: BulkCustomerFieldDiffDto[];
  code?: string;
  message?: string;
}

/**
 * Edición masiva de clientes: preview read-only + aplicación fila por fila.
 *
 * ## Qué escribe y qué no
 *
 * Solo `users` (datos de la persona, fiscales y estado), `store_users` (tarifa,
 * canal, responsable y permisos, estos con su historial), `crm_customer_tags` y
 * `crm_segment_members` (los pedidos explícitamente). Nada de `orders`, `invoices`, `addresses`
 * ni precios de productos: la lista de campos editables y sus exclusiones está
 * documentada en `dto/bulk-edit-customers.dto.ts`.
 *
 * ## Por qué `apply()` delega en `CustomersService.update()`
 *
 * Las reglas de identidad de cliente (coherencia persona/documento, NIT + DV,
 * razón social vs nombre, resolución del email, validación de la tarifa) viven
 * en `update()`. Duplicarlas aquí garantizaría deriva, así que `apply()` no
 * escribe `users` directamente: itera y llama `update(storeId, id, payload, tx)`
 * capturando el fallo de cada fila para no abortar el lote.
 *
 * ## Transacción por cliente
 *
 * `update()` acepta un cliente Prisma de transacción opcional, y `apply()` le
 * pasa uno por fila junto con el reemplazo de etiquetas: las dos escrituras de
 * `users` + `store_users` y las de `crm_customer_tags` entran o se van juntas.
 * Un fallo de etiquetas ya no deja al cliente a medio escribir. El lote NO es
 * una única transacción: la fila que falla no revierte a las demás y el
 * operador recibe el resultado por cliente.
 *
 * ## Nombre y apellido en el payload
 *
 * El payload reenvía el valor EFECTIVO de la fila
 * (`changes.first_name ?? row.first_name`) aunque el lote no lo cambie. No es
 * obligatorio: desde QUI-1262 `update()` conserva un nombre que no viaja.
 *
 * ## Sin N+1
 *
 * Resolver el lote es una cantidad fija de lecturas (`resolveBatch`) sin importar
 * su tamaño. Las escrituras
 * son una transacción por cliente, que es el mismo reparto que el masivo de
 * productos: la fila que falla no arrastra a las demás y el operador recibe un
 * resultado por cliente.
 */
@Injectable()
export class CustomersBulkEditService {
  private readonly logger = new Logger(CustomersBulkEditService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly customersService: CustomersService,
    private readonly segmentMembers: CrmSegmentMembersService,
    private readonly audit: AuditService,
  ) {}

  // ===========================================================================
  // PREVIEW (read-only)
  // ===========================================================================

  async preview(
    storeId: number,
    dto: BulkEditCustomersDto,
  ): Promise<BulkCustomerPreviewResultDto> {
    const ids = this.dedupeIds(dto.ids);
    const changes = dto.changes;
    this.assertHasChanges(changes);

    // Validaciones de LOTE: fallan rápido para todo el lote (una sola vez).
    const batch = await this.resolveBatch(storeId, ids, changes);

    const rows = await this.loadRows(storeId, ids);
    const rowById = new Map(rows.map((row) => [row.id, row]));

    // Nombres de las tarifas ACTUALES, para poder decir «tenía la tarifa X» en
    // vez de mostrar un id. Lectura acotada al catálogo de la tienda.
    const currentTierIds = rows
      .map((row) => row.store_users[0]?.price_tier_id)
      .filter((id): id is number => typeof id === 'number');
    const tierNames = await this.loadPriceTierNames(currentTierIds);

    let tierOverwrites = 0;
    let deactivateWithBalance = 0;

    const items: BulkCustomerPreviewItemDto[] = ids.map((id) => {
      const row = rowById.get(id);
      if (!row) {
        return {
          id,
          name: '',
          document_number: null,
          status: 'error',
          changes: [],
          code: ErrorCodes.CUST_FIND_001.code,
          message: 'El cliente no existe en esta tienda',
        };
      }

      const classified = this.classifyRow(row, changes, batch, tierNames);

      if (classified.status !== 'error') {
        const currentTierId = row.store_users[0]?.price_tier_id ?? null;
        if (
          changes.price_tier_id !== undefined &&
          currentTierId !== null &&
          currentTierId !== (changes.price_tier_id ?? null)
        ) {
          tierOverwrites += 1;
        }
        if (
          classified.changes.some(
            (change) => change.field === 'state' && change.next === 'inactive',
          ) &&
          (batch.account?.debt.has(id) || batch.account?.credit.has(id))
        ) {
          deactivateWithBalance += 1;
        }
      }

      return {
        id,
        name: classified.name,
        document_number: row.document_number,
        status: classified.status,
        changes: classified.changes,
        ...(classified.code && { code: classified.code }),
        ...(classified.message && { message: classified.message }),
      };
    });

    return {
      total: items.length,
      ok: items.filter((item) => item.status === 'ok').length,
      warnings: items.filter((item) => item.status === 'warning').length,
      errors: items.filter((item) => item.status === 'error').length,
      tier_overwrite_count: tierOverwrites,
      deactivate_with_balance_count: deactivateWithBalance,
      items,
    };
  }

  // ===========================================================================
  // APPLY
  // ===========================================================================

  async apply(
    storeId: number,
    dto: BulkEditCustomersDto,
  ): Promise<BulkCustomerResultDto> {
    const ids = this.dedupeIds(dto.ids);
    const changes = dto.changes;
    this.assertHasChanges(changes);

    // Mismas validaciones de LOTE que el preview, resueltas una sola vez.
    const batch = await this.resolveBatch(storeId, ids, changes);
    const { tier, tags: tagContext } = batch;

    const rows = await this.loadRows(storeId, ids);
    const rowById = new Map(rows.map((row) => [row.id, row]));

    const results: BulkCustomerResultItemDto[] = [];

    for (const id of ids) {
      const row = rowById.get(id);
      try {
        const failure = row ? this.detectFailure(row, changes, batch) : null;
        if (!row || failure) {
          throw new VendixHttpException(
            failure?.entry ?? ErrorCodes.CUST_FIND_001,
            failure?.message ?? 'El cliente no existe en esta tienda',
          );
        }

        // Tarifa: batch-level ya validada; aquí solo se decide si se toca.
        const currentTagIds = batch.currentTags.get(id) ?? [];
        const diff = this.buildDiff(row, changes, batch);

        // Nada que cambiar: no se escribe (no se toca `updated_at`) y se
        // reporta como omitido, no como editado.
        if (diff.length === 0) {
          results.push({
            id,
            name: this.displayName(row),
            status: 'skipped',
          });
          continue;
        }

        const payload = this.buildUpdatePayload(row, changes, tier);

        // Una transacción POR CLIENTE: el update escalar (`users` +
        // `store_users`) y el reemplazo de etiquetas entran o se van juntos, así
        // que un fallo de etiquetas no deja al cliente a medio escribir. El
        // lote NO es una sola transacción: un cliente que falla no revierte a
        // los demás, y el resultado se reporta por fila.
        await this.prisma.$transaction(async (tx) => {
          await this.customersService.update(storeId, id, payload, tx, {
            // Lectura mínima: el masivo ya cargó la fila y validó la tarifa
            // una sola vez para todo el lote.
            lean: true,
            ...(tier ? { resolvedPriceTierId: tier.id } : {}),
          });

          // `tag_action` es idempotente por fila: un cliente que ya tenía la
          // etiqueta no genera escritura.
          if (tagContext) {
            const nextTags = this.applyTagAction(
              currentTagIds,
              tagContext.action,
            );
            await this.replaceCustomerTags(storeId, id, nextTags, tx);
          }
          await this.writeStoreChanges(tx, storeId, row, changes, batch, diff);
        });
        // QUI-1256: con el teléfono nuevo ya confirmado, la Bandeja puede
        // vincular las conversaciones de ese número.
        if (payload.phone !== undefined) {
          this.customersService.announceContactChange(storeId, id);
        }
        await this.auditChanges(storeId, id, changes, diff);

        results.push({ id, name: this.displayName(row), status: 'ok' });
      } catch (error) {
        const { code, message } = this.extractErrorInfo(error);
        this.logger.warn(
          `Bulk customer edit falló para el cliente ${id}: ${message}`,
        );
        results.push({
          id,
          name: row ? this.displayName(row) : '',
          status: 'error',
          ...(code && { code }),
          message,
        });
      }
    }

    // El conteo de cada segmento se recalcula una vez por lote, no por cliente.
    if (batch.segments && results.some((result) => result.status === 'ok')) {
      await this.segmentMembers.refreshCounts(
        batch.segments.items.map((segment) => segment.id),
      );
    }

    return {
      total: results.length,
      successful: results.filter((result) => result.status === 'ok').length,
      skipped: results.filter((result) => result.status === 'skipped').length,
      failed: results.filter((result) => result.status === 'error').length,
      results,
    };
  }

  // ===========================================================================
  // SELECCIÓN POR FILTRO
  // ===========================================================================

  /**
   * Ids que satisfacen el filtro, para "seleccionar todos los que cumplen" sin
   * materializar filas. Devuelve `capped` en vez de truncar en silencio.
   */
  async listIds(
    storeId: number,
    filters: BulkCustomerFilters,
  ): Promise<BulkCustomerIdsDto> {
    const where = await this.buildFilterWhere(storeId, filters);
    const total = await this.prisma.users.count({ where });
    const rows = await this.prisma.users.findMany({
      where,
      select: { id: true },
      orderBy: { id: 'desc' },
      take: MAX_BULK_CUSTOMER_FILTER_IDS,
    });
    return {
      ids: rows.map((row) => row.id),
      total,
      capped: total > rows.length,
    };
  }

  /** Página del panel: lo justo para elegir y reconocer al cliente. */
  async listPage(
    storeId: number,
    query: BulkCustomerListQueryDto & {
      customer_ids?: number[];
      ids?: number[];
    },
  ): Promise<{
    data: BulkCustomerListRowDto[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = await this.buildFilterWhere(storeId, query);

    const [total, rows] = await Promise.all([
      this.prisma.users.count({ where }),
      this.prisma.users.findMany({
        where,
        select: {
          id: true,
          first_name: true,
          last_name: true,
          legal_name: true,
          document_type: true,
          document_number: true,
          email: true,
          phone: true,
          person_type: true,
          state: true,
          created_at: true,
          store_users: {
            where: { store_id: storeId },
            select: {
              price_tier_id: true,
              price_tier: { select: { name: true } },
            },
          },
          addresses: {
            where: {
              type: { in: [...LIST_ADDRESS_TYPES] },
              ...storeAddressWhere(storeId),
            },
            select: {
              type: true,
              is_primary: true,
              city: true,
              state_province: true,
            },
          },
        },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((row) => this.toListRow(row)),
      total,
      page,
      limit,
    };
  }

  /**
   * Clasifica una fila: diff + bloqueos (`error`) + avisos (`warning`).
   *
   * Es la MISMA función que `apply()` usa para re-verificar antes de escribir,
   * así que lo que el preview anuncia como bloqueo es exactamente lo que el
   * apply rechaza. (A diferencia de productos, aquí no hace falta re-verificar
   * estado remoto: no hay reservas ni pedidos que cambien entre preview y
   * apply, y la tarifa/etiquetas se revalidan por lote.)
   */
  private classifyRow(
    row: CustomerRow,
    changes: BulkEditableCustomerChangesDto,
    batch: BatchContext,
    currentTierNames: Map<number, string>,
  ): ClassifiedRow {
    const { tier } = batch;
    const tierLabel = tierContextLabel(tier);
    const name = this.displayName(row);
    const changesDiff = this.buildDiff(row, changes, batch);
    const base: ClassifiedRow = {
      row,
      id: row.id,
      name,
      status: 'ok',
      changes: changesDiff,
    };

    const failure = this.detectFailure(row, changes, batch);
    if (failure) {
      return {
        ...base,
        status: 'error',
        code: failure.entry.code,
        message: failure.message,
      };
    }

    const warnings: string[] = [];

    // La tarifa se SOBRESCRIBE: no es un error, pero el operador tiene que
    // saberlo antes de confirmar (el panel además lo cuenta aparte).
    if (tier !== undefined && tier.id !== null) {
      const currentTierId = row.store_users[0]?.price_tier_id ?? null;
      if (currentTierId !== null && currentTierId !== tier.id) {
        const currentName =
          currentTierNames.get(currentTierId) ?? `tarifa #${currentTierId}`;
        warnings.push(
          `Tenía la tarifa «${currentName}»: se reemplazará por «${tierLabel}».`,
        );
      }
    }
    if (tier !== undefined && tier.id === null) {
      const currentTierId = row.store_users[0]?.price_tier_id ?? null;
      if (currentTierId !== null) {
        const currentName =
          currentTierNames.get(currentTierId) ?? `tarifa #${currentTierId}`;
        warnings.push(`Tenía la tarifa «${currentName}»: quedará sin tarifa.`);
      }
    }

    // Cambio a persona jurídica con nombre de persona natural en la fila: el
    // servicio los vacía en silencio (`update()` fuerza '' al escribir
    // person_type JURIDICA). Se avisa porque el resultado no es literal.
    if (changes.person_type === 'JURIDICA') {
      const keepsNaturalName =
        ((changes.first_name ?? row.first_name) ?? '').trim() !== '' ||
        ((changes.last_name ?? row.last_name) ?? '').trim() !== '';
      if (keepsNaturalName) {
        warnings.push(
          'Al quedar como persona jurídica se vacían nombre y apellido; la razón social los reemplaza.',
        );
      }
    }

    warnings.push(...this.accountWarnings(row, changesDiff, batch));
    warnings.push(...this.consentWarnings(changesDiff));

    if (warnings.length > 0) {
      return { ...base, status: 'warning', message: warnings.join(' ') };
    }

    return base;
  }

  /** Consecuencias de activar o desactivar que hay que saber antes. */
  private accountWarnings(
    row: CustomerRow,
    diff: BulkCustomerFieldDiffDto[],
    batch: BatchContext,
  ): string[] {
    const account = batch.account;
    const change = diff.find((entry) => entry.field === 'state');
    if (!account || !change) return [];
    const warnings: string[] = [];
    if (change.next === 'inactive') {
      if (account.debt.has(row.id)) {
        warnings.push('Debe dinero en esta tienda: la deuda sigue pendiente.');
      }
      if (account.credit.has(row.id)) {
        warnings.push('Tiene saldo a favor: lo conserva, pero no podrá usarlo en línea.');
      }
    }
    if (account.other_store.has(row.id)) {
      warnings.push(
        // Deuda y saldo solo se miran en esta tienda; allá no se consulta.
        change.next === 'inactive'
          ? 'También es cliente de otra tienda de tu organización: el cambio vale allá también, donde puede tener deuda o saldo.'
          : 'También es cliente de otra tienda de tu organización: el cambio vale allá también.',
      );
    }
    return warnings;
  }

  /** Volver a autorizar a quien dijo que no. */
  private consentWarnings(diff: BulkCustomerFieldDiffDto[]): string[] {
    return diff.some(
      (entry) =>
        (entry.field === 'contact_consent' ||
          entry.field === 'smart_ads_consent') &&
        entry.next === 'opted_in' &&
        (entry.current === 'opted_out' || entry.current === 'mixed'),
    )
      ? ['Había dicho que no: confirma que volvió a autorizar.']
      : [];
  }

  // ===========================================================================
  // Reglas por fila
  // ===========================================================================

  /**
   * Bloqueos de una fila.
   *
   * Replica las compuertas de `CustomersService.update()` que pueden impedir la
   * escritura, para que el preview no prometa lo que el apply va a rechazar.
   * El documento NO se toca en lote, así que las reglas de NIT/DV y de
   * unicidad documental no aplican; la coherencia persona/documento SÍ, porque
   * un cambio a JURIDICA choca con una cédula ya guardada.
   */
  private detectFailure(
    row: CustomerRow,
    changes: BulkEditableCustomerChangesDto,
    batch: BatchContext,
  ): { entry: ErrorCodeEntry; message: string } | null {
    if (row.state === user_state_enum.archived) {
      return {
        entry: ErrorCodes.CUST_FIND_001,
        message: 'El cliente está archivado y no se puede editar en lote.',
      };
    }

    if (row.store_users.length === 0) {
      return {
        entry: ErrorCodes.CUST_FIND_001,
        message: 'El cliente no está vinculado a esta tienda.',
      };
    }

    if (row.user_roles.length === 0) {
      return {
        entry: ErrorCodes.CUST_VALIDATE_001,
        message:
          'No es un cliente de la tienda (parece staff o manager): el lote no edita membresías internas.',
      };
    }

    if (changes.state !== undefined) {
      if (batch.account?.staff.has(row.id)) {
        return {
          entry: ErrorCodes.CUST_VALIDATE_001,
          message:
            'También trabaja en la tienda: su acceso se activa o desactiva desde Usuarios.',
        };
      }
      if (row.state === user_state_enum.suspended) {
        return {
          entry: ErrorCodes.CUST_VALIDATE_001,
          message:
            'La organización suspendió su cuenta: solo se reactiva desde Usuarios de la organización.',
        };
      }
    }

    // QUI-1411: el nombre solo se exige si el lote lo toca. Un cliente sin
    // nombre (llegó por WhatsApp) sí se puede etiquetar o desactivar.
    if (!IDENTITY_FIELDS.some((field) => changes[field] !== undefined)) {
      return null;
    }

    const nextPersonType =
      changes.person_type !== undefined
        ? changes.person_type
        : row.person_type;

    // `assertPersonaDocumentCoherence()` de `CustomersService`: solo se evalúa
    // cuando ESTA petición toca `person_type`, igual que el update individual.
    if (
      changes.person_type === 'JURIDICA' &&
      row.document_type &&
      row.document_type !== 'NIT'
    ) {
      return {
        entry: ErrorCodes.CUST_VALIDATE_001,
        message: `person_type 'JURIDICA' requiere document_type 'NIT'; '${row.document_type}' es un tipo de documento de persona natural y no puede combinarse con persona jurídica.`,
      };
    }

    const effectiveLegalName = (
      (changes.legal_name !== undefined ? changes.legal_name : row.legal_name) ??
      ''
    ).trim();
    const effectiveFirstName = (
      (changes.first_name !== undefined ? changes.first_name : row.first_name) ??
      ''
    ).trim();
    const effectiveLastName = (
      (changes.last_name !== undefined ? changes.last_name : row.last_name) ??
      ''
    ).trim();

    if (nextPersonType === 'JURIDICA' && effectiveLegalName === '') {
      return {
        entry: ErrorCodes.CUST_VALIDATE_001,
        message:
          'Es persona jurídica y el lote no define razón social: activa «Razón social» o cambia antes el tipo de persona.',
      };
    }

    if (
      nextPersonType !== 'JURIDICA' &&
      effectiveFirstName === '' &&
      effectiveLastName === ''
    ) {
      return {
        entry: ErrorCodes.CUST_VALIDATE_001,
        message:
          'El cliente quedaría sin nombre ni apellido: una persona natural necesita al menos uno de los dos.',
      };
    }

    return null;
  }

  // ===========================================================================
  // Diff
  // ===========================================================================

  private buildDiff(
    row: CustomerRow,
    changes: BulkEditableCustomerChangesDto,
    batch: BatchContext,
  ): BulkCustomerFieldDiffDto[] {
    const { tier, tags: tagContext } = batch;
    const currentTagIds = batch.currentTags.get(row.id) ?? [];
    const membership = row.store_users[0];
    const diff: BulkCustomerFieldDiffDto[] = [];

    for (const field of BULK_CUSTOMER_SCALAR_FIELDS) {
      const next = changes[field as keyof BulkEditableCustomerChangesDto];
      if (next === undefined) {
        continue;
      }
      const current = row[field as BulkCustomerScalarField];
      if (!this.hasChanged(current, next)) {
        continue;
      }
      diff.push({ field, current: current ?? null, next });
    }

    // Tarifa: vive en `store_users`, no en `users`.
    if (tier !== undefined) {
      const current = row.store_users[0]?.price_tier_id ?? null;
      const next = tier.id;
      if (current !== next) {
        diff.push({ field: 'price_tier_id', current, next });
      }
    }

    // Etiquetas: conjunto resultante, para que el modal muestre el antes/después
    // completo y no solo «+1 etiqueta».
    if (tagContext) {
      const next = this.applyTagAction(currentTagIds, tagContext.action);
      const currentSorted = [...currentTagIds].sort((a, b) => a - b);
      const nextSorted = [...next].sort((a, b) => a - b);
      if (JSON.stringify(currentSorted) !== JSON.stringify(nextSorted)) {
        diff.push({ field: 'tags', current: currentSorted, next: nextSorted });
      }
    }

    if (changes.state !== undefined) {
      const next = nextAccountState(row, changes.state);
      if (next !== row.state) {
        diff.push({ field: 'state', current: row.state, next });
      }
    }
    if (changes.source !== undefined) {
      const current = membership?.crm_source ?? null;
      if (current !== changes.source) {
        diff.push({ field: 'source', current, next: changes.source });
      }
    }
    if (batch.owner !== undefined) {
      const current = membership?.crm_owner ?? null;
      if ((current?.id ?? null) !== (batch.owner?.id ?? null)) {
        diff.push({
          field: 'owner_user_id',
          current: personName(current),
          next: personName(batch.owner),
        });
      }
    }
    if (batch.segments) {
      // Solo los segmentos del lote: de los demás no se cambia nada.
      const { mode, items } = batch.segments;
      const manual = batch.manualSegments.get(row.id) ?? new Set<number>();
      const before = items.filter((segment) => manual.has(segment.id));
      const after = mode === BulkCustomerTagActionMode.ADD ? items : [];
      if (before.length !== after.length) {
        diff.push({
          field: 'segments',
          current: before.map((segment) => segment.name),
          next: after.map((segment) => segment.name),
        });
      }
    }
    diff.push(...this.consentDiff(membership, batch.consents));

    return diff;
  }

  /** Los tres canales de contacto se ven como un solo permiso, como en la ficha. */
  private consentDiff(
    membership: CustomerMembership | undefined,
    consents: ConsentChanges,
  ): BulkCustomerFieldDiffDto[] {
    const diff: BulkCustomerFieldDiffDto[] = [];
    if (consents.whatsapp) {
      const channels = [
        membership?.whatsapp_consent ?? 'unknown',
        membership?.sms_consent ?? 'unknown',
        membership?.email_consent ?? 'unknown',
      ];
      const current = channels.every((value) => value === channels[0])
        ? channels[0]
        : 'mixed';
      if (current !== consents.whatsapp) {
        diff.push({
          field: 'contact_consent',
          current,
          next: consents.whatsapp,
        });
      }
    }
    if (consents.ai_ads) {
      const current = membership?.ai_ads_consent ?? 'unknown';
      if (current !== consents.ai_ads) {
        diff.push({
          field: 'smart_ads_consent',
          current,
          next: consents.ai_ads,
        });
      }
    }
    return diff;
  }

  /** `null`/`undefined`/`''` son el mismo "vacío"; números como string se igualan. */
  private hasChanged(current: unknown, next: unknown): boolean {
    const a = this.toComparable(current);
    const b = this.toComparable(next);
    if (Array.isArray(a) || Array.isArray(b)) {
      return JSON.stringify(a ?? []) !== JSON.stringify(b ?? []);
    }
    return a !== b;
  }

  private toComparable(value: unknown): unknown {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'string') return value.trim();
    return value;
  }

  // ===========================================================================
  // Validaciones de lote
  // ===========================================================================

  /**
   * Un lote sin campos no es un no-op inofensivo: es una petición que no
   * significa nada y que, si se aceptara, devolvería «100 clientes editados»
   * sin haber escrito nada. Se rechaza con el código de validación de cliente.
   */
  private assertHasChanges(changes: BulkEditableCustomerChangesDto): void {
    const raw = changes as Record<string, unknown>;
    const hasScalar = BULK_CUSTOMER_SCALAR_FIELDS.some(
      (field) => raw[field] !== undefined,
    );
    if (
      hasScalar ||
      changes.price_tier_id !== undefined ||
      changes.tag_action ||
      changes.state !== undefined ||
      changes.source !== undefined ||
      changes.owner_user_id !== undefined ||
      changes.segment_action ||
      changes.consent_action?.contact ||
      changes.consent_action?.smart_ads
    ) {
      return;
    }
    throw new VendixHttpException(
      ErrorCodes.CUST_VALIDATE_001,
      'El lote no trae ningún cambio: activa al menos un campo antes de previsualizar o aplicar.',
    );
  }

  /** Todo lo que el lote necesita de la base, además de las filas. */
  private async resolveBatch(
    storeId: number,
    ids: number[],
    changes: BulkEditableCustomerChangesDto,
  ): Promise<BatchContext> {
    const tier = await this.resolvePriceTierContext(changes.price_tier_id);
    const tags = await this.resolveTagContext(changes.tag_action);
    const segments = await this.resolveSegments(changes.segment_action);
    const owner = await this.resolveOwner(changes.owner_user_id);
    return {
      tier,
      tags,
      segments,
      owner,
      consents: this.resolveConsents(changes.consent_action),
      currentTags: tags
        ? await this.loadCustomerTagIds(ids)
        : new Map<number, number[]>(),
      manualSegments: segments
        ? await this.loadManualSegments(
            ids,
            segments.items.map((segment) => segment.id),
          )
        : new Map<number, Set<number>>(),
      account:
        changes.state !== undefined
          ? await this.loadAccountContext(storeId, ids)
          : undefined,
    };
  }

  /** Los segmentos del lote deben ser de la tienda (consulta scoped). */
  private async resolveSegments(
    action: BulkEditableCustomerChangesDto['segment_action'],
  ): Promise<BatchContext['segments']> {
    if (!action) return undefined;
    // En grupo pide lo mismo que cargar clientes al segmento desde el CRM.
    if (!this.can(SEGMENTS_MANAGE_PERMISSION)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    const ids = [...new Set(action.ids)];
    const items = await this.prisma.crm_segments.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    if (items.length !== ids.length) {
      throw new VendixHttpException(
        ErrorCodes.CRM_SEGMENT_002,
        'Alguno de los segmentos del lote no existe en esta tienda.',
      );
    }
    return { mode: action.mode, items };
  }

  /** Misma regla que la ficha: solo asigna quien puede asignar en el CRM. */
  private async resolveOwner(
    ownerId: number | null | undefined,
  ): Promise<PersonRef | null | undefined> {
    if (ownerId === undefined) return undefined;
    if (!canSeeAllCrm(RequestContextService.getContext() ?? {})) {
      throw new VendixHttpException(ErrorCodes.CRM_PROFILE_001);
    }
    if (ownerId === null) return null;
    if (
      !(await isActiveStoreStaff(
        this.prisma,
        ownerId,
        CUSTOMER_OWNER_PERMISSION,
      ))
    ) {
      throw new VendixHttpException(ErrorCodes.CRM_STAFF_001);
    }
    return this.prisma.users.findFirst({
      where: { id: ownerId },
      select: { id: true, first_name: true, last_name: true },
    });
  }

  /** El DTO ya exige el origen; aquí se repite porque es una regla legal. */
  private resolveConsents(
    action: BulkEditableCustomerChangesDto['consent_action'],
  ): ConsentChanges {
    if (!action) return {};
    if (
      (action.contact === 'grant' || action.smart_ads === 'grant') &&
      !action.origin?.trim()
    ) {
      throw new VendixHttpException(
        ErrorCodes.CUST_VALIDATE_001,
        'Para registrar un permiso en grupo, indica de dónde salió la autorización.',
      );
    }
    const value = (decision: 'grant' | 'revoke'): ConsentValue =>
      decision === 'grant' ? 'opted_in' : 'opted_out';
    const changes: ConsentChanges = {};
    if (action.contact) {
      const contact = value(action.contact);
      Object.assign(changes, {
        whatsapp: contact,
        sms: contact,
        email: contact,
      });
    }
    if (action.smart_ads) changes.ai_ads = value(action.smart_ads);
    return changes;
  }

  /**
   * Resuelve la tarifa del lote.
   *
   * `storeId` NO se recibe: `price_tiers` está en la lista store-scoped de
   * `StorePrismaService`, así que el filtro por tienda es automático y una
   * tarifa de otra tienda simplemente no existe para esta consulta. Eso es
   * deliberado — nunca se resuelve una tarifa ajena.
   */
  private async resolvePriceTierContext(
    priceTierId: number | null | undefined,
  ): Promise<PriceTierContext | undefined> {
    if (priceTierId === undefined) {
      return undefined;
    }
    if (priceTierId === null) {
      // «Sin tarifa»: no hay nada que resolver, y limpiar no exige catálogo.
      return { id: null, name: null };
    }
    const tier = await this.prisma.price_tiers.findFirst({
      where: { id: priceTierId, kind: 'customer_tier', is_active: true },
      select: { id: true, name: true },
    });
    if (!tier) {
      throw new VendixHttpException(
        ErrorCodes.CUST_PRICE_TIER_001,
        'La tarifa no existe en esta tienda, no es una tarifa de cliente o está inactiva.',
      );
    }
    return { id: tier.id, name: tier.name };
  }

  /** Valida que TODAS las etiquetas del lote sean de la tienda (scoped). */
  private async resolveTagContext(
    action: BulkEditableCustomerChangesDto['tag_action'],
  ): Promise<TagContext | undefined> {
    if (!action) {
      return undefined;
    }
    const ids = [...new Set(action.ids)];
    const found = await this.prisma.crm_tags.count({
      where: { id: { in: ids } },
    });
    if (found !== ids.length) {
      throw new VendixHttpException(
        ErrorCodes.CRM_TAG_001,
        'Alguna de las etiquetas del lote no existe en esta tienda.',
      );
    }
    return {
      action: { mode: action.mode, ids },
      ids,
    };
  }

  // ===========================================================================
  // Lecturas del lote (cantidad FIJA de consultas)
  // ===========================================================================

  private loadRows(storeId: number, ids: number[]): Promise<CustomerRow[]> {
    return this.prisma.users.findMany({
      where: {
        id: { in: ids },
        // Multi-tenant: sin este filtro, un id de otra tienda entraría al lote.
        store_users: { some: { store_id: storeId } },
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        legal_name: true,
        phone: true,
        person_type: true,
        tax_regime: true,
        is_withholding_agent: true,
        ciiu_code: true,
        fiscal_responsibilities: true,
        state: true,
        email: true,
        email_verified: true,
        document_type: true,
        document_number: true,
        store_users: {
          where: { store_id: storeId },
          select: {
            price_tier_id: true,
            crm_source: true,
            crm_owner: {
              select: { id: true, first_name: true, last_name: true },
            },
            whatsapp_consent: true,
            sms_consent: true,
            email_consent: true,
            ai_ads_consent: true,
          },
        },
        user_roles: {
          where: { roles: { name: CUSTOMER_ROLE_NAME } },
          select: { id: true },
        },
      },
    }) as unknown as Promise<CustomerRow[]>;
  }

  private async loadPriceTierNames(ids: number[]): Promise<Map<number, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    const tiers = await this.prisma.price_tiers.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(tiers.map((tier) => [tier.id, tier.name]));
  }

  /** Etiquetas actuales por cliente del lote (scoped por tienda). */
  private async loadCustomerTagIds(
    ids: number[],
  ): Promise<Map<number, number[]>> {
    const assignments = await this.prisma.crm_customer_tags.findMany({
      where: { customer_id: { in: ids } },
      select: { customer_id: true, tag_id: true },
    });
    const map = new Map<number, number[]>();
    for (const assignment of assignments) {
      const list = map.get(assignment.customer_id) ?? [];
      list.push(assignment.tag_id);
      map.set(assignment.customer_id, list);
    }
    return map;
  }

  private async loadManualSegments(
    ids: number[],
    segmentIds: number[],
  ): Promise<Map<number, Set<number>>> {
    const rows = await this.prisma.crm_segment_members.findMany({
      where: { customer_id: { in: ids }, segment_id: { in: segmentIds } },
      select: { customer_id: true, segment_id: true },
    });
    const map = new Map<number, Set<number>>();
    for (const row of rows) {
      const set = map.get(row.customer_id) ?? new Set<number>();
      set.add(row.segment_id);
      map.set(row.customer_id, set);
    }
    return map;
  }

  private async loadAccountContext(
    storeId: number,
    ids: number[],
  ): Promise<AccountContext> {
    const matching = async (where: Prisma.usersWhereInput) => {
      const rows = await this.prisma.users.findMany({
        where: {
          AND: [
            { id: { in: ids } },
            { store_users: { some: { store_id: storeId } } },
            where,
          ],
        },
        select: { id: true },
      });
      return new Set<number>(rows.map((row: { id: number }) => row.id));
    };
    const surplus = await this.customersWithSurplus(storeId, ids);
    const [staff, other_store, debt, credit] = await Promise.all([
      matching({
        user_roles: { some: { roles: { name: { not: CUSTOMER_ROLE_NAME } } } },
      }),
      matching({ store_users: { some: { store_id: { not: storeId } } } }),
      matching(debtWhere(storeId)),
      matching(creditWhere(storeId, surplus)),
    ]);
    return { staff, other_store, debt, credit };
  }

  /**
   * Clientes con un sobrante de pago en línea «Por conciliar» (QUI-1360): la
   * misma regla con la que Cartera deja devolverlo o abonarlo.
   */
  private async customersWithSurplus(
    storeId: number,
    ids?: number[],
  ): Promise<number[]> {
    const payments = await this.prisma.payments.findMany({
      where: {
        state: { in: [...HELD_PAYMENT_STATES] },
        gateway_response: { path: ['reconciliation_required'], equals: true },
        orders: {
          store_id: storeId,
          payment_form: '2',
          customer_id: ids ? { in: ids } : { not: null },
        },
      },
      select: {
        id: true,
        state: true,
        amount: true,
        gateway_response: true,
        orders: { select: { customer_id: true, payment_form: true } },
        refunds: { select: RETURNED_PAYMENT_REFUND_SELECT },
      },
    });
    const customers = new Set<number>();
    for (const payment of payments) {
      const customerId = payment.orders.customer_id;
      if (
        customerId !== null &&
        customerPendingSurplus(payment) > 0 &&
        !paymentFullyReturned(payment, payment.refunds)
      ) {
        customers.add(customerId);
      }
    }
    return [...customers];
  }

  // ===========================================================================
  // Escrituras auxiliares
  // ===========================================================================

  /**
   * QUI-1411 — estado, canal, responsable, segmentos y permisos, dentro de la
   * transacción del cliente. `diff` manda: lo que no cambia no se escribe.
   */
  private async writeStoreChanges(
    tx: Prisma.TransactionClient,
    storeId: number,
    row: CustomerRow,
    changes: BulkEditableCustomerChangesDto,
    batch: BatchContext,
    diff: BulkCustomerFieldDiffDto[],
  ): Promise<void> {
    const changed = new Map(diff.map((entry) => [entry.field, entry]));

    const state = changed.get('state');
    if (state) {
      // Con el estado leído: si alguien lo cambió entre tanto, no se pisa.
      const { count } = await tx.users.updateMany({
        where: { id: row.id, state: row.state as user_state_enum },
        data: {
          state: state.next as user_state_enum,
          updated_at: new Date(),
        },
      });
      if (count === 0) {
        throw new VendixHttpException(
          ErrorCodes.CUST_VALIDATE_001,
          'Su estado cambió mientras aplicabas: vuelve a revisarlo.',
        );
      }
    }

    const membership: Prisma.store_usersUncheckedUpdateManyInput = {};
    if (changed.has('source')) membership.crm_source = changes.source;
    if (changed.has('owner_user_id')) {
      membership.crm_owner_user_id = batch.owner?.id ?? null;
    }
    if (Object.keys(membership).length > 0) {
      await tx.store_users.updateMany({
        where: { store_id: storeId, user_id: row.id },
        data: membership,
      });
    }

    if (batch.segments && changed.has('segments')) {
      await this.segmentMembers.changeInTransaction(
        tx,
        batch.segments.mode === BulkCustomerTagActionMode.ADD
          ? 'added'
          : 'removed',
        row.id,
        batch.segments.items,
      );
    }

    if (changed.has('contact_consent') || changed.has('smart_ads_consent')) {
      await recordConsentChanges(tx, {
        store_id: storeId,
        customer_id: row.id,
        changes: batch.consents,
        source: 'bulk_edit',
        actor_user_id: RequestContextService.getContext()?.user_id ?? null,
        note: changes.consent_action?.origin?.trim() || null,
      });
    }
  }

  private async auditChanges(
    storeId: number,
    customerId: number,
    changes: BulkEditableCustomerChangesDto,
    diff: BulkCustomerFieldDiffDto[],
  ): Promise<void> {
    const audited = diff.filter((entry) => AUDITED_FIELDS.includes(entry.field));
    if (audited.length === 0) return;
    await this.audit.log({
      userId: RequestContextService.getContext()?.user_id,
      storeId,
      action: 'UPDATE',
      resource: 'customer_crm_profile',
      resourceId: customerId,
      oldValues: Object.fromEntries(audited.map((e) => [e.field, e.current])),
      newValues: Object.fromEntries(audited.map((e) => [e.field, e.next])),
      metadata: {
        reason: 'customers_bulk_edit',
        ...(changes.consent_action?.origin && {
          consent_origin: changes.consent_action.origin,
        }),
      },
    });
  }

  /**
   * Reemplaza el conjunto de etiquetas del cliente, igual que
   * `CustomerCrmService.setTags()` pero sin acoplar el módulo (el CRM importa
   * `CustomersModule`, así que inyectarlo aquí sería un ciclo).
   */
  private async replaceCustomerTags(
    storeId: number,
    customerId: number,
    tagIds: number[],
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    await db.crm_customer_tags.deleteMany({
      where: { customer_id: customerId, tag_id: { notIn: tagIds } },
    });
    if (tagIds.length === 0) {
      return;
    }
    await db.crm_customer_tags.createMany({
      data: tagIds.map((tagId) => ({
        store_id: storeId,
        customer_id: customerId,
        tag_id: tagId,
      })),
      skipDuplicates: true,
    });
  }

  // ===========================================================================
  // Payload
  // ===========================================================================

  /**
   * `UpdateCustomerDto` efectivo de una fila.
   *
   * Incluye SIEMPRE `first_name`/`last_name` (ver el docblock de la clase) y
   * solo los campos que el operador activó. `price_tier_id` viaja únicamente si
   * el lote lo pidió: `undefined` significa "no tocar la tarifa".
   */
  private buildUpdatePayload(
    row: CustomerRow,
    changes: BulkEditableCustomerChangesDto,
    tier: PriceTierContext | undefined,
  ): UpdateCustomerDto {
    // `null` explícito = el operador vació el campo: se manda `''` para que el
    // borrado ocurra de verdad. Con `??` el valor anterior volvía a colarse y el
    // preview anunciaba un cambio que el update revertía en silencio.
    const payload: UpdateCustomerDto = {
      first_name:
        changes.first_name === null
          ? ''
          : (changes.first_name ?? row.first_name ?? ''),
      last_name:
        changes.last_name === null
          ? ''
          : (changes.last_name ?? row.last_name ?? ''),
    };

    if (changes.legal_name !== undefined) {
      payload.legal_name = changes.legal_name;
    }
    if (changes.phone !== undefined) {
      payload.phone = changes.phone;
    }
    if (changes.person_type !== undefined) {
      payload.person_type = changes.person_type;
    }
    if (changes.tax_regime !== undefined) {
      payload.tax_regime = changes.tax_regime;
    }
    if (changes.is_withholding_agent !== undefined) {
      payload.is_withholding_agent = changes.is_withholding_agent;
    }
    if (changes.ciiu_code !== undefined) {
      payload.ciiu_code = changes.ciiu_code;
    }
    if (changes.fiscal_responsibilities !== undefined) {
      payload.fiscal_responsibilities = changes.fiscal_responsibilities;
    }
    if (tier !== undefined) {
      payload.price_tier_id = tier.id;
    }

    return payload;
  }

  // ===========================================================================
  // Filtros y listado
  // ===========================================================================

  /**
   * `where` único para el listado y para "seleccionar los N del filtro".
   *
   * Los segmentos llegan ya resueltos como `customer_ids`: el motor de reglas
   * del CRM lo usa el controlador con la MISMA evaluación que el listado
   * individual, así que nunca discrepan sobre quién está en un segmento.
   */
  private async buildFilterWhere(
    storeId: number,
    filters: BulkCustomerFilters,
  ): Promise<Prisma.usersWhereInput> {
    this.assertCanFilterByBalance(filters);
    const resolved: ResolvedFilterRanges = {
      spent: await this.resolveSpent(storeId, filters),
      ...(filters.has_credit !== undefined && {
        surplus_customers: await this.customersWithSurplus(storeId),
      }),
    };
    const {
      created_from,
      created_to,
      last_purchase_from,
      last_purchase_to,
    } = filters;
    if (created_from || created_to || last_purchase_from || last_purchase_to) {
      // Días de la tienda, con el último completo.
      const tz = await resolveStoreTimezoneOrDefault(this.prisma, storeId);
      resolved.created = localInstantFilter(created_from, created_to, tz);
      resolved.last_purchase = localInstantFilter(
        last_purchase_from,
        last_purchase_to,
        tz,
      );
    }
    return { AND: bulkCustomerFilterWhere(storeId, filters, resolved) };
  }

  /** Quién debe o tiene saldo solo lo filtra quien puede ver esos módulos. */
  private assertCanFilterByBalance(filters: BulkCustomerFilters): void {
    if (
      (filters.has_debt !== undefined &&
        !this.can(RECEIVABLE_READ_PERMISSION)) ||
      (filters.has_credit !== undefined && !this.can(WALLET_READ_PERMISSION))
    ) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
  }

  private can(permission: string): boolean {
    const context = RequestContextService.getContext();
    return (
      !!context?.is_super_admin ||
      !!context?.is_owner ||
      !!context?.permissions?.includes(permission)
    );
  }

  /**
   * Clientes por monto comprado. Quien nunca compró lleva $0, así que sin
   * mínimo se excluye a los que se pasan del máximo en vez de listar al resto.
   */
  private async resolveSpent(
    storeId: number,
    { spent_min: min, spent_max: max }: BulkCustomerFilters,
  ): Promise<ResolvedFilterRanges['spent']> {
    if (!min && max === undefined) return undefined;
    const sum = min
      ? { gte: min, ...(max !== undefined && { lte: max }) }
      : { gt: max };
    const groups = await this.prisma.orders.groupBy({
      by: ['customer_id'],
      where: { ...purchaseWhere(storeId), customer_id: { not: null } },
      having: { grand_total: { _sum: sum } },
    });
    const ids = groups
      .map((group: { customer_id: number | null }) => group.customer_id)
      .filter((id: number | null): id is number => id !== null);
    return min ? { in: ids } : { notIn: ids };
  }

  /** Listas de la tienda para los filtros y los cambios del panel. */
  async options(storeId: number): Promise<BulkCustomerOptionsDto> {
    const canAssign = canSeeAllCrm(RequestContextService.getContext() ?? {});
    const [places, segments, tags, staff] = await Promise.all([
      // Sin scope porque también cuentan las direcciones sin tienda; la tienda
      // va explícita, por la dirección y por el cliente.
      this.prisma.withoutScope().addresses.groupBy({
        by: ['city', 'state_province'],
        where: {
          type: { in: [...LIST_ADDRESS_TYPES] },
          ...storeAddressWhere(storeId),
          users: { AND: bulkCustomerFilterWhere(storeId, {}) },
        },
        orderBy: { city: 'asc' },
        take: MAX_PLACE_OPTIONS,
      }),
      this.prisma.crm_segments.findMany({
        select: { id: true, name: true, is_dynamic: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.crm_tags.findMany({
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      canAssign
        ? this.prisma.store_users.findMany({
            where: {
              store_id: storeId,
              user: activeStoreStaffUserWhere(CUSTOMER_OWNER_PERMISSION),
            },
            select: {
              user: { select: { id: true, first_name: true, last_name: true } },
            },
            orderBy: [{ user: { first_name: 'asc' } }, { user_id: 'asc' }],
            take: MAX_STAFF_OPTIONS,
          })
        : Promise.resolve([]),
    ]);
    return {
      cities: distinctNames(places.map((place) => place.city)),
      state_provinces: distinctNames(
        places.map((place) => place.state_province),
      ),
      segments,
      tags,
      staff: staff.map(({ user }) => ({
        id: user.id,
        name: personName(user) ?? 'Sin nombre',
      })),
      can_assign_owner: canAssign,
      can_manage_segments: this.can(SEGMENTS_MANAGE_PERMISSION),
      can_filter_debt: this.can(RECEIVABLE_READ_PERMISSION),
      can_filter_credit: this.can(WALLET_READ_PERMISSION),
    };
  }

  private toListRow(row: Record<string, any>): BulkCustomerListRowDto {
    const membership = (row.store_users ?? [])[0];
    const addresses: any[] = row.addresses ?? [];
    const billing =
      addresses.find((address) => address.type === 'billing') ??
      addresses.find((address) => address.is_primary) ??
      addresses[0];

    return {
      id: row.id,
      first_name: row.first_name ?? '',
      last_name: row.last_name ?? '',
      legal_name: row.legal_name ?? null,
      document_type: row.document_type ?? null,
      document_number: row.document_number ?? null,
      email: row.email ?? null,
      phone: row.phone ?? null,
      person_type: row.person_type ?? null,
      state: String(row.state),
      price_tier_id: membership?.price_tier_id ?? null,
      price_tier_name: membership?.price_tier?.name ?? null,
      city: billing?.city ?? null,
      state_province: billing?.state_province ?? null,
      created_at: row.created_at ?? null,
    };
  }

  // ===========================================================================
  // Utilidades
  // ===========================================================================

  private dedupeIds(ids: number[]): number[] {
    return [...new Set(ids)];
  }

  /** Nombre visible: razón social para jurídicas, nombre + apellido para el resto. */
  private displayName(row: CustomerRow): string {
    const legalName = (row.legal_name ?? '').trim();
    if (row.person_type === 'JURIDICA' && legalName) {
      return legalName;
    }
    const natural = `${row.first_name ?? ''} ${row.last_name ?? ''}`.trim();
    return natural || customerVisibleName(row);
  }

  /** Conjunto de etiquetas resultante de la acción (idempotente por fila). */
  private applyTagAction(
    currentIds: number[],
    action: TagContext['action'],
  ): number[] {
    const current = new Set(currentIds);
    for (const id of action.ids) {
      if (action.mode === BulkCustomerTagActionMode.ADD) {
        current.add(id);
      } else {
        current.delete(id);
      }
    }
    return [...current];
  }

  /** Extrae `error_code` + mensaje de la excepción de una fila. */
  private extractErrorInfo(error: unknown): {
    code?: string;
    message: string;
  } {
    if (error instanceof VendixHttpException) {
      const response = error.getResponse() as { message?: string } | string;
      const message =
        typeof response === 'string'
          ? response
          : (response?.message ?? error.message);
      return { code: error.errorCode, message };
    }
    if (error instanceof HttpException) {
      const response = error.getResponse() as
        | { message?: unknown; error_code?: string }
        | string;
      if (typeof response === 'string') {
        return { message: response };
      }
      const raw = response?.message;
      const message = Array.isArray(raw)
        ? raw.join('; ')
        : typeof raw === 'string'
          ? raw
          : error.message;
      return {
        ...(response?.error_code && { code: response.error_code }),
        message,
      };
    }
    if (error instanceof Error) {
      return { message: error.message };
    }
    return { message: 'Error desconocido al actualizar el cliente' };
  }
}

/** Acción de etiquetas ya validada y deduplicada. */
interface TagContext {
  action: { mode: BulkCustomerTagActionMode; ids: number[] };
  ids: number[];
}

/**
 * Activar devuelve la cuenta a como estaba: quien nunca confirmó su correo
 * vuelve a «por confirmar» y conserva la opción de reclamar su cuenta en la
 * tienda en línea. Activar a quien ya puede usarla no cambia nada.
 */
function nextAccountState(
  row: Pick<CustomerRow, 'state' | 'email_verified'>,
  wanted: 'active' | 'inactive',
): string {
  if (wanted === 'inactive') return user_state_enum.inactive;
  if (row.state !== user_state_enum.inactive) return row.state;
  return row.email_verified
    ? user_state_enum.active
    : user_state_enum.pending_verification;
}

function personName(person: PersonRef | null | undefined): string | null {
  if (!person) return null;
  return (
    `${person.first_name ?? ''} ${person.last_name ?? ''}`.trim() || 'Sin nombre'
  );
}

/** Sin vacíos ni repetidos por mayúsculas, en orden alfabético. */
function distinctNames(values: Array<string | null>): string[] {
  const byKey = new Map<string, string>();
  for (const value of values) {
    const name = value?.trim();
    if (name && !byKey.has(name.toLowerCase())) {
      byKey.set(name.toLowerCase(), name);
    }
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b, 'es'));
}

/** Etiqueta legible de la tarifa destino, para los mensajes del preview. */
function tierContextLabel(tier: PriceTierContext | undefined): string {
  if (tier === undefined) {
    return '';
  }
  if (tier.id === null) {
    return 'Sin tarifa';
  }
  return tier.name ?? `tarifa #${tier.id}`;
}
