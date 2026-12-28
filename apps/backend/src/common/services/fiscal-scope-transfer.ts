import {
  Prisma,
  type dian_configuration_type_enum,
  type fiscal_document_type_enum,
} from '@prisma/client';

import {
  readOwnerIdentityNit,
  resolveIdentityNitWithDv,
  tryResolveTenantFiscalIdentity,
} from '../helpers/fiscal-identity.helper';
import {
  buildTenantFiscalColumns,
  mergeFiscalData,
} from '../helpers/organization-fiscal-columns.helper';
import { isPlatformNit } from '../../domains/store/invoicing/dian-config/platform-nit.util';
import {
  FISCAL_DOCUMENT_TYPES,
  requirementsFor,
  requiresAuthorizedRange,
} from '../../domains/store/invoicing/fiscal-document-requirements';
import { normalizeIssuerNit as normalizeNullableNit } from '../../domains/store/invoicing/utils/cross-tenant-numbering-guard.util';
import {
  lockResolutionRow,
  lockResolutionSeries,
} from '../../domains/store/invoicing/utils/resolution-selection.util';
import { lockSameIssuerNumberingPrefixes } from '../../domains/store/invoicing/utils/same-issuer-numbering.util';
import {
  FiscalScopeBlockerCode,
  FiscalScopeBlockerCodes,
} from '../errors';

/**
 * QUI-1451 · Traslado de lo ya habilitado al pasar de «por tienda» a «una sola
 * empresa» (fiscal_scope STORE → ORGANIZATION).
 *
 * - La configuración DIAN (certificado, software y habilitación) se COPIA a la
 *   organización: la de la tienda queda como está, con sus facturas anteriores.
 * - La numeración se TRASLADA: es la misma fila con otra entidad. El consecutivo,
 *   los números reservados y los reciclados no se tocan, y sigue siendo de su tienda.
 * - Las facturas emitidas y su contabilidad no se mueven.
 *
 * Todo corre en la transacción de `FiscalScopeMigrationService.applyChange`.
 */

export interface FiscalScopeTransferOptions {
  /** Tienda cuya configuración queda como principal. */
  principal_store_id?: number | null;
  /** NIT confirmado cuando el de la organización y el de la tienda difieren. */
  nit?: string | null;
}

type ConfigurationType = dian_configuration_type_enum;
type DocumentType = fiscal_document_type_enum;

export interface FiscalScopeBlocker {
  code: FiscalScopeBlockerCode;
  message: string;
  details?: any;
}

/** Lo que ve la persona: sin ids internos de documentos ni secretos. */
export interface FiscalScopeTransferSummary {
  nit: string | null;
  /** NIT entre los que se elige cuando no coinciden. */
  nit_options: Array<{ nit: string; label: string }>;
  principal_store_id: number | null;
  principal_options: Array<{
    store_id: number;
    store_name: string;
    enabled_documents: string[];
    certificate_expiry: Date | null;
  }>;
  changes: string[];
  conserved: string[];
  missing: Array<{ message: string; link: string | null }>;
  numberings: Array<{
    store_name: string;
    document: string;
    prefix: string;
    last_number: number | null;
  }>;
  certificate_expiry: Date | null;
}

interface StoreRow {
  id: number;
  name: string;
  is_active: boolean | null;
  tax_id: string | null;
  legal_name: string | null;
  ciiu_code: string | null;
  store_settings: { settings: unknown } | null;
  addresses?: any[];
}

interface ResolutionRow {
  id: number;
  accounting_entity_id: number;
  store_id: number | null;
  document_type: DocumentType;
  prefix: string;
  range_from: number;
  range_to: number;
  current_number: number;
  valid_to: Date;
  is_active: boolean;
  is_test_numbering: boolean;
  archived_at: Date | null;
}

interface StoreIssuer {
  store: StoreRow;
  entity_id: number | null;
  nit: string;
  is_platform_nit: boolean;
  configs: any[];
  resolutions: ResolutionRow[];
  invoices_today: boolean;
}

export interface FiscalScopeTransferPlan {
  organization_id: number;
  nit: string | null;
  organization: any;
  principal: StoreIssuer | null;
  /** Tiendas del mismo NIT cuya numeración pasa a la organización. */
  sources: StoreIssuer[];
  configs_to_copy: any[];
  resolutions_to_move: Array<{ row: ResolutionRow; store_id: number }>;
  /** Tienda cuyo plan de cuentas se copia: la organización no tiene ninguno. */
  chart_source: { entity_id: number; store_id: number } | null;
  fiscal_data: Record<string, unknown> | null;
  blockers: FiscalScopeBlocker[];
  warnings: string[];
  summary: FiscalScopeTransferSummary;
}

const CONFIGURATION_LABEL: Record<ConfigurationType, string> = {
  invoicing: 'facturación electrónica',
  support_document: 'documento soporte',
  payroll: 'nómina electrónica',
  equivalent_document: 'documento equivalente POS',
};
const normalizeIssuerNit = (value: string | null | undefined): string =>
  normalizeNullableNit(value) ?? '';

const TRANSFERABLE_STATUSES = ['enabled', 'test_set_passed'];
const CERTIFICATE_WARNING_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Una rechazada se reenvía hasta 48 h después; un día más por la zona horaria. */
const RESEND_WINDOW_MS = 3 * DAY_MS;

const LINKS = {
  organization_identity: '/admin/fiscal/identity',
  organization_dian: '/admin/invoicing/dian-config',
  organization_invoices: '/admin/invoicing/invoices',
  organization_numbering: '/admin/invoicing/resolutions',
  organization_chart: '/admin/accounting/chart-of-accounts',
  organization_purchases: '/admin/purchase-orders',
};

export const OPEN_SUPPLIER_ADVANCES_NOTICE =
  'Revisar los anticipos a proveedores que todavía no se han cruzado con su compra. Al recibir la mercancía se descuentan solos de lo que le debes al proveedor, aunque los hayas pagado antes del cambio. Si una compra ya no va a llegar, registra la devolución del dinero con tu contador.';

