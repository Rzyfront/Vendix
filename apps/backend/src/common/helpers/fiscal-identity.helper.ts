/**
 * RESOLVEDOR ÚNICO DE LA IDENTIDAD FISCAL DEL TENANT.
 *
 * POR QUÉ EXISTE — el defecto que cierra:
 *
 * La identidad fiscal del emisor vivía repartida en cuatro sitios que discrepaban:
 * `organization_settings.fiscal_data` con los datos reales del RUT, las columnas de
 * `organizations` y `accounting_entities` con datos de semilla, `dian_configurations`
 * con el NIT correcto, y el generador del set de pruebas con literales hardcodeados
 * que ignoraban todo lo anterior.
 *
 * El resultado medido: 50 documentos declararon el NIT de Quickss (902056589) con
 * `tax_regime = '49'` (NO responsable de IVA) mientras cobraban 19% de IVA en el
 * mismo documento, dirección de Bogotá cuando el RUT dice Riohacha, y
 * `TaxLevelCode = 'O-15'` (autorretenedor) cuando el RUT declara O-13 y O-47.
 *
 * `fiscal_data` ES LA FUENTE ÚNICA DE LA VERDAD. Las columnas son una proyección y
 * solo actúan como respaldo para tenants que aún no han vuelto a guardar su
 * identidad. Habilitación y producción consumen esta misma función para que no
 * puedan declarar cosas distintas sobre el mismo NIT — que es exactamente cómo se
 * produjo un 'O-15' en el set de pruebas y un 'O-13' en la emisión real.
 *
 * DOS CAMPOS SE DERIVAN Y NUNCA SE LEEN:
 *
 * - `nit_dv`: un DV almacenado que discrepe del módulo 11 es por definición
 *   incorrecto. En producción `organizations.tax_id` guardaba '900123456-7' cuando
 *   el DV real de 900123456 es 8, así que el valor almacenado nunca fue de un NIT
 *   real. Calcularlo hace imposible propagar esa clase de basura.
 * - `tax_regime` (columna): sale de `resolveFiscalResponsibilityFlags`, no de una
 *   columna. Un emisor que se declara no responsable de IVA facturando IVA es una
 *   contradicción interna del documento, y la columna almacenada es precisamente lo
 *   que puede quedar rancio.
 *
 * EL CONTRATO ES ANCHO Y CRUDO: contiene la identidad en el vocabulario del RUT
 * (NIT, DV derivado, razón social, dirección, municipio, responsabilidades como
 * `O-13`, régimen COMUN/SIMPLIFICADO, tipo de persona `JURIDICA`). Los consumidores
 * DIAN proyectan este contrato a `DianIssuerData` con la traducción de vocabularios
 * (`NIT` → '31', `JURIDICA` → '1'); los consumidores no-DIAN (colillas, export
 * bancario, suscripciones) consumen este contrato directo sin traducir.
 */
import {
  DIAN_DOCUMENT_TYPE_BY_NIT_TYPE,
  DIAN_PERSON_TYPE_BY_LABEL,
} from './organization-fiscal-columns.helper';
import { resolveFiscalResponsibilityFlags } from './vat-responsibility.helper';
import {
  DianPartyTaxScheme,
  resolveDianPartyTaxScheme,
} from '../../domains/store/invoicing/providers/dian-direct/constants/dian-tax-codes';
import { dian_nit_type_enum } from '@prisma/client';
import { normalizeNit } from '../utils/nit.util';
import { VendixHttpException } from '../errors/vendix-http.exception';
import { ErrorCodes } from '../errors/error-codes';

/**
 * Identidad fiscal cruda del tenant.
 *
 * Todos los campos están en el vocabulario del RUT/formulario fiscal — NIT sin DV
 * pegado, tipo `JURIDICA`/`NATURAL`, responsabilidades `O-13`, etc. — para que
 * cualquier consumidor (DIAN, colillas, export bancario) pueda traducir o no
 * según lo que necesite. NO incluye los códigos DIAN ya traducidos (`document_type`,
 * `person_type` en código, `tax_regime` '48'/'49'): esa traducción la hace el
 * adaptador DIAN a partir de este contrato.
 */
