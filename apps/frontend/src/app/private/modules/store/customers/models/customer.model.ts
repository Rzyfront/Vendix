import type { CustomerConsentSource } from '../../../../../shared/constants/marketing-consent.constants';

/** Régimen tributario del cliente (clasificación fiscal "el QUIEN"). Anexo 19. */
export type TaxRegime =
    | 'COMUN'
    | 'SIMPLIFICADO'
    | 'GRAN_CONTRIBUYENTE'
    | 'AUTORRETENEDOR'
    | 'ESPECIAL'
    | 'NO_APLICA';

/** Tipo de persona del cliente. */
export type PersonType = 'NATURAL' | 'JURIDICA';

export interface Customer {
    id: number;
    email: string;
    first_name: string;
    last_name: string;
    legal_name?: string | null;
    phone?: string | null;
    /** Usuario de WhatsApp en esta tienda, sin «@» (QUI-1257). */
    whatsapp_username?: string | null;
    document_type?: string | null;
    document_number?: string | null;
    verification_digit?: string | null;
    ciiu_code?: string | null;
    fiscal_responsibilities?: string[];
    tax_regime?: TaxRegime | null;
    person_type?: PersonType | null;
    is_withholding_agent?: boolean;
    /** Tarifa preferencial del cliente en esta tienda (`null` = sin tarifa). */
    price_tier_id?: number | null;
    /** Permisos de comunicación vigentes (QUI-1217). */
    contact_consent?: boolean;
    smart_ads_consent?: boolean;
    created_at?: string;
    updated_at?: string;
    /**
     * Resumen de compras (solo `findOne`): cuenta las órdenes del cliente en
     * la tienda salvo canceladas, reembolsadas y borradores (QUI-808).
     */
    total_orders?: number;
    total_spend?: number;
    /** Fecha de la última compra válida (`null` = sin compras). */
    last_order_date?: string;
    /** Total de esa última compra (`null` = sin compras). */
    last_order_total?: number | null;
    state?: 'active' | 'inactive';
    /** Foto del cliente (`users.avatar_url`), cuando la tiene. */
    avatar_url?: string | null;
    /** Dirección de envío primaria (backend la incluye solo en `findOne`). */
    addresses?: CustomerAddress[];
    /**
     * Dirección de FACTURACIÓN (`addresses.type = 'billing'`), la que declara
     * la factura electrónica del adquiriente. Opcional y retrocompatible:
     * `GET /store/customers`, `/:id` y `/lookup` la incluyen cuando existe;
     * `null`/ausente ⇒ quien factura cae a `addresses[0]` (envío).
     */
    billing_address?: CustomerAddress | null;
}

/** Subset de `addresses` que devuelve `GET /store/customers/:id`. */
export interface CustomerAddress {
    id: number;
    address_line1?: string | null;
    address_line2?: string | null;
    city?: string | null;
    state_province?: string | null;
    country_code?: string | null;
    postal_code?: string | null;
    phone_number?: string | null;
    latitude?: number | null;
    longitude?: number | null;
    /**
     * Código DANE (Divipola) del municipio → `addresses.municipality_code`.
     * Opcional: toda dirección anterior a su captura lo tiene en NULL. Es el
     * dato que la facturación electrónica exige del adquiriente.
     */
    municipality_code?: string | null;
    type?: string;
    is_primary?: boolean;
    /** Nombre de la sede / establecimiento (`addresses.label`). */
    label?: string | null;
}

/** Cliente existente que devuelve el conflicto por documento (`details.existing_customer`). */
export interface ExistingCustomerSummary {
    id: number;
    first_name?: string | null;
    last_name?: string | null;
    legal_name?: string | null;
    email?: string | null;
    phone?: string | null;
    document_type?: string | null;
    document_number?: string | null;
    person_type?: PersonType | null;
    in_store?: boolean;
    /** S8 — dato(s) por los que coincide con lo que se intentó crear. */
    matched_by?: CustomerMatchField[];
    /** Otros clientes del alcance que también coinciden (p. ej. el correo). */
    other_matches?: CustomerOtherMatch[];
}

export type CustomerMatchField = 'document' | 'email';

export interface CustomerOtherMatch {
    id: number;
    display_name: string;
    matched_by: CustomerMatchField[];
}

/** Respuesta de `POST /store/customers/:id/locations`. */
export interface AddCustomerLocationResult {
    address: CustomerAddress;
    /** `false` ⇒ ya existía una dirección idéntica y no se creó otra. */
    created: boolean;
}

export interface CreateCustomerRequest {
    email: string;
    first_name: string;
    last_name: string;
    legal_name?: string | null;
    phone?: string | null;
    /** Usuario de WhatsApp. Ausente = sin cambio; `null` = quitarlo (QUI-1257). */
    whatsapp_username?: string | null;
    document_type?: string | null;
    document_number?: string | null;
    verification_digit?: string | null;
    ciiu_code?: string | null;
    fiscal_responsibilities?: string[];
    tax_regime?: TaxRegime | null;
    person_type?: PersonType | null;
    is_withholding_agent?: boolean;
    /** Tarifa preferencial del cliente en esta tienda (`null` = sin tarifa). */
    price_tier_id?: number | null;
    /** Ausente = sin cambio. */
    contact_consent?: boolean;
    smart_ads_consent?: boolean;
    consent_source?: CustomerConsentSource;
}

/** Fuente pública que resolvió la identidad externa. */
export type ExternalIdentitySource = 'rues' | 'secop_proveedores' | 'secop_contratos' | 'rnt';

/** Identidad devuelta por `GET /store/customers/lookup/external` (RUES, SECOP II, SECOP contratos o RNT). */
export interface ExternalCustomerIdentity {
    source: ExternalIdentitySource;
    document_type: string;
    document_number: string;
    verification_digit: string | null;
    person_type: 'NATURAL' | 'JURIDICA';
    legal_name: string | null;
    first_name: string | null;
    last_name: string | null;
    registration_status: string | null;
    is_active: boolean;
    last_renewed_year: number | null;
    chamber: string | null;
    source_updated_at: string | null;
    dv_mismatch?: boolean;
    /** Nombre del establecimiento (sólo RNT; NO es el nombre del titular). */
    trade_name?: string | null;
    /** Detalle secundario de la fuente (p. ej. «Último contrato: 2025-03-01»). */
    source_detail?: string | null;
}

export interface ExternalCustomerLookupResult {
    found: boolean;
    unavailable?: boolean;
    identity?: ExternalCustomerIdentity;
}

export interface UpdateCustomerRequest extends Partial<CreateCustomerRequest> { }

export interface CustomerStats {
    total_customers: number;
    active_customers: number;
    new_customers_this_month: number;
    total_revenue: number;
}

export interface CustomerFilters {
    search?: string;
    /** Department name as stored in `addresses.state_province` (DANE catalog). */
    state_province?: string;
    /** City/municipality name as stored in `addresses.city`. */
    city?: string;
    state?: 'active' | 'inactive';
    sort_by?: string;
    sort_order?: 'asc' | 'desc';
    /** Etiqueta del CRM; solo las que existen en la tienda llegan al selector. */
    tag_id?: number;
    /** Segmento del CRM; el backend lo evalua con sus reglas. */
    segment_id?: number;
    /** «Ver lo importado»: `public_id` de la importación que los cargó. */
    import_run?: string;
}

/** Opciones vivas de los filtros del listado (segmento y etiqueta). */
export interface CustomerFilterOptions {
    tags: Array<{ id: number; name: string; color?: string | null; group_name?: string | null }>;
    segments: Array<{ id: number; name: string; count?: number | null }>;
}