/** ¿Hay compras pagadas por adelantado que aún no se cruzan con su recepción? */
export async function hasOpenSupplierAdvances(
  client: any,
  organization_id: number,
): Promise<boolean> {
  const total = async (source_type: string): Promise<number> => {
    const { _sum } = await client.accounting_entries.aggregate({
      where: { organization_id, status: 'posted', source_type },
      _sum: { total_debit: true },
    });
    return Math.round(Number(_sum.total_debit ?? 0) * 100);
  };
  const paid = await total('purchase_order.advance_payment');
  return paid > 0 && paid > (await total('purchase_order.advance_reclass'));
}

const isLive = (config: any): boolean =>
  config.enablement_status === 'enabled' && config.environment === 'production';

const isTransferable = (config: any): boolean =>
  TRANSFERABLE_STATUSES.includes(config.enablement_status);

/** Numeración autorizada que una tienda puede gastar hoy. */
const isUsable = (row: ResolutionRow, now: Date): boolean =>
  row.is_active &&
  row.archived_at == null &&
  !row.is_test_numbering &&
  new Date(row.valid_to).getTime() >= now.getTime() &&
  row.current_number < row.range_to;

const fiscalDataOf = (settings: unknown): Record<string, unknown> => {
  const data = (settings as { fiscal_data?: unknown } | null | undefined)
    ?.fiscal_data;
  return data && typeof data === 'object'
    ? { ...(data as Record<string, unknown>) }
    : {};
};

const list = (names: string[]): string =>
  names.length <= 1
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;

const quoted = (issuers: StoreIssuer[]): string =>
  list(issuers.map((i) => `«${i.store.name}»`));