export interface TenantFiscalIdentity {
  /** NIT sin DV, normalizado (sin puntos ni guiones). */
  nit: string;
  /**
   * Dígito de verificación derivado por módulo 11. NUNCA leído de columnas ni
   * del JSON: si lo que está almacenado discrepa, el cálculo es la verdad.
   */
  nit_dv: string;
  /** Razón social — RUT del tenant. Lanzar si vacío, no devolver `''`. */
  legal_name: string;
  /** Dirección fiscal (RUT). Vacía si el tenant no la declaró. */
  fiscal_address: string;
  /** Municipio (catálogo DIAN). Lanzar si falta — clave para emitir. */
  municipality_code: string;
  /** Ciudad legible (RUT). Vacía si no declarada. */
  city: string;
  /**
   * Departamento legible (RUT). Lanzar si no se puede derivar — antes caía a
   * `municipality_code.slice(0,2)`, lo que ponía un código numérico en
   * `cbc:CountrySubentity`, campo de nombre.
   */
  department: string;
  /** Código ISO del país. Default 'CO'. */
  country: string;
  /** Código postal de la dirección fiscal. */
  postal_code?: string;
  /** Teléfono de contacto del documento. */
  phone?: string;
  /** Correo de contacto del documento. */
  email: string;
  /** Tipo de documento del NIT en vocabulario formulario: `NIT`, `CC`, `CE`, `TI`, `PP`, `NIT_EXTRANJERIA`. */
  nit_type?: string;
  /** Tipo de persona en vocabulario formulario: `JURIDICA`, `NATURAL`. */
  person_type?: string;
  /** Régimen tributario en vocabulario formulario: `COMUN`, `SIMPLIFICADO`. */
  tax_regime?: string;
  /** Responsabilidades fiscales crudas (`O-13`, `O-47`, etc.). Vacío = sin responsabilidades declaradas. */
  tax_responsibilities: string[];
  /** Responsabilidad singular — fallback para tenants que solo guardaron este campo. */
  tax_scheme?: string;
  /** Código CIIU de actividad económica. */
  ciiu_code?: string;
}

/**
 * Fuente desde la que se resuelve la identidad fiscal.
 *
 * El resolvedor decide precedencias — `fiscal_data` gana sobre columnas y sobre
 * `addresses` — así que ningún consumidor decide eso por su cuenta.
 */
export interface FiscalIdentitySource {
  /** NIT de `dian_configurations` — respaldo si `fiscal_data.nit` está vacío. */
  nit: string;
  /** Razón social de `dian_configurations.name`. */
  config_name?: string | null;
  /** `organization_settings.settings.fiscal_data` o su equivalente de tienda. */
  fiscal_data?: Record<string, unknown> | null;
  /** Columna `stores.ciiu_code` / `organizations.ciiu_code` — respaldo del CIIU. */
  ciiu_code?: string | null;
  /** Legado `settings.ica.ciiu_code` — último respaldo del CIIU. */
  ica_ciiu_code?: unknown;
  /** Fila de la entidad contable (`accounting_entities`). */
  entity?: { legal_name?: string | null; name?: string | null } | null;
  /** Fila de `organizations` con campos de respaldo. */
  organization?: {
    legal_name?: string | null;
    name?: string | null;
    email?: string | null;
    phone?: string | null;
    document_type?: string | null;
    person_type?: string | null;
    fiscal_responsibilities?: string[] | null;
  } | null;
  /** Fila de `addresses` con `type='billing'`; la dirección fiscal del RUT. */
  address?: {
    address_line1?: string | null;
    city?: string | null;
    state_province?: string | null;
    municipality_code?: string | null;
    postal_code?: string | null;
    phone_number?: string | null;
  } | null;
  /** Correo de contacto del documento. */
  email?: string | null;
}

