/** QUI-1467 — correos que avisan y sus cuentas. Solo tipos y constantes. */
export type NoticeSourceStatus = 'pending' | 'active' | 'paused' | 'removed';
/** `status_reason` de la copia de un pago que ya había llegado por otro correo. */
export const DUPLICATE_SOURCE_REASON = 'duplicate_source';

export interface NoticeSource {
  id: number;
  scope: 'store' | 'organization';
  organization_id: number;
  /** `null` solo si `scope` es `organization`. */
  store_id: number | null;
  /** Tiendas que atiende. */
  store_ids: number[];
  /** «Correo del local». */
  name: string;
  /** Normalizado. Vacío mientras no se termina de conectar. */
  email: string;
  /** `pagos-<hex32>@dominio`, uno por correo. Vacío si el entorno no recibe correo. */
  mailbox_address: string;
  /** Códigos de `COLOMBIAN_BANKS`: los de sus cuentas. */
  banks: string[];
  /** Cuentas que avisan ahí. Vacío = falta elegirlas: no se cruza ningún aviso (como hoy). */
  bank_account_ids: number[];
  status: NoticeSourceStatus;
  last_notice_at: string | null;
}