/** Lee todo y decide qué se traslada. No escribe nada. */
export async function planFiscalScopeTransfer(
  client: any,
  organization_id: number,
  options: FiscalScopeTransferOptions = {},
  now: Date = new Date(),
): Promise<FiscalScopeTransferPlan> {
  const billing_address = {
    where: { type: 'billing' as const, user_id: null },
    orderBy: [{ is_primary: 'desc' as const }, { id: 'asc' as const }],
    take: 1,
  };
  const [organization, stores, entities, configs, resolutions, identity] =
    await Promise.all([
      client.organizations.findUnique({
        where: { id: organization_id },
        include: {
          organization_settings: { select: { settings: true } },
          addresses: billing_address,
        },
      }),
      client.stores.findMany({
        where: { organization_id },
        select: {
          id: true,
          name: true,
          is_active: true,
          tax_id: true,
          legal_name: true,
          ciiu_code: true,
          store_settings: { select: { settings: true } },
          addresses: billing_address,
        },
        orderBy: { id: 'asc' },
      }) as Promise<StoreRow[]>,
      client.accounting_entities.findMany({
        where: { organization_id },
        select: { id: true, store_id: true, scope: true, fiscal_scope: true },
      }) as Promise<
        Array<{
          id: number;
          store_id: number | null;
          scope: string;
          fiscal_scope: string;
        }>
      >,
      client.dian_configurations.findMany({
        where: { organization_id },
        orderBy: { id: 'asc' },
      }) as Promise<any[]>,
      client.invoice_resolutions.findMany({
        where: { organization_id },
        select: {
          id: true,
          accounting_entity_id: true,
          store_id: true,
          document_type: true,
          prefix: true,
          range_from: true,
          range_to: true,
          current_number: true,
          valid_to: true,
          is_active: true,
          is_test_numbering: true,
          archived_at: true,
        },
        orderBy: { id: 'asc' },
      }) as Promise<ResolutionRow[]>,
      readOwnerIdentityNit(client, { organization_id, store_id: null }),
    ]);

  const organization_entity = entities.find(
    (e) =>
      e.store_id == null &&
      e.scope === 'ORGANIZATION' &&
      e.fiscal_scope === 'ORGANIZATION',
  );
  const organization_configs = configs.filter((c) => c.store_id == null);

  const platform_nits = new Map<string, boolean>();
  const isPlatform = async (nit: string): Promise<boolean> => {
    if (!nit) return false;
    if (!platform_nits.has(nit)) {
      platform_nits.set(
        nit,
        await isPlatformNit({ withoutScope: () => client } as any, nit),
      );
    }
    return platform_nits.get(nit)!;
  };

  const issuers: StoreIssuer[] = [];
  for (const store of stores) {
    const own_configs = configs.filter((c) => c.store_id === store.id);
    const entity = entities.find(
      (e) => e.store_id === store.id && e.fiscal_scope === 'STORE',
    );
    // El NIT con el que de verdad factura: el de su configuración habilitada.
    const by_priority = [
      own_configs.find((c) => isLive(c) && c.configuration_type === 'invoicing'),
      own_configs.find(isLive),
      own_configs.find(isTransferable),
    ].find(Boolean);
    const nit = normalizeIssuerNit(
      by_priority?.nit ||
        resolveIdentityNitWithDv(
          fiscalDataOf(store.store_settings?.settings),
          store,
        ).nit ||
        own_configs[0]?.nit,
    );
    issuers.push({
      store,
      entity_id: entity?.id ?? null,
      nit,
      is_platform_nit: await isPlatform(nit),
      configs: own_configs,
      resolutions: entity
        ? resolutions.filter((r) => r.accounting_entity_id === entity.id)
        : [],
      invoices_today: store.is_active !== false && own_configs.some(isLive),
    });
  }

  const blockers: FiscalScopeBlocker[] = [];
  const warnings: string[] = [];
  const active = issuers.filter((i) => i.store.is_active !== false);

  // ── ¿Con qué NIT queda la organización? ────────────────────────────────────
  const live_organization_config = organization_configs.find(isLive);
  const organization_nit = normalizeIssuerNit(
    live_organization_config?.nit || identity.nit,
  );
  const enabled_nits = [
    ...new Set(
      active
        .filter((i) => i.nit && !i.is_platform_nit && i.configs.some(isTransferable))
        .map((i) => i.nit),
    ),
  ];
  const nit_options = [...new Set([organization_nit, ...enabled_nits])]
    .filter(Boolean)
    .map((nit) => {
      const names = active.filter((i) => i.nit === nit);
      const from = [
        ...(nit === organization_nit ? ['la organización'] : []),
        ...names.map((i) => `la tienda «${i.store.name}»`),
      ];
      return { nit, label: `El de ${list(from)}` };
    });
  const requested_nit = normalizeIssuerNit(options.nit);
  let nit: string | null = null;
  if (requested_nit && nit_options.some((o) => o.nit === requested_nit)) {
    nit = requested_nit;
  } else if (enabled_nits.length === 0) {
    const store_nits = [
      ...new Set(
        active.filter((i) => i.nit && !i.is_platform_nit).map((i) => i.nit),
      ),
    ];
    nit = organization_nit || (store_nits.length === 1 ? store_nits[0] : null);
  } else if (!organization_nit && enabled_nits.length === 1) {
    nit = enabled_nits[0];
  } else if (enabled_nits.length === 1 && enabled_nits[0] === organization_nit) {
    nit = organization_nit;
  } else if (organization_nit && enabled_nits.includes(organization_nit)) {
    nit = organization_nit;
  } else {
    nit = enabled_nits.length === 1 ? enabled_nits[0] : null;
    blockers.push({
      code: FiscalScopeBlockerCodes.NIT_CONFIRMATION_REQUIRED,
      message: organization_nit
        ? 'El NIT de la organización no es el mismo con el que ya factura tu tienda. Elige cuál es el correcto.'
        : 'Tus tiendas facturan con NIT distintos. Elige con cuál queda la organización.',
      details: {
        nit_options,
        action: 'choose_nit',
        remediation_link: LINKS.organization_identity,
      },
    });
  }

  const sources = issuers.filter(
    (i) => nit && i.nit === nit && !i.is_platform_nit && i.entity_id != null,
  );
  const outsiders = active.filter(
    (i) => i.nit && (i.nit !== nit || i.is_platform_nit),
  );

  // ── Tiendas con otro NIT: nunca se mezclan ni se dejan sin facturar ────────
  const demo_live = outsiders.filter((i) => i.is_platform_nit && i.invoices_today);
  const other_live = nit
    ? outsiders.filter((i) => !i.is_platform_nit && i.invoices_today)
    : [];
  if (other_live.length > 0) {
    blockers.push({
      code: FiscalScopeBlockerCodes.DIFFERENT_NIT_STORES,
      message:
        `${quoted(other_live)} factura con otro NIT y dejaría de facturar con este cambio. ` +
        'Si es otra empresa, muévela a su propia organización o deja el modo «cada tienda con su NIT». ' +
        'Si el NIT está mal escrito, corrígelo en la configuración fiscal de esa tienda.',
      details: {
        store_names: other_live.map((i) => i.store.name),
        remediation_link: '/admin/stores',
      },
    });
  }
  if (demo_live.length > 0) {
    blockers.push({
      code: FiscalScopeBlockerCodes.DIFFERENT_NIT_STORES,
      message:
        `${quoted(demo_live)} es una tienda de demostración que factura con el NIT de Vendix y no puede pasar a tu empresa. ` +
        'Desactívala antes de cambiar de modo.',
      details: {
        store_names: demo_live.map((i) => i.store.name),
        remediation_link: '/admin/stores',
      },
    });
  }

  // ── Configuración principal ────────────────────────────────────────────────
  const ofNit = (config: any) => normalizeIssuerNit(config.nit) === nit;
  const transferable = (issuer: StoreIssuer) =>
    issuer.configs.filter((c) => isTransferable(c) && ofNit(c));
  const withInvoicing = sources.filter(
    (i) =>
      i.store.is_active !== false &&
      transferable(i).some((c) => c.configuration_type === 'invoicing'),
  );
  const candidates =
    withInvoicing.length > 0
      ? withInvoicing
      : sources.filter((i) => transferable(i).length > 0);
  const organization_ready = organization_configs.some(
    (c) => isLive(c) && c.configuration_type === 'invoicing' && ofNit(c),
  );
  const requested_principal = candidates.find(
    (i) => i.store.id === options.principal_store_id,
  );
  if (candidates.length > 1 && !requested_principal && !organization_ready) {
    blockers.push({
      code: FiscalScopeBlockerCodes.PRINCIPAL_STORE_REQUIRED,
      message:
        `${quoted(candidates)} ya están habilitadas con el mismo NIT. ` +
        'Elige cuál configuración queda como principal; la numeración de todas se conserva.',
      details: { action: 'choose_principal_store' },
    });
  }
  const principal = requested_principal ?? candidates[0] ?? null;

  // ── Qué habilitaciones se copian ───────────────────────────────────────────
  const configs_to_copy: any[] = [];
  const by_preference = [
    ...(principal ? [principal] : []),
    ...sources.filter((i) => i !== principal),
  ];
  const types = Object.keys(CONFIGURATION_LABEL) as ConfigurationType[];
  const missing: FiscalScopeTransferSummary['missing'] = [];
  const conserved_types: string[] = [];
  /** Con las pruebas aprobadas, pero todavía sin activar. */
  const tested_types: string[] = [];
  for (const type of types) {
    const current = organization_configs.find(
      (c) => c.configuration_type === type && ofNit(c),
    );
    if (current && isLive(current)) {
      conserved_types.push(CONFIGURATION_LABEL[type]);
      continue;
    }
    const options_of_type = by_preference
      .flatMap(transferable)
      .filter((c) => c.configuration_type === type);
    const chosen = options_of_type.find(isLive) ?? options_of_type[0];
    if (chosen) {
      configs_to_copy.push(chosen);
      (isLive(chosen) ? conserved_types : tested_types).push(
        CONFIGURATION_LABEL[type],
      );
      if (!isLive(chosen)) {
        missing.push({
          message: `Activar ${CONFIGURATION_LABEL[type]} en la organización: las pruebas ya están aprobadas.`,
          link: LINKS.organization_dian,
        });
      }
    } else if (by_preference.some((i) => i.configs.some((c) => c.configuration_type === type))) {
      missing.push({
        message: `Terminar la habilitación de ${CONFIGURATION_LABEL[type]} en la organización: ninguna tienda la completó.`,
        link: LINKS.organization_dian,
      });
    }
  }

  // Las tiendas pasan a emitir con el software de la configuración que se copia.
  const main_software =
    configs_to_copy.find((c) => c.configuration_type === 'invoicing') ??
    organization_configs.find(
      (c) => isLive(c) && c.configuration_type === 'invoicing' && ofNit(c),
    );
  const other_software = main_software?.software_id
    ? active.filter(
        (i) =>
          sources.includes(i) &&
          i.configs.some(
            (c) =>
              c.configuration_type === 'invoicing' &&
              isLive(c) &&
              c.software_id &&
              c.software_id !== main_software.software_id,
          ),
      )
    : [];
  if (other_software.length > 0) {
    const plural = other_software.length > 1;
    warnings.push(
      `${quoted(other_software)} ${plural ? 'facturan' : 'factura'} hoy con otro software ante la DIAN y ${plural ? 'pasan' : 'pasa'} a usar el de la configuración principal. Antes del cambio, revisa en el portal de la DIAN que ${plural ? 'sus prefijos estén asociados' : 'su prefijo esté asociado'} a ese software.`,
    );
  }

  // ── Numeración ─────────────────────────────────────────────────────────────
  const resolutions_to_move: FiscalScopeTransferPlan['resolutions_to_move'] = [];
  const taken = new Map<string, ResolutionRow>();
  const keyOf = (r: ResolutionRow) => `${r.document_type}|${r.prefix}`;
  for (const row of resolutions) {
    if (organization_entity && row.accounting_entity_id === organization_entity.id) {
      taken.set(keyOf(row), row);
    }
  }
  const candidates_to_move = by_preference
    .flatMap((issuer) =>
      issuer.resolutions.map((row) => ({
        row,
        store_id: row.store_id ?? issuer.store.id,
      })),
    )
    // Con el mismo prefijo gana la que se está usando; una vieja queda como historial.
    .sort((a, b) => Number(isUsable(b.row, now)) - Number(isUsable(a.row, now)));
  const collisions: ResolutionRow[] = [];
  /** Chocan con una de la organización que ya no se usa, pero ocupa el prefijo. */
  const used_before: typeof candidates_to_move = [];
  const reopened: number[] = [];
  for (const item of candidates_to_move) {
    const key = keyOf(item.row);
    if (!taken.has(key)) {
      taken.set(key, item.row);
      resolutions_to_move.push(item);
      continue;
    }
    if (!isUsable(item.row, now)) continue;
    if (requiresAuthorizedRange(item.row.document_type)) {
      if (isUsable(taken.get(key)!, now)) collisions.push(item.row);
      else used_before.push(item);
    } else reopened.push(item.store_id);
  }
  const nameOf = (store_id: number) =>
    stores.find((s) => s.id === store_id)?.name ?? 'una tienda';
  if (collisions.length > 0) {
    blockers.push({
      code: FiscalScopeBlockerCodes.NUMBERING_COLLISION,
      message:
        `Hay más de una numeración activa con el prefijo ${list([...new Set(collisions.map((r) => r.prefix))])}. ` +
        'En una sola empresa cada numeración necesita su propio prefijo: pide a la DIAN otra con un prefijo distinto para una de las tiendas y archiva la anterior.',
      details: {
        prefixes: [...new Set(collisions.map((r) => r.prefix))],
        remediation_link: LINKS.organization_numbering,
      },
    });
  }
  if (used_before.length > 0) {
    const prefixes = [...new Set(used_before.map((item) => item.row.prefix))];
    const names = [...new Set(used_before.map((item) => item.store_id))].map(
      (id) => `«${nameOf(id)}»`,
    );
    blockers.push({
      code: FiscalScopeBlockerCodes.NUMBERING_COLLISION,
      message:
        `La organización ya tuvo una numeración con el prefijo ${list(prefixes)} y ese prefijo no se puede repetir, aunque esté archivada o vencida. ` +
        `Pide a la DIAN una numeración con otro prefijo para ${list(names)}, regístrala en esa tienda y archiva ahí la del prefijo ${list(prefixes)}.`,
      details: { prefixes, remediation_link: '/admin/stores' },
    });
  }
  if (reopened.length > 0) {
    warnings.push(
      `Las notas de ${list([...new Set(reopened)].map((id) => `«${nameOf(id)}»`))} usaban el mismo prefijo que otra tienda: las próximas salen con un prefijo propio. Las anteriores no cambian.`,
    );
  }

  // ── Identidad fiscal de la organización ────────────────────────────────────
  const fiscal_data = buildOrganizationFiscalData({
    organization,
    organization_nit,
    nit,
    source: principal ?? sources[0] ?? null,
  });
  if (nit && configs_to_copy.length > 0) {
    const { missing: gaps } = tryResolveTenantFiscalIdentity({
      nit,
      fiscal_data,
      organization,
      address: organization?.addresses?.[0] ?? null,
    });
    if (gaps.length > 0) {
      const label = {
        legal_name: 'la razón social',
        municipality_code: 'el municipio',
        department: 'el departamento',
      };
      blockers.push({
        code: FiscalScopeBlockerCodes.ORGANIZATION_IDENTITY_INCOMPLETE,
        message: `A los datos fiscales de la empresa les falta ${list(gaps.map((g) => label[g]))}. Sin eso la organización no puede facturar. Complétalo antes de cambiar de modo.`,
        details: { missing: gaps, remediation_link: LINKS.organization_identity },
      });
    }
  }

  // ── Certificado ────────────────────────────────────────────────────────────
  const certificate_expiry: Date | null =
    configs_to_copy.find((c) => c.configuration_type === 'invoicing')
      ?.certificate_expiry ??
    configs_to_copy[0]?.certificate_expiry ??
    live_organization_config?.certificate_expiry ??
    null;
  if (certificate_expiry) {
    const days = Math.floor(
      (new Date(certificate_expiry).getTime() - now.getTime()) / DAY_MS,
    );
    if (days < 0) {
      const message =
        'El certificado digital está vencido. El cambio no lo renueva: súbelo de nuevo para poder facturar.';
      warnings.push(message);
      missing.push({ message, link: LINKS.organization_dian });
    } else if (days <= CERTIFICATE_WARNING_DAYS) {
      const message = `El certificado digital vence en ${days} ${days === 1 ? 'día' : 'días'}. Renuévalo pronto para no dejar de facturar.`;
      warnings.push(message);
      missing.push({ message, link: LINKS.organization_dian });
    }
  }

  // ── Tiendas que quedan sin numeración propia ───────────────────────────────
  const with_numbering = new Set(
    [...taken.values()]
      .filter((r) => isUsable(r, now) && r.document_type === 'sales_invoice')
      .map((r) => resolutions_to_move.find((m) => m.row === r)?.store_id ?? r.store_id),
  );
  const without_numbering = active.filter((i) => !with_numbering.has(i.store.id));
  if (without_numbering.length > 0) {
    missing.push({
      message: `Asignar una numeración a ${quoted(without_numbering)} para que ${without_numbering.length === 1 ? 'pueda' : 'puedan'} emitir factura electrónica.`,
      link: LINKS.organization_numbering,
    });
  }

  // ── Facturas sin terminar de enviar ────────────────────────────────────────
  // El cambio exige los meses anteriores cerrados, y con el mes cerrado una
  // factura ya no se envía ni se reenvía.
  const issuing = sources.filter((i) => i.invoices_today);
  const unsent: Array<{ accounting_entity_id: number; _count: { _all: number } }> =
    issuing.length > 0
      ? await client.invoices.groupBy({
          by: ['accounting_entity_id'],
          where: {
            organization_id,
            accounting_entity_id: { in: issuing.map((i) => i.entity_id) },
            invoice_type: { not: 'purchase_invoice' },
            OR: [
              { status: { in: ['validated', 'sent'] } },
              {
                status: 'rejected',
                issue_date: { gte: new Date(now.getTime() - RESEND_WINDOW_MS) },
              },
            ],
          },
          _count: { _all: true },
        })
      : [];
  if (unsent.length > 0) {
    const total = unsent.reduce((sum, row) => sum + row._count._all, 0);
    const names = quoted(
      issuing.filter((i) => unsent.some((row) => row.accounting_entity_id === i.entity_id)),
    );
    missing.push({
      message:
        `${total === 1 ? 'Hay 1 factura o nota' : `Hay ${total} facturas o notas`} de ${names} sin aceptar por la DIAN. ` +
        'Envíalas o corrígelas antes de cerrar el mes: con el mes cerrado hay que reabrirlo para poder enviarlas.',
      link: LINKS.organization_invoices,
    });
  }

  // ── Bancos ligados al plan de cuentas de una tienda ────────────────────────
  const banks: Array<{ name: string }> =
    sources.length > 0
      ? await client.bank_accounts.findMany({
          where: {
            organization_id,
            status: 'active',
            chart_account: {
              accounting_entity_id: { in: sources.map((i) => i.entity_id) },
            },
          },
          select: { name: true },
          orderBy: { id: 'asc' },
        })
      : [];
  if (banks.length > 0) {
    missing.push({
      message:
        `Después del cambio, volver a elegir la cuenta contable de ${banks.length === 1 ? 'la cuenta bancaria' : 'las cuentas bancarias'} ${list(banks.map((bank) => `«${bank.name}»`))}, en la tienda: Contabilidad → Conciliación bancaria. ` +
        'Mientras tanto sus movimientos quedan en la cuenta general de bancos.',
      // Se edita dentro de cada tienda: no hay una pantalla de la organización.
      link: null,
    });
  }

  const other_idle = outsiders.filter((i) => !i.invoices_today);
  if (nit && other_idle.length > 0) {
    warnings.push(
      `${quoted(other_idle)} tiene otro NIT y hoy no factura. Su configuración no se mezcla: después del cambio facturaría con el NIT de la organización.`,
    );
  }

  if (resolutions_to_move.length > 0) {
    warnings.push(
      'Volver después a «Cada tienda con su NIT» no es inmediato: tendrías que archivar estas numeraciones o pedir a la DIAN una nueva para cada tienda.',
    );
  }

  // ── Facturas de proveedores ────────────────────────────────────────────────
  const reception = { where: { organization_id, enabled: true }, select: { id: true } };
  const [email_inbox, connection, buyer_events] = await Promise.all([
    client.document_reception_email_inboxes.findFirst(reception),
    client.document_reception_connections.findFirst(reception),
    // Se verifican por empresa y con su propia evidencia: no se pueden copiar.
    client.received_buyer_event_enablements.findFirst({
      where: {
        organization_id,
        status: 'verified',
        accounting_entity: { store_id: { not: null } },
      },
      select: { id: true },
    }),
  ]);
  if (buyer_events) {
    missing.push({
      message:
        'Pedir de nuevo, en Documentos recibidos de una tienda, la activación de los eventos de compra ante la DIAN (acuse, recibo y aceptación): la de antes no pasa a la organización. Mientras tanto no se pueden enviar desde Vendix.',
      // Se activa dentro de una tienda: no hay una pantalla de la organización.
      link: null,
    });
  }

  // El plan de cuentas es por empresa. Sin él se vende y se factura igual, pero
  // los asientos quedan pendientes: si la organización no tiene, se copia el de
  // la tienda principal (o el de otra del mismo NIT).
  const hasAccounts = async (where: object): Promise<boolean> =>
    (await client.chart_of_accounts.findFirst({
      where: { organization_id, ...where },
      select: { id: true },
    })) != null;
  let chart_source: FiscalScopeTransferPlan['chart_source'] = null;
  const organization_has_accounts = await hasAccounts({
    OR: [
      { accounting_entity_id: null },
      ...(organization_entity
        ? [{ accounting_entity_id: organization_entity.id }]
        : []),
    ],
  });
  if (!organization_has_accounts) {
    for (const issuer of by_preference) {
      if (
        issuer.entity_id != null &&
        (await hasAccounts({ accounting_entity_id: issuer.entity_id }))
      ) {
        chart_source = { entity_id: issuer.entity_id, store_id: issuer.store.id };
        break;
      }
    }
  }
  if (nit && !organization_has_accounts && !chart_source && (await hasAccounts({}))) {
    missing.push({
      message:
        'Cargar el plan de cuentas de la organización justo después del cambio. Mientras tanto se vende y se factura igual, pero los asientos nuevos quedan pendientes.',
      link: LINKS.organization_chart,
    });
  }

  // ── Contabilidad que se queda en cada tienda ───────────────────────────────
  const has_books =
    sources.length > 0 &&
    (await client.accounting_entries.findFirst({
      where: {
        organization_id,
        status: 'posted',
        accounting_entity_id: { in: sources.map((i) => i.entity_id) },
      },
      select: { id: true },
    })) != null;
  if (has_books) {
    missing.push(
      {
        message:
          'Registrar con tu contador los saldos iniciales de inventario, caja, bancos y activos en la contabilidad de la organización. Los de antes se quedan en la de cada tienda; sin ellos, el inventario contable de la organización empieza en cero y queda negativo al vender.',
        link: null,
      },
      {
        message:
          'Para la renta del año del cambio, sumar los meses que quedaron en la contabilidad de cada tienda: el cálculo de la organización solo incluye lo registrado desde el cambio. Si el cambio entra en enero, no hace falta.',
        link: null,
      },
    );
  }

  if (await hasOpenSupplierAdvances(client, organization_id)) {
    missing.push({
      message: OPEN_SUPPLIER_ADVANCES_NOTICE,
      link: LINKS.organization_purchases,
    });
  }

  const moved_usable = resolutions_to_move.filter((m) => isUsable(m.row, now));
  const summary: FiscalScopeTransferSummary = {
    nit,
    nit_options,
    principal_store_id: principal?.store.id ?? null,
    principal_options: candidates.map((i) => ({
      store_id: i.store.id,
      store_name: i.store.name,
      enabled_documents: transferable(i).map(
        (c) => CONFIGURATION_LABEL[c.configuration_type as ConfigurationType],
      ),
      certificate_expiry:
        transferable(i).find((c) => c.configuration_type === 'invoicing')
          ?.certificate_expiry ?? null,
    })),
    changes: [
      nit
        ? `Todas las tiendas facturan como una sola empresa, con el NIT ${nit}.`
        : 'Todas las tiendas facturan como una sola empresa, con un solo NIT.',
      'La contabilidad y los reportes fiscales nuevos se llevan juntos, en la organización.',
      'El certificado y la numeración se administran desde la organización.',
    ],
    conserved: [
      ...(conserved_types.length > 0
        ? [
            `La habilitación ante la DIAN de ${list(conserved_types)}. No repites las pruebas.`,
          ]
        : []),
      ...(tested_types.length > 0
        ? [
            `Las pruebas aprobadas de ${list(tested_types)}. Falta activarla para facturar de verdad.`,
          ]
        : []),
      ...(conserved_types.length + tested_types.length > 0
        ? ['El certificado digital que ya subiste.']
        : []),
      ...(moved_usable.length > 0
        ? ['La numeración de cada tienda, que sigue en el mismo número y es solo suya.']
        : []),
      ...(email_inbox || connection
        ? [
            'La recepción de facturas de proveedores: cada tienda las sigue recibiendo por el mismo medio y en la misma dirección.',
          ]
        : []),
      ...(chart_source
        ? [
            `El plan de cuentas de «${nameOf(chart_source.store_id)}»: la organización empieza con una copia.`,
          ]
        : []),
      'Las facturas y la contabilidad anteriores quedan como están. Puedes corregirlas con notas; para reenviar una rechazada de un mes cerrado, primero hay que reabrir ese mes.',
    ],
    missing,
    numberings: moved_usable.map(({ row, store_id }) => ({
      store_name: nameOf(store_id),
      document: requirementsFor(row.document_type).label,
      prefix: row.prefix,
      last_number:
        row.current_number >= row.range_from ? row.current_number : null,
    })),
    certificate_expiry,
  };

  return {
    organization_id,
    nit,
    organization,
    principal,
    sources,
    configs_to_copy,
    resolutions_to_move,
    chart_source,
    fiscal_data,
    blockers,
    warnings,
    summary,
  };
}