/** Lee una clave de `fiscal_data` solo si es string no vacío. */
function str(source: Record<string, unknown> | null | undefined, key: string) {
  const value = source?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// C7 (Parte C) — UNA sola fuente de lectura para los pares nit/tax_id y
// ciiu/ciiu_code (+ `settings.ica.ciiu_code`).
//
// Precedencia documentada: la clave PRINCIPAL de la identidad (`nit`, `ciiu`)
// gana; la secundaria (`tax_id`, `ciiu_code`, y para el CIIU el legado
// `settings.ica.ciiu_code`) solo es respaldo cuando la principal está vacía.
// Es la misma precedencia que el emisor ya aplica al XML, así que toda lectura
// que use estas funciones deja de divergir de él sin migrar datos: en prod hay
// 2 tiendas con `tax_id` viejo y 1 con dos CIIU, y la lectura única los resuelve.
// Los lectores usan `resolveCiiu` (CIIU) y `resolveIdentityNit` /
// `readOwnerIdentityNit` (NIT); `pick*` son sus piezas internas.
// ─────────────────────────────────────────────────────────────────────────────

/** NIT crudo de la identidad: `nit` gana, `tax_id` es respaldo. */
export function pickIdentityNit(
  fiscalData: Record<string, unknown> | null | undefined,
): string | undefined {
  return str(fiscalData, 'nit') || str(fiscalData, 'tax_id');
}

/**
 * CIIU de la identidad: `ciiu` gana, `ciiu_code` es respaldo y los `fallbacks`
 * (p. ej. el legado `settings.ica.ciiu_code` o la columna proyectada) van al final.
 */
export function pickIdentityCiiu(
  fiscalData: Record<string, unknown> | null | undefined,
  ...fallbacks: Array<string | null | undefined>
): string {
  const fromFallbacks = fallbacks
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .find(Boolean);
  return (
    str(fiscalData, 'ciiu') || str(fiscalData, 'ciiu_code') || fromFallbacks || ''
  );
}

/**
 * Lo que un dueño fiscal (tienda u organización) guarda sobre su CIIU, en los
 * tres sitios donde ha vivido.
 */
export interface CiiuOwnerSource {
  /** `settings.fiscal_data` del dueño (claves `ciiu` y `ciiu_code`). */
  fiscal_data?: Record<string, unknown> | null;
  /** Columna proyectada `stores.ciiu_code` / `organizations.ciiu_code`. */
  ciiu_code?: string | null;
  /** Legado `settings.ica.ciiu_code` del mismo dueño. */
  ica_ciiu_code?: unknown;
}

/**
 * LA lectura del CIIU (C7d, r1 H6). Toda superficie que lee el CIIU del emisor
 * —XML, GET de identidad de tienda y de organización, tarifas ICA, declaración
 * ICA y estado fiscal— pasa por aquí para que ninguna aplique su propio orden.
 *
 * Por dueño: `fiscal_data.ciiu` > `fiscal_data.ciiu_code` > columna >
 * `settings.ica.ciiu_code`. Los dueños se recorren en orden (la tienda antes
 * que su organización) y gana el primero que tenga algún CIIU.
 *
 * @returns el CIIU sin espacios, o `null` si ningún dueño lo tiene.
 */
export function resolveCiiu(
  ...owners: Array<CiiuOwnerSource | null | undefined>
): string | null {
  for (const owner of owners) {
    if (!owner) continue;
    const value = pickIdentityCiiu(
      owner.fiscal_data,
      owner.ciiu_code,
      typeof owner.ica_ciiu_code === 'string' ? owner.ica_ciiu_code : null,
    );
    if (value) return value;
  }
  return null;
}

/**
 * NIT crudo para mostrar en un formulario: el par del JSON (`nit` > `tax_id`)
 * gana y la columna proyectada (`stores.tax_id` / `organizations.tax_id`) es
 * respaldo. Misma precedencia que `readOwnerIdentityNit` y el emisor.
 */
export function resolveIdentityNit(
  fiscalData: Record<string, unknown> | null | undefined,
  columnNit?: string | null,
): string | undefined {
  const column = typeof columnNit === 'string' ? columnNit.trim() : '';
  return pickIdentityNit(fiscalData) || column || undefined;
}

/**
 * DV that goes with the NIT chosen by `resolveIdentityNit`: derived (modulo 11)
 * from that NIT, never the stored one, because a stored DV can belong to the
 * other key of the pair. Non-NIT documents carry no DV, so the stored value
 * (if any) is returned untouched for them and when there is no NIT.
 */
export function deriveIdentityNitDv(
  nit: string | null | undefined,
  nitType: string | null | undefined,
  storedDv?: string | null,
): string | null {
  const type = (nitType ?? '').trim().toUpperCase();
  if (nit && (!type || type === 'NIT')) {
    return normalizeNit(nit).dv || null;
  }
  return storedDv ?? null;
}

/**
 * NIT + DV of a fiscal owner for display: the NIT follows `resolveIdentityNit`
 * (JSON pair first, projected column as fallback). The stored column DV only
 * goes with the column NIT; when the rule picked another NIT, the DV is derived
 * from it. Column reads live here so callers never read them directly.
 */
export function resolveIdentityNitWithDv(
  fiscalData: Record<string, any> | null | undefined,
  owner: {
    tax_id?: string | null;
    tax_id_dv?: string | null;
    nit_type?: string | null;
  },
): { nit: string | null; dv: string | null } {
  const nit = resolveIdentityNit(fiscalData, owner.tax_id) ?? null;
  const storedDv = owner.tax_id_dv ?? null;
  if (!nit || nit === owner.tax_id) return { nit, dv: storedDv };
  return {
    nit,
    dv: deriveIdentityNitDv(
      nit,
      (fiscalData?.nit_type as string | undefined) ?? owner.nit_type,
      storedDv,
    ),
  };
}

/** Identidad mínima del NIT del dueño fiscal (tienda u organización). */
export interface OwnerIdentityNit {
  /** NIT sin DV ni separadores; `''` si la identidad no tiene NIT. */
  nit: string;
  /** DV derivado (módulo 11), nunca el almacenado. */
  nit_dv: string;
  /** Tipo de documento (`NIT`, `CC`...), `NIT` si la identidad no lo declara o no es válido. */
  nit_type: dian_nit_type_enum;
}

const DIAN_NIT_TYPES: readonly string[] = Object.values(dian_nit_type_enum);

function toDianNitType(value: string | null | undefined): dian_nit_type_enum {
  const v = (value ?? '').trim().toUpperCase();
  return DIAN_NIT_TYPES.includes(v)
    ? (v as dian_nit_type_enum)
    : dian_nit_type_enum.NIT;
}

export interface OwnerIdentityScope {
  organization_id: number;
  /** Con valor: el dueño es la tienda; `null`: es la organización. */
  store_id: number | null;
}

/**
 * Lee NIT/DV/tipo de la identidad fiscal del dueño: `fiscal_data` (par
 * `nit`/`tax_id`) y, si está vacío, la columna proyectada (`stores.tax_id` /
 * `organizations.tax_id`). Las organizaciones de prod guardan su identidad solo
 * en columnas, por eso el respaldo importa. `db` debe ignorar el scope del tenant.
 */
export async function readOwnerIdentityNit(
  db: any,
  owner: OwnerIdentityScope,
): Promise<OwnerIdentityNit> {
  let fiscalData: Record<string, unknown> | null = null;
  let columnNit: string | null | undefined;
  let columnType: string | null | undefined;

  if (owner.store_id != null) {
    const store = await db.stores.findFirst({
      where: { id: owner.store_id, organization_id: owner.organization_id },
      select: {
        tax_id: true,
        nit_type: true,
        store_settings: { select: { settings: true } },
      },
    });
    fiscalData = (store?.store_settings?.settings as any)?.fiscal_data ?? null;
    columnNit = store?.tax_id;
    columnType = store?.nit_type;
  } else {
    const organization = await db.organizations.findUnique({
      where: { id: owner.organization_id },
      select: {
        tax_id: true,
        organization_settings: { select: { settings: true } },
      },
    });
    fiscalData =
      (organization?.organization_settings?.settings as any)?.fiscal_data ??
      null;
    columnNit = organization?.tax_id;
  }

  const { number } = normalizeNit(pickIdentityNit(fiscalData) || columnNit);
  const nit_type = toDianNitType(str(fiscalData, 'nit_type') || columnType);
  return {
    nit: number,
    // Solo un NIT lleva DV (módulo 11); CC/CE/etc. no.
    nit_dv: deriveIdentityNitDv(number, nit_type, null) ?? '',
    nit_type,
  };
}

/**
 * C7a — la configuración DIAN toma NIT/DV/tipo de la identidad fiscal del dueño.
 *
 * - Payload sin NIT ⇒ se usa el de la identidad.
 * - Payload con NIT distinto (normalizado: sin puntos, guiones ni DV) ⇒
 *   `DIAN_CONFIG_NIT_MISMATCH_001` (400).
 * - Identidad sin NIT ⇒ MISMO código con detalle que pide completar Identidad
 *   fiscal (decisión conservadora: nunca se guarda un NIT que la identidad no
 *   respalda, porque la guarda de emisión lo rechazaría al emitir).
 *
 * El DV y el tipo guardados son SIEMPRE los de la identidad: el DV del payload
 * se ignora (se deriva por módulo 11) y el tipo del payload no puede divergir.
 */
export async function resolveDianConfigNitFromIdentity(
  db: any,
  owner: OwnerIdentityScope,
  provided_nit: string | null | undefined,
): Promise<OwnerIdentityNit> {
  const identity = await readOwnerIdentityNit(db, owner);
  const provided = normalizeNit(provided_nit).number;

  if (!identity.nit) {
    throw new VendixHttpException(
      ErrorCodes.DIAN_CONFIG_NIT_MISMATCH_001,
      'La identidad fiscal no tiene NIT. Complétalo en Identidad fiscal antes de configurar la DIAN.',
      { identity_nit: null, provided_nit: provided || null },
    );
  }
  if (
    provided &&
    provided !== identity.nit &&
    provided !== `${identity.nit}${identity.nit_dv}`
  ) {
    throw new VendixHttpException(
      ErrorCodes.DIAN_CONFIG_NIT_MISMATCH_001,
      `El NIT ${provided} no coincide con el de la identidad fiscal (${identity.nit}). Cámbialo en Identidad fiscal; la configuración DIAN usa ese mismo NIT.`,
      { identity_nit: identity.nit, provided_nit: provided },
    );
  }
  return identity;
}

/**
 * C7 (r4 H5): una configuración DIAN en producción y habilitada es del NIT de su
 * certificado. Si la identidad ya tiene otro NIT (DV o tipo), editarla con NIT
 * en el payload no la reescribe: 409 `DIAN_CONFIG_NIT_REENABLE_001`. Cualquier
 * otra fila (pruebas, no habilitada) o el mismo NIT se dejan pasar.
 */
export function assertDianConfigNitNotRewritten(
  config: {
    environment?: string | null;
    enablement_status?: string | null;
    nit?: string | null;
    nit_dv?: string | null;
    nit_type?: string | null;
  },
  identity: OwnerIdentityNit | null,
): void {
  if (!identity) return;
  if (config.environment !== 'production' || config.enablement_status !== 'enabled') {
    return;
  }
  const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
  const differs =
    digits(config.nit) !== digits(identity.nit) ||
    (!!config.nit_dv && String(config.nit_dv) !== String(identity.nit_dv)) ||
    (!!config.nit_type && config.nit_type !== identity.nit_type);
  if (differs) {
    throw new VendixHttpException(ErrorCodes.DIAN_CONFIG_NIT_REENABLE_001, undefined, {
      stored_nit: digits(config.nit),
      identity_nit: identity.nit,
    });
  }
}

/** Código del aviso aditivo que devuelve el guardado de la identidad (C7e). */
export const DIAN_NIT_CHANGED_WARNING_CODE = 'DIAN_NIT_CHANGED_WITH_ACTIVE_DIAN';

export interface FiscalDataSaveWarning {
  code: string;
  message: string;
}

/**
 * C7e — aviso (NUNCA bloqueo) al cambiar el NIT de la identidad con la DIAN ya
 * activa. «Activa» = misma definición que la compuerta de emisión: producción +
 * `enablement_status = 'enabled'`. El certificado y la habilitación son del NIT
 * anterior, y el cambio no se propaga solo a `dian_configurations`.
 */
export async function buildDianNitChangedWarning(
  db: any,
  owner: OwnerIdentityScope,
  previous_nit: string | null | undefined,
  next_nit: string | null | undefined,
): Promise<FiscalDataSaveWarning | null> {
  const previous = normalizeNit(previous_nit).number;
  const next = normalizeNit(next_nit).number;
  if (!previous || !next || previous === next) return null;

  const active = await db.dian_configurations.findFirst({
    where: {
      organization_id: owner.organization_id,
      store_id: owner.store_id,
      environment: 'production',
      enablement_status: 'enabled',
    },
    select: { id: true },
  });
  if (!active) return null;

  return {
    code: DIAN_NIT_CHANGED_WARNING_CODE,
    message:
      'Cambiaste el NIT con la facturación electrónica activa. El certificado y la habilitación DIAN son del NIT anterior: revisa Config DIAN.',
  };
}

/** Une un código de responsabilidad singular con el array, deduplicando. */
function resolveResponsibilities(
  fiscalData: Record<string, unknown> | null | undefined,
  columnResponsibilities: string[] | null | undefined,
): string[] {
  const fromFiscalData = Array.isArray(fiscalData?.tax_responsibilities)
    ? (fiscalData!.tax_responsibilities as unknown[]).filter(
        (code): code is string => typeof code === 'string' && !!code.trim(),
      )
    : [];
  if (fromFiscalData.length) return fromFiscalData;

  const fromColumns = (columnResponsibilities ?? []).filter(
    (code) => typeof code === 'string' && !!code.trim(),
  );
  if (fromColumns.length) return fromColumns;

  const single = str(fiscalData, 'tax_scheme');
  return single ? [single] : [];
}

/**
 * Campos obligatorios para EMITIR que el resolvedor no pudo resolver.
 *
 * `municipality_code` y `department` alimentan `cac:RegistrationAddress`, y
 * `legal_name` alimenta `cbc:RegistrationName`: los tres son obligatorios en el
 * documento electrónico y la DIAN los confronta contra el RUT del NIT.
 */
export type MissingFiscalField =
  | 'legal_name'
  | 'municipality_code'
  | 'department';

/** Resultado del resolvedor permisivo: identidad parcial + qué falta para emitir. */
export interface PartialFiscalIdentity {
  /**
   * Identidad con lo que sí se pudo resolver. Los campos listados en `missing`
   * llegan como `''` — leerlos sin consultar `missing` es el error que este
   * contrato existe para hacer visible.
   */
  identity: TenantFiscalIdentity;
  /** Vacío ⇒ la identidad está completa y es apta para emitir. */
  missing: MissingFiscalField[];
}

/**
 * Núcleo compartido. NO lanza: resuelve lo que puede y reporta lo que falta.
 *
 * Los dos resolvedores públicos son proyecciones de esta función, así que ambos
 * deciden las MISMAS precedencias. Lo único que los diferencia es qué hacen ante
 * un campo obligatorio ausente — ver `resolveTenantFiscalIdentity` (lanza) y
 * `tryResolveTenantFiscalIdentity` (reporta).
 */
function buildFiscalIdentity(
  source: FiscalIdentitySource,
): PartialFiscalIdentity {
  const fiscalData = source.fiscal_data ?? null;
  const missing: MissingFiscalField[] = [];

  const rawNit = pickIdentityNit(fiscalData) || source.nit;
  const { number: nit, dv } = normalizeNit(rawNit);

  const legal_name =
    str(fiscalData, 'legal_name') ||
    source.config_name?.trim() ||
    source.entity?.legal_name?.trim() ||
    source.organization?.legal_name?.trim() ||
    source.organization?.name?.trim();
  if (!legal_name) missing.push('legal_name');

  const municipality_code =
    str(fiscalData, 'municipality_code') ||
    source.address?.municipality_code?.trim();
  if (!municipality_code) missing.push('municipality_code');

  const fiscal_address =
    str(fiscalData, 'fiscal_address') ||
    source.address?.address_line1?.trim() ||
    '';
  const city = str(fiscalData, 'city') || source.address?.city?.trim() || '';

  const department =
    str(fiscalData, 'department') || source.address?.state_province?.trim();
  if (!department) missing.push('department');

  return {
    missing,
    identity: {
      nit,
      nit_dv: dv,
      legal_name: legal_name ?? '',
      fiscal_address,
      municipality_code: municipality_code ?? '',
      city,
      department: department ?? '',
      country: str(fiscalData, 'country') || 'CO',
      postal_code: source.address?.postal_code?.trim() || undefined,
      phone:
        source.address?.phone_number?.trim() ||
        source.organization?.phone?.trim() ||
        undefined,
      email: source.email?.trim() || source.organization?.email?.trim() || '',
      nit_type: str(fiscalData, 'nit_type'),
      person_type: str(fiscalData, 'person_type'),
      tax_regime: str(fiscalData, 'tax_regime'),
      tax_responsibilities: resolveResponsibilities(
        fiscalData,
        source.organization?.fiscal_responsibilities,
      ),
      tax_scheme: str(fiscalData, 'tax_scheme'),
      ciiu_code:
        resolveCiiu({
          fiscal_data: fiscalData,
          ciiu_code: source.ciiu_code,
          ica_ciiu_code: source.ica_ciiu_code,
        }) ?? '',
    },
  };
}

/**
 * Resolvedor ESTRICTO — para superficies que EMITEN.
 *
 * Úsalo cuando el dato sale del sistema hacia un tercero: XML de la DIAN, colilla
 * de nómina, archivo bancario, PDF de factura. Un dato fiscal inventado en esos
 * documentos es una afirmación legal falsa, y ante la DIAN un rechazo por dato del
 * emisor cuesta un consecutivo autorizado irrecuperable. Lanzar antes de emitir no
 * cuesta nada.
 *
 * NO lo uses en superficies de LECTURA o EDICIÓN — usa
 * `tryResolveTenantFiscalIdentity`. Ver la nota de asimetría más abajo.
 *
 * POR QUÉ LANZA `VendixHttpException` Y NO UN `Error` PELADO:
 *
 * Un `Error` pelado llega al filtro global sin tipo, y el filtro no puede hacer
 * otra cosa que degradarlo a `SYS_INTERNAL_001` con HTTP 500. Medido en vivo:
 * `GET /store/invoicing/:id/pdf` y `POST /store/invoicing/:id/events` devolvían
 * «Error interno del servidor» en un tenant al que solo le faltaba el municipio
 * DIAN. El diagnóstico —que ya era exacto: NIT, campo ausente y dónde llenarlo—
 * se perdía entero en el trayecto, y quien lo leía concluía que Vendix estaba
 * roto en vez de ir a completar su identidad fiscal.
 *
 * Los tres campos vienen de DATOS DEL TENANT, no de invariantes de programación:
 * ninguno es inalcanzable desde una petición HTTP, así que los tres son 422 y
 * ninguno debe seguir siendo 500. El mensaje se conserva textual —era la parte
 * buena—; lo único que cambia es el vehículo.
 *
 * @throws VendixHttpException `FISCAL_IDENTITY_INCOMPLETE` (HTTP 422) si
 *   `legal_name`, `municipality_code` o `department` son irresolubles, en ese
 *   orden de precedencia. `details.missing` lleva TODOS los huecos, no solo el
 *   que cortó, para que la superficie los pida de una sola vez.
 */
export function resolveTenantFiscalIdentity(
  source: FiscalIdentitySource,
): TenantFiscalIdentity {
  const { identity, missing } = buildFiscalIdentity(source);
  const nit = identity.nit;

  /**
   * Construye la excepción con el contexto completo. `missing_field` es el que
   * cortó (respeta la precedencia histórica) y `missing` es la lista entera.
   */
  const incomplete = (field: MissingFiscalField, detail: string) =>
    new VendixHttpException(ErrorCodes.FISCAL_IDENTITY_INCOMPLETE, detail, {
      nit,
      missing_field: field,
      missing,
      cta: '/admin/fiscal/wizard',
    });

  if (missing.includes('legal_name')) {
    throw incomplete(
      'legal_name',
      `No hay razón social para el NIT ${nit}: se necesita ` +
        `fiscal_data.legal_name, config_name o la fila de la organización.`,
    );
  }
  if (missing.includes('municipality_code')) {
    throw incomplete(
      'municipality_code',
      `No hay municipio DIAN para el NIT ${nit}: se necesita ` +
        `fiscal_data.municipality_code o una dirección con municipality_code.`,
    );
  }
  if (missing.includes('department')) {
    throw incomplete(
      'department',
      `No hay departamento para el NIT ${nit}: se necesita ` +
        `fiscal_data.department o la columna state_province de la dirección. ` +
        `Derivar de municipality_code.slice(0,2) produciría un código numérico ` +
        `en cbc:CountrySubentity, campo de nombre.`,
    );
  }

  return identity;
}

/**
 * Resolvedor PERMISIVO — para superficies que MUESTRAN o EDITAN.
 *
 * ASIMETRÍA LECTURA/EMISIÓN — por qué existen dos y no uno:
 *
 * `vendix-fiscal-scope` § «Predicate Default Rules» ya establece la regla para los
 * predicados fiscales: el default correcto ante datos indeterminados depende de lo
 * que el predicado gobierna, y **nunca se voltea el default de un predicado
 * compartido — se deriva uno nuevo**. Esta función es ese predicado derivado.
 *
 * El checklist fiscal (`fiscal-status.service.ts`) y la sección fiscal del checkout
 * (`subscription-billing-profile.service.ts`) existen precisamente para que el
 * tenant VEA y CORRIJA lo que le falta. Si lanzan cuando falta un dato, el tenant
 * recibe un error en vez de la lista de lo que debe llenar, y no puede cargar su
 * identidad fiscal porque leerla revienta — huevo y gallina. El defecto llegó a
 * producción en ambas superficies al eliminar sus try/catch de forma uniforme.
 *
 * Devuelve `missing` para que la superficie decida: mostrar el hueco, deshabilitar
 * el candado, o bloquear la emisión. Lo que NO debe hacer es leer un campo de
 * `identity` sin haber consultado `missing`.
 */
export function tryResolveTenantFiscalIdentity(
  source: FiscalIdentitySource,
): PartialFiscalIdentity {
  return buildFiscalIdentity(source);
}

/**
 * Proyecta el contrato ancho de identidad fiscal a `DianIssuerData` con los
 * vocabularios DIAN ya traducidos.
 *
 * Es la única traducción DIAN que existe: vive aquí y solo aquí. Los consumidores
 * DIAN (`dian-direct.provider.ts`, `dian-payroll.provider.ts`, `invoice-pdf.service.ts`,
 * `dian-test.service.ts`) consumen este resultado; los consumidores no-DIAN
 * consumen `TenantFiscalIdentity` directo sin pasar por aquí.
 *
 * No lanza por su cuenta: los datos que la proyección necesita ya los exigió
 * `resolveTenantFiscalIdentity` con `FISCAL_IDENTITY_INCOMPLETE` (422). Duplicar
 * la validación acá haría que el mismo hueco saliera con dos códigos distintos
 * según por dónde entrara la petición.
 */
export interface DianIdentityProjection {
  document_type: string;
  trade_name?: string;
  address_line: string;
  city_code: string;
  city_name: string;
  department_code: string;
  department_name: string;
  country_code: string;
  /**
   * '48' responsable de IVA / '49' no responsable. SE CONSERVA TAL CUAL.
   *
   * Es un colapso del dominio a dos estados y por sí solo no puede describir a
   * un responsable únicamente de INC — por eso ahora viaja acompañado de
   * `party_tax_scheme`. No se cambia su forma porque lo leen superficies fuera
   * del XML (la representación gráfica de la factura y las colillas), y
   * ensancharlo aquí rompería su lectura sin arreglar nada suyo.
   */
  tax_regime: '48' | '49';
  /** Responsabilidades crudas del RUT unidas con `;` — alimenta `cbc:TaxLevelCode`. */
  tax_scheme: string;
  person_type: string;
  /** Eje IVA resuelto (casilla 53 con autoridad sobre `tax_regime`). */
  vat_responsible: boolean;
  /** Eje INC resuelto (O-33 afirmativo, O-50 negativo). */
  inc_responsible: boolean;
  /**
   * Par (ID, Name) de `cac:PartyTaxScheme/cac:TaxScheme` — tabla 13.2.6.2.
   * Es el campo que el XML necesita y que `tax_regime` no puede expresar:
   * `01` IVA, `04` INC, `ZA` IVA e INC, `ZZ` No aplica.
   */
  party_tax_scheme: DianPartyTaxScheme;
}

export function projectTenantIdentityToDian(
  identity: TenantFiscalIdentity,
): DianIdentityProjection {
  // Los DOS ejes se leen de UNA sola pasada sobre la casilla 53, para que el
  // '48'/'49' de abajo y el esquema tributario no puedan contar historias
  // distintas sobre el mismo RUT.
  const flags = resolveFiscalResponsibilityFlags(identity);

  return {
    document_type:
      (identity.nit_type && DIAN_DOCUMENT_TYPE_BY_NIT_TYPE[identity.nit_type]) ||
      '31',
    address_line: identity.fiscal_address,
    city_code: identity.municipality_code,
    city_name: identity.city,
    department_code: identity.municipality_code.slice(0, 2),
    department_name: identity.department,
    country_code: identity.country,
    tax_regime: flags.vat_responsible ? '48' : '49',
    tax_scheme: identity.tax_responsibilities.join(';') || 'R-99-PN',
    person_type:
      (identity.person_type &&
        DIAN_PERSON_TYPE_BY_LABEL[identity.person_type.toUpperCase()]) ||
      '1',
    vat_responsible: flags.vat_responsible,
    inc_responsible: flags.inc_responsible,
    party_tax_scheme: resolveDianPartyTaxScheme(flags),
  };
}