/**
 * Datos fiscales con los que queda la organización. Con el mismo NIT solo se
 * llenan los vacíos; con otro NIT (o sin ninguno) se toman los de la tienda.
 * `null` = nada que cambiar.
 */
function buildOrganizationFiscalData(params: {
  organization: any;
  organization_nit: string;
  nit: string | null;
  source: StoreIssuer | null;
}): Record<string, unknown> | null {
  const { organization, organization_nit, nit, source } = params;
  const current = fiscalDataOf(organization?.organization_settings?.settings);
  if (!nit || !source) return current;

  const store_data = fiscalDataOf(source.store.store_settings?.settings);
  const { identity } = tryResolveTenantFiscalIdentity({
    nit,
    fiscal_data: { ...store_data, nit, tax_id: nit },
    config_name: null,
    entity: { legal_name: source.store.legal_name },
    ciiu_code: source.store.ciiu_code,
    address: source.store.addresses?.[0] ?? null,
  });
  const from_store: Record<string, unknown> = {
    ...store_data,
    nit,
    tax_id: nit,
    nit_dv: identity.nit_dv,
    tax_id_dv: identity.nit_dv,
    nit_type: identity.nit_type ?? 'NIT',
    legal_name: identity.legal_name,
    fiscal_address: identity.fiscal_address,
    municipality_code: identity.municipality_code,
    city: identity.city,
    department: identity.department,
    country: identity.country,
    ciiu: identity.ciiu_code,
  };
  const filled = Object.fromEntries(
    Object.entries(from_store).filter(
      ([, value]) => value !== undefined && value !== null && value !== '',
    ),
  );
  if (organization_nit !== nit) return mergeFiscalData(current, filled);
  const gaps = Object.fromEntries(
    Object.entries(filled).filter(([key]) => {
      const value = current[key];
      return value === undefined || value === null || value === '';
    }),
  );
  return mergeFiscalData(current, gaps);
}

/**
 * Candados del traslado, en el orden único del numerador: tienda → entidad →
 * emisor → resolución. Un documento que se está numerando termina primero; uno
 * que llega después espera y encuentra la numeración ya en la organización.
 */
export async function lockFiscalScopeTransfer(
  tx: any,
  plan: FiscalScopeTransferPlan,
  organization_entity_id: number,
): Promise<void> {
  const document_types = [...FISCAL_DOCUMENT_TYPES].sort();
  const sources = [...plan.sources].sort((a, b) => a.entity_id! - b.entity_id!);
  for (const source of sources) {
    for (const document_type of document_types) {
      await lockResolutionSeries(tx, {
        accounting_entity_id: source.entity_id!,
        document_type,
        store_id: source.store.id,
      });
    }
  }
  for (const accounting_entity_id of [
    ...sources.map((s) => s.entity_id!),
    organization_entity_id,
  ]) {
    for (const document_type of document_types) {
      await lockResolutionSeries(tx, { accounting_entity_id, document_type });
    }
  }
  if (sources.length === 0) return;
  for (const document_type of document_types) {
    await lockSameIssuerNumberingPrefixes(tx, {
      accounting_entity_id: sources[0].entity_id!,
      prefixes: sources
        .flatMap((s) => s.resolutions)
        .filter((r) => r.document_type === document_type)
        .map((r) => r.prefix),
      document_type,
    });
  }
  const ids = sources.flatMap((s) => s.resolutions).map((r) => r.id);
  for (const id of ids.sort((a, b) => a - b)) await lockResolutionRow(tx, id);
}

/**
 * Candado de los buzones de facturas de proveedores, el mismo que toma cada
 * correo al registrarse. Va antes que la fila de la organización, en el orden de
 * ese registro: así ningún correo entra con el dueño anterior ni se bloquean.
 */
export async function lockSupplierReception(
  tx: any,
  organization_id: number,
): Promise<void> {
  await tx.$executeRawUnsafe(
    `SELECT pg_advisory_xact_lock(hashtext('email-inbox:' || s.organization_id || ':' || s.id))
       FROM (SELECT id, organization_id FROM stores WHERE organization_id = $1 ORDER BY id) s`,
    organization_id,
  );
}

/**
 * La recepción de facturas de proveedores (buzón, su historial y conexiones) pasa
 * a la entidad vigente. Hay un solo buzón por tienda: si se queda en la anterior,
 * rechaza cada correo y no se puede volver a activar. La dirección no cambia; los
 * documentos ya recibidos se quedan donde están.
 */
export async function moveSupplierReception(
  tx: any,
  organization_id: number,
  accounting_entity_id: number,
  store_id?: number,
): Promise<void> {
  const where = {
    organization_id,
    accounting_entity_id: { not: accounting_entity_id },
    ...(store_id != null && { store_id }),
  };
  await tx.document_reception_email_inboxes.updateMany({
    where,
    data: { accounting_entity_id, version: { increment: 1 } },
  });
  await tx.document_reception_email_messages.updateMany({
    where,
    data: { accounting_entity_id },
  });
  // Sin subir la versión: una lectura pendiente sigue siendo válida.
  await tx.document_reception_connections.updateMany({
    where,
    data: { accounting_entity_id },
  });
}

/** Escribe el traslado. Repetirlo no duplica nada. */
export async function applyFiscalScopeTransfer(
  tx: any,
  plan: FiscalScopeTransferPlan,
  organization_entity_id: number,
): Promise<void> {
  const { organization_id, nit } = plan;
  const now = new Date();
  if (nit) await writeOrganizationIdentity(tx, plan, organization_entity_id, now);

  for (const config of plan.configs_to_copy) {
    await copyConfiguration(tx, config, {
      organization_id,
      organization_entity_id,
      now,
    });
  }

  await moveSupplierReception(tx, organization_id, organization_entity_id);

  if (plan.chart_source) {
    await copyChartOfAccounts(tx, plan.chart_source, {
      organization_id,
      organization_entity_id,
    });
  }

  for (const { row, store_id } of plan.resolutions_to_move) {
    // Solo cambia de entidad. El consecutivo no se nombra a propósito.
    await tx.invoice_resolutions.update({
      where: { id: row.id },
      data: { accounting_entity_id: organization_entity_id, store_id, updated_at: now },
    });
    await tx.invoice_resolution_establishments.createMany({
      data: [
        { invoice_resolution_id: row.id, store_id, source: 'fiscal_scope_change' },
      ],
      skipDuplicates: true,
    });
  }
}

async function writeOrganizationIdentity(
  tx: any,
  plan: FiscalScopeTransferPlan,
  organization_entity_id: number,
  now: Date,
): Promise<void> {
  const { organization_id, organization, nit } = plan;
  const fiscal_data = plan.fiscal_data ?? {};
  const settings = organization?.organization_settings?.settings ?? {};
  if (plan.sources.length > 0) {
    await tx.organization_settings.upsert({
      where: { organization_id },
      create: { organization_id, settings: { ...settings, fiscal_data } },
      update: { settings: { ...settings, fiscal_data }, updated_at: now },
    });
    const columns = buildTenantFiscalColumns('organization', fiscal_data, fiscal_data);
    // La columna es única entre cuentas. Si otra cuenta ya la tiene, la identidad
    // vive en los datos fiscales, que son los que lee la emisión.
    const taken = await tx.organizations.findFirst({
      where: { tax_id: columns.tax_id ?? nit, id: { not: organization_id } },
      select: { id: true },
    });
    if (taken) {
      delete columns.tax_id;
      delete columns.verification_digit;
    }
    await tx.organizations.update({ where: { id: organization_id }, data: columns });
  }
  await tx.accounting_entities.update({
    where: { id: organization_entity_id },
    data: {
      tax_id: nit,
      is_active: true,
      ...(typeof fiscal_data.legal_name === 'string' && fiscal_data.legal_name
        ? { legal_name: fiscal_data.legal_name }
        : {}),
      updated_at: now,
    },
  });
}

/**
 * Copia el plan de cuentas de una tienda, con su jerarquía, y las cuentas que
 * eligió en Mapeos. El de la tienda no se toca: su contabilidad anterior lo usa.
 */
async function copyChartOfAccounts(
  tx: any,
  source: { entity_id: number; store_id: number },
  target: { organization_id: number; organization_entity_id: number },
): Promise<void> {
  const { organization_id, organization_entity_id } = target;
  const accounts: Array<{
    id: number;
    parent_id: number | null;
    code: string;
    [column: string]: unknown;
  }> = await tx.chart_of_accounts.findMany({
    where: { organization_id, accounting_entity_id: source.entity_id },
    select: {
      id: true,
      parent_id: true,
      code: true,
      name: true,
      account_type: true,
      nature: true,
      level: true,
      is_active: true,
      accepts_entries: true,
      is_intercompany: true,
    },
    orderBy: { id: 'asc' },
  });
  const known = new Set(accounts.map((a) => a.id));
  const copies = new Map<number, number>();
  // Por niveles: una cuenta se crea cuando la que la agrupa ya existe.
  let pending = accounts;
  while (pending.length > 0) {
    const ready = pending.filter(
      (a) =>
        a.parent_id == null || !known.has(a.parent_id) || copies.has(a.parent_id),
    );
    if (ready.length === 0) {
      throw new Error(
        `Chart of accounts of entity #${source.entity_id} has a parent cycle`,
      );
    }
    const created: Array<{ id: number; code: string }> =
      await tx.chart_of_accounts.createManyAndReturn({
        data: ready.map(({ id: _id, parent_id, ...account }) => ({
          ...account,
          organization_id,
          accounting_entity_id: organization_entity_id,
          parent_id: parent_id == null ? null : (copies.get(parent_id) ?? null),
        })),
        select: { id: true, code: true },
      });
    const by_code = new Map(created.map((c) => [c.code, c.id]));
    for (const account of ready) copies.set(account.id, by_code.get(account.code)!);
    pending = pending.filter((a) => !copies.has(a.id));
  }

  const [mappings, existing] = await Promise.all([
    tx.accounting_account_mappings.findMany({
      where: { organization_id, store_id: source.store_id, is_active: true },
      select: { mapping_key: true, account_id: true, origin: true },
    }) as Promise<
      Array<{ mapping_key: string; account_id: number; origin: string }>
    >,
    tx.accounting_account_mappings.findMany({
      where: { organization_id, store_id: null },
      select: { mapping_key: true },
    }) as Promise<Array<{ mapping_key: string }>>,
  ]);
  const taken = new Set(existing.map((m) => m.mapping_key));
  await tx.accounting_account_mappings.createMany({
    data: mappings
      .filter((m) => !taken.has(m.mapping_key) && copies.has(m.account_id))
      .map((m) => ({
        organization_id,
        store_id: null,
        mapping_key: m.mapping_key,
        account_id: copies.get(m.account_id)!,
        origin: m.origin,
      })),
  });
}

const JSON_COLUMNS = ['enablement_evidence', 'last_test_result'];
/** Columnas de identidad de la fila: nunca se copian de la tienda. */
const OWN_COLUMNS = [
  'id',
  'organization_id',
  'store_id',
  'accounting_entity_id',
  'created_at',
  'updated_at',
];

async function copyConfiguration(
  tx: any,
  source: any,
  target: { organization_id: number; organization_entity_id: number; now: Date },
): Promise<void> {
  const { organization_id, organization_entity_id, now } = target;
  const copied = Object.fromEntries(
    Object.entries(source)
      .filter(([key]) => !OWN_COLUMNS.includes(key))
      .map(([key, value]) => [
        key,
        value === null && JSON_COLUMNS.includes(key) ? Prisma.DbNull : value,
      ]),
  );
  const data = {
    ...copied,
    accounting_entity_id: organization_entity_id,
    is_default: true,
    inherited_from_dian_configuration_id: source.id,
    enablement_inherited_from_id: source.id,
    updated_at: now,
  };
  const { configuration_type, nit } = source;
  // Otra configuración de la organización del mismo documento no puede ganarle.
  await tx.dian_configurations.updateMany({
    where: { organization_id, store_id: null, configuration_type, is_default: true },
    data: { is_default: false },
  });
  const existing = (
    (await tx.dian_configurations.findMany({
      where: { organization_id, store_id: null, configuration_type },
      select: { id: true, nit: true },
    })) as Array<{ id: number; nit: string }>
  ).find((c) => normalizeIssuerNit(c.nit) === normalizeIssuerNit(nit));
  const row = existing
    ? await tx.dian_configurations.update({ where: { id: existing.id }, data })
    : await tx.dian_configurations.create({
        data: { ...data, organization_id, store_id: null },
      });
  await tx.dian_audit_logs.create({
    data: {
      dian_configuration_id: row.id,
      action: 'fiscal_scope_transfer',
      document_type: configuration_type,
      status: 'success',
    },
  });
}
