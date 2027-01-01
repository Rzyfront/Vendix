import { Prisma } from '@prisma/client';
import { SALE_LANE_SQL } from '../../orders/shared/sale-lane.util';
import type { PaymentListSource } from '../payment-validation.types';

/**
 * Quién atiende la orden del pago `u` (QUI-1533): decide la ventana del cruce con el
 * banco. `u.channel` sigue siendo de dónde vino, y es el que se muestra y se filtra.
 */
export const paymentLaneSql = Prisma.sql`(SELECT ${SALE_LANE_SQL} FROM orders o WHERE o.id = u.order_id)`;

/** El pago `u` es de una mesa: verificarlo no emite la factura (mismo criterio que `at_table` al validarlo). */
export const paymentAtTableSql = Prisma.sql`(u.source_type = 'order_payment' AND EXISTS (
  SELECT 1 FROM payments tp
  WHERE tp.id = u.source_id AND tp.gateway_response ->> 'table_session_id' IS NOT NULL
    AND (tp.gateway_response #>> '{metadata,awaiting_bank}' = 'true' OR tp.gateway_response -> 'reported_payment' IS NOT NULL)
))`;

/** Orígenes que Pagos ya sumaba en «Recibido»; los demás solo aparecen para verificarse. */
export const LISTED_BEFORE_VERIFICATION: readonly PaymentListSource[] = [
  'order_payment',
  'payment_request',
  'layaway_payment',
  'lodging_payment',
];

/**
 * Desde cuándo se verifican las transferencias ya cobradas (QUI-1488). Sin la fila
 * no se verifica ninguna: la comparación con NULL nunca se cumple.
 */
const SINCE = Prisma.sql`(SELECT started_at AT TIME ZONE 'UTC' FROM transfer_verification_rollout WHERE id = 1)`;

/** Medio de un abono de Cartera o de una recarga de saldo: es texto libre (la pantalla, Vex y los flujos). */
const TRANSFER_TEXT = '(transfer|nequi|daviplata|consignaci|bre-?b)';

/**
 * Estado de verificación de un dinero YA cobrado (QUI-1488). `collected` dice si
 * falta compararlo con el banco; `at` es cuándo se cobró, en UTC sin zona. Un «No
 * llegó» anterior al cobro no cuenta: era de otro intento.
 */
const collectedState = (collected: Prisma.Sql, at: Prisma.Sql): Prisma.Sql => Prisma.sql`
  CASE
    WHEN r.status::text = 'validated' THEN 'validated'
    WHEN ${collected} THEN
      CASE WHEN r.status::text = 'rejected' AND r.rejected_at >= (${at} AT TIME ZONE 'UTC') THEN 'rejected' ELSE 'pending' END
    ELSE 'not_required'
  END`;

const records = (storeId: number, source: PaymentListSource, id: Prisma.Sql): Prisma.Sql => Prisma.sql`
  LEFT JOIN payment_validation_records r
    ON r.store_id = ${storeId} AND r.source_type = ${source} AND r.source_id = ${id}`;

const RECORD_COLUMNS = Prisma.sql`
  (r.validated_at AT TIME ZONE 'UTC'), (r.rejected_at AT TIME ZONE 'UTC'),
  CASE WHEN r.status::text = 'validated' THEN r.validation_source::text END`;

/**
 * Un SELECT por origen con las mismas columnas y el scope de tienda explícito
 * (`$queryRaw` no pasa por el cliente con alcance). Es la única fuente de los pagos
 * que se verifican: lista y cola de Pagos, cruce con el banco, validación
 * automática, alerta, «Plata protegida» y cierre de caja.
 *
 * `collected`: transferencia ya cobrada que se compara con el banco. Su estado de
 * dinero (`state`) no depende de la verificación.
 */
export function paymentSourceSql(storeId: number): Prisma.Sql {
  // Lo aplicado de un anticipo o una retención ya entró antes: se verifica donde entró.
  // En un folio, lo aplicado trae `source`; lo que cobra la recepción no, y se verifica aquí.
  const orderCollected = Prisma.sql`(
    p.created_at >= ${SINCE}
    AND p.state::text IN ('succeeded', 'captured', 'partially_refunded')
    AND sys.type::text = 'bank_transfer'
    AND p.gateway_response -> 'service_deposit' IS NULL
    AND p.gateway_response #>> '{lodging_folio,source}' IS NULL
    AND p.gateway_response -> 'scheduled_order_retention' IS NULL
    AND p.gateway_response #>> '{service_rental,payment_request_id}' IS NULL
  )`;
  const orderPayments = Prisma.sql`
    SELECT
      'order_payment'::text AS source_type, p.id AS source_id,
      o.id AS order_id, o.order_number::text AS origin_number,
      NULL::int AS payment_request_id, NULL::int AS layaway_plan_id, NULL::int AS reservation_id,
      u.id AS customer_id,
      COALESCE(NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), o.customer_alias::text) AS customer_name,
      u.email::text AS customer_email, u.document_number::text AS customer_document,
      sys.type::text AS method_type,
      COALESCE(NULLIF(BTRIM(spm.display_name), ''), sys.display_name, sys.name)::text AS method_name,
      ba.id AS bank_account_id, ba.name::text AS bank_account_name, ba.account_number::text AS bank_account_number,
      p.amount::numeric AS amount, p.currency::text AS currency, p.state::text AS state,
      CASE
        WHEN r.status::text = 'validated' THEN 'validated'
        WHEN p.state::text = 'pending' AND sys.id IS NOT NULL
          -- D15: solo transferencias (mismo criterio que isValidatableTransfer).
          AND sys.type::text = 'bank_transfer'
          AND sys.processing_mode::text <> 'ON_DELIVERY'
          -- QUI-1488: el pago del comensal que espera al banco se verifica con la cuenta de la mesa abierta.
          AND (o.state::text = 'pending_payment'
            OR (p.gateway_response ->> 'table_session_id' IS NOT NULL
                AND (p.gateway_response #>> '{metadata,awaiting_bank}' = 'true'
                  OR p.gateway_response -> 'reported_payment' IS NOT NULL)
                AND o.state::text NOT IN ('cancelled', 'refunded'))
            -- QUI-1519: aviso de pago de una orden sin mesa.
            OR (p.gateway_response -> 'reported_payment' IS NOT NULL AND o.state::text = 'created'))
          AND (r.id IS NULL OR r.status::text = 'pending'
            OR (r.status::text = 'rejected' AND p.receipt_uploaded_at IS NOT NULL
                AND (p.receipt_uploaded_at AT TIME ZONE 'UTC') > r.rejected_at))
          THEN 'pending'
        WHEN COALESCE(${orderCollected}, FALSE)
          THEN ${collectedState(Prisma.sql`TRUE`, Prisma.sql`COALESCE(p.paid_at, p.created_at)`)}
        -- Rechazado y luego cobrado por «Registrar pago»: manda el estado real.
        WHEN r.status::text = 'rejected' AND p.state::text NOT IN ('succeeded', 'captured') THEN 'rejected'
        ELSE 'not_required'
      END AS validation_state,
      (p.receipt_s3_key IS NOT NULL) AS has_receipt, p.receipt_s3_key::text AS receipt_s3_key,
      p.receipt_uploaded_at AS receipt_uploaded_at,
      o.channel::text AS channel,
      COALESCE(p.transaction_id, p.gateway_reference)::text AS reference,
      CONCAT_WS(' ', p.transaction_id, p.gateway_reference) AS search_refs,
      o.state::text AS order_state,
      p.created_at AS created_at, p.paid_at AS paid_at, p.created_at AS registered_at,
      (r.validated_at AT TIME ZONE 'UTC') AS validated_at,
      (r.rejected_at AT TIME ZONE 'UTC') AS rejected_at,
      CASE WHEN r.status::text = 'validated' THEN r.validation_source::text END AS validation_source,
      COALESCE(${orderCollected}, FALSE) AS collected, o.id AS origin_id
    FROM payments p
    JOIN orders o ON o.id = p.order_id
    LEFT JOIN users u ON u.id = o.customer_id
    LEFT JOIN store_payment_methods spm ON spm.id = p.store_payment_method_id
    LEFT JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
    LEFT JOIN bank_accounts ba ON ba.id = p.bank_account_id
    LEFT JOIN payment_validation_records r
      ON r.store_id = ${storeId} AND r.source_type = 'order_payment' AND r.source_id = p.id
    WHERE o.store_id = ${storeId}
  `;

  // El que pagó por el enlace en línea ya lo confirmó la pasarela.
  const requestCollected = Prisma.sql`(
    pr.status::text = 'paid' AND pr.transfer_submitted_at IS NOT NULL
    AND (pr.created_at AT TIME ZONE 'UTC') >= ${SINCE}
    AND NOT EXISTS (SELECT 1 FROM payment_links pl WHERE pl.id = pr.payment_link_id AND pl.status::text = 'paid')
  )`;
  const paymentRequests = Prisma.sql`
    SELECT
      'payment_request'::text, pr.id,
      NULL::int, pr.purpose::text,
      pr.id, NULL::int, NULL::int,
      u.id,
      NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
      u.email::text, u.document_number::text,
      COALESCE(sys.type::text, CASE WHEN pr.transfer_submitted_at IS NOT NULL THEN 'bank_transfer' END),
      COALESCE(NULLIF(BTRIM(spm.display_name), ''), sys.display_name, sys.name)::text,
      NULL::int, NULL::text, NULL::text,
      pr.amount::numeric, pr.currency::text,
      CASE pr.status::text
        WHEN 'paid' THEN 'succeeded'
        WHEN 'expired' THEN 'cancelled'
        WHEN 'cancelled' THEN 'cancelled'
        ELSE 'pending'
      END,
      CASE
        WHEN r.status::text = 'validated' THEN 'validated'
        WHEN pr.status::text = 'awaiting_confirmation'
          AND (r.id IS NULL OR r.status::text = 'pending'
            OR (r.status::text = 'rejected' AND pr.transfer_submitted_at IS NOT NULL
                AND pr.transfer_submitted_at > r.rejected_at))
          THEN 'pending'
        WHEN COALESCE(${requestCollected}, FALSE)
          THEN ${collectedState(Prisma.sql`TRUE`, Prisma.sql`(COALESCE(pr.paid_at, pr.transfer_submitted_at) AT TIME ZONE 'UTC')`)}
        WHEN r.status::text = 'rejected' AND pr.status::text <> 'paid' THEN 'rejected'
        ELSE 'not_required'
      END,
      (pr.transfer_receipt_s3_key IS NOT NULL), pr.transfer_receipt_s3_key::text,
      (pr.transfer_submitted_at AT TIME ZONE 'UTC'),
      NULL::text,
      pr.transfer_reference::text,
      COALESCE(pr.transfer_reference, '')::text,
      NULL::text,
      (pr.created_at AT TIME ZONE 'UTC'), (pr.paid_at AT TIME ZONE 'UTC'),
      (COALESCE(pr.transfer_submitted_at, pr.created_at) AT TIME ZONE 'UTC'),
      ${RECORD_COLUMNS},
      COALESCE(${requestCollected}, FALSE), pr.id
    FROM payment_requests pr
    LEFT JOIN service_deposits sd ON sd.payment_request_id = pr.id AND sd.store_id = ${storeId}
    LEFT JOIN users u ON u.id = sd.customer_id
    LEFT JOIN store_payment_methods spm ON spm.id = pr.transfer_store_payment_method_id
    LEFT JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
    LEFT JOIN payment_validation_records r
      ON r.store_id = ${storeId} AND r.source_type = 'payment_request' AND r.source_id = pr.id
    WHERE pr.store_id = ${storeId}
  `;

  // El abono pagado por solicitud se verifica en su solicitud.
  const layawayCollected = Prisma.sql`COALESCE(
    lp.created_at >= ${SINCE} AND lp.state::text IN ('succeeded', 'captured', 'partially_refunded')
    AND sys.type::text = 'bank_transfer' AND COALESCE(lp.transaction_id, '') NOT LIKE 'payment_request:%', FALSE)`;
  const layawayPayments = Prisma.sql`
    SELECT
      'layaway_payment'::text, lp.id,
      NULL::int, pl.plan_number::text,
      NULL::int, pl.id, NULL::int,
      u.id,
      NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
      u.email::text, u.document_number::text,
      sys.type::text,
      COALESCE(NULLIF(BTRIM(spm.display_name), ''), sys.display_name, sys.name)::text,
      NULL::int, NULL::text, NULL::text,
      lp.amount::numeric, lp.currency::text, lp.state::text,
      ${collectedState(layawayCollected, Prisma.sql`COALESCE(lp.paid_at, lp.created_at)`)},
      FALSE, NULL::text, NULL::timestamp,
      NULL::text,
      lp.transaction_id::text,
      COALESCE(lp.transaction_id, '')::text,
      NULL::text,
      lp.created_at, lp.paid_at, lp.created_at,
      ${RECORD_COLUMNS},
      ${layawayCollected}, pl.id
    FROM layaway_payments lp
    JOIN layaway_plans pl ON pl.id = lp.layaway_plan_id
    LEFT JOIN users u ON u.id = pl.customer_id
    LEFT JOIN store_payment_methods spm ON spm.id = lp.store_payment_method_id
    LEFT JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
    ${records(storeId, 'layaway_payment', Prisma.sql`lp.id`)}
    WHERE pl.store_id = ${storeId}
  `;

  const lodgingCollected = Prisma.sql`COALESCE(
    lp.created_at >= ${SINCE} AND lp.status::text = 'completed'
    AND lp.method::text = 'bank_transfer' AND COALESCE(lp.transaction_id, '') NOT LIKE 'payment_request:%', FALSE)`;
  const lodgingPayments = Prisma.sql`
    SELECT
      'lodging_payment'::text, lp.id,
      NULL::int, lr.reservation_number::text,
      NULL::int, NULL::int, lr.id,
      u.id,
      NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
      u.email::text, u.document_number::text,
      lp.method::text, lp.method::text,
      NULL::int, NULL::text, NULL::text,
      lp.amount::numeric, NULL::text,
      CASE lp.status::text
        WHEN 'completed' THEN 'succeeded'
        WHEN 'cancelled' THEN 'cancelled'
        ELSE 'pending'
      END,
      ${collectedState(lodgingCollected, Prisma.sql`COALESCE(lp.paid_at, lp.created_at)`)},
      FALSE, NULL::text, NULL::timestamp,
      NULL::text,
      lp.transaction_id::text,
      COALESCE(lp.transaction_id, '')::text,
      NULL::text,
      lp.created_at, lp.paid_at, lp.created_at,
      ${RECORD_COLUMNS},
      ${lodgingCollected}, lr.id
    FROM lodging_reservation_payments lp
    JOIN lodging_reservations lr ON lr.id = lp.reservation_id
    LEFT JOIN users u ON u.id = lr.customer_id
    ${records(storeId, 'lodging_payment', Prisma.sql`lp.id`)}
    WHERE lp.store_id = ${storeId}
  `;

  // Los cinco que siguen no estaban en la lista: solo entran para verificarse.
  const lodgingDeposits = Prisma.sql`
    SELECT
      'lodging_deposit'::text, ld.id,
      NULL::int, lr.reservation_number::text,
      NULL::int, NULL::int, lr.id,
      u.id,
      NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
      u.email::text, u.document_number::text,
      'bank_transfer'::text, COALESCE(NULLIF(BTRIM(spm.display_name), ''), 'Transferencia')::text,
      NULL::int, NULL::text, NULL::text,
      ld.amount::numeric, NULL::text, 'succeeded'::text,
      ${collectedState(Prisma.sql`TRUE`, Prisma.sql`ld.created_at`)},
      FALSE, NULL::text, NULL::timestamp,
      NULL::text, NULL::text, ''::text, NULL::text,
      ld.created_at, ld.created_at, ld.created_at,
      ${RECORD_COLUMNS},
      TRUE, lr.id
    FROM lodging_deposits ld
    JOIN lodging_reservations lr ON lr.id = ld.reservation_id
    LEFT JOIN users u ON u.id = lr.customer_id
    LEFT JOIN store_payment_methods spm ON spm.id = ld.store_payment_method_id
    ${records(storeId, 'lodging_deposit', Prisma.sql`ld.id`)}
    WHERE ld.store_id = ${storeId} AND ld.created_at >= ${SINCE}
      AND ld.kind::text = 'received' AND ld.status::text = 'completed' AND ld.method = 'bank_transfer'
  `;

  const serviceDeposits = Prisma.sql`
    SELECT
      'service_deposit'::text, sd.id,
      NULL::int, bk.booking_number::text,
      NULL::int, NULL::int, NULL::int,
      u.id,
      NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
      u.email::text, u.document_number::text,
      'bank_transfer'::text, COALESCE(NULLIF(BTRIM(spm.display_name), ''), 'Transferencia')::text,
      ba.id, ba.name::text, ba.account_number::text,
      sd.amount::numeric, NULL::text, 'succeeded'::text,
      ${collectedState(Prisma.sql`TRUE`, Prisma.sql`(sd.created_at AT TIME ZONE 'UTC')`)},
      FALSE, NULL::text, NULL::timestamp,
      NULL::text, NULL::text, ''::text, NULL::text,
      (sd.created_at AT TIME ZONE 'UTC'), (sd.created_at AT TIME ZONE 'UTC'), (sd.created_at AT TIME ZONE 'UTC'),
      ${RECORD_COLUMNS},
      TRUE, sd.booking_id
    FROM service_deposits sd
    LEFT JOIN bookings bk ON bk.id = sd.booking_id AND bk.store_id = ${storeId}
    LEFT JOIN users u ON u.id = sd.customer_id
    LEFT JOIN store_payment_methods spm ON spm.id = sd.store_payment_method_id
    LEFT JOIN bank_accounts ba ON ba.id = sd.bank_account_id
    ${records(storeId, 'service_deposit', Prisma.sql`sd.id`)}
    WHERE sd.store_id = ${storeId} AND (sd.created_at AT TIME ZONE 'UTC') >= ${SINCE}
      AND sd.kind::text = 'received' AND sd.status::text = 'completed' AND sd.method = 'bank_transfer'
      AND sd.payment_request_id IS NULL
  `;

  // Un abono devuelto por completo ya no se compara con el banco, igual que en una orden.
  const receivableReturned = Prisma.sql`EXISTS (
    SELECT 1 FROM refunds rf WHERE rf.ar_payment_id = ap.id AND rf.state::text = 'completed' AND rf.amount >= ap.amount)`;
  // Con «payment_id» el dinero ya está en «payments».
  const receivablePayments = Prisma.sql`
    SELECT
      'ar_payment'::text, ap.id,
      NULL::int, ar.document_number::text,
      NULL::int, NULL::int, NULL::int,
      u.id,
      NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
      u.email::text, u.document_number::text,
      'bank_transfer'::text, 'Transferencia'::text,
      NULL::int, NULL::text, NULL::text,
      ap.amount::numeric, ar.currency::text,
      CASE WHEN ${receivableReturned} THEN 'refunded' ELSE 'succeeded' END,
      ${collectedState(Prisma.sql`NOT ${receivableReturned}`, Prisma.sql`ap.created_at`)},
      FALSE, NULL::text, NULL::timestamp,
      NULL::text, ap.reference::text, COALESCE(ap.reference, '')::text, NULL::text,
      ap.created_at, ap.created_at, ap.created_at,
      ${RECORD_COLUMNS},
      NOT ${receivableReturned}, ar.id
    FROM ar_payments ap
    JOIN accounts_receivable ar ON ar.id = ap.accounts_receivable_id
    LEFT JOIN users u ON u.id = ar.customer_id
    ${records(storeId, 'ar_payment', Prisma.sql`ap.id`)}
    WHERE ar.store_id = ${storeId} AND ap.created_at >= ${SINCE}
      AND ap.payment_id IS NULL AND ap.payment_method ~* ${TRANSFER_TEXT}
  `;

  // Con orden, lo que cobra la ruta ya está en «payments».
  const stopAmount = Prisma.sql`
    CASE WHEN st.payment_breakdown ->> 'transfer' IS NOT NULL THEN (st.payment_breakdown ->> 'transfer')::numeric
         WHEN st.payment_method ~* ${TRANSFER_TEXT} THEN st.collected_amount::numeric ELSE 0 END`;
  const routeStops = Prisma.sql`
    SELECT
      'route_stop'::text, st.id,
      NULL::int, dn.dispatch_number::text,
      NULL::int, NULL::int, NULL::int,
      dn.customer_id, dn.customer_name::text, NULL::text, dn.customer_tax_id::text,
      'bank_transfer'::text, 'Transferencia'::text,
      NULL::int, NULL::text, NULL::text,
      ${stopAmount}, dn.currency::text, 'succeeded'::text,
      ${collectedState(Prisma.sql`TRUE`, Prisma.sql`st.settled_at`)},
      FALSE, NULL::text, NULL::timestamp,
      NULL::text, NULL::text, ''::text, NULL::text,
      st.settled_at, st.settled_at, st.settled_at,
      ${RECORD_COLUMNS},
      TRUE, st.route_id
    FROM dispatch_route_stops st
    JOIN dispatch_notes dn ON dn.id = st.dispatch_note_id
    ${records(storeId, 'route_stop', Prisma.sql`st.id`)}
    WHERE dn.store_id = ${storeId} AND dn.order_id IS NULL AND st.settled_at >= ${SINCE}
      AND ${stopAmount} > 0
  `;

  // Una recarga anterior a QUI-1499 no guardó su medio: no se verifica.
  const walletTopUps = Prisma.sql`
    SELECT
      'wallet_topup'::text, wt.id,
      NULL::int, NULL::text,
      NULL::int, NULL::int, NULL::int,
      u.id,
      NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
      u.email::text, u.document_number::text,
      'bank_transfer'::text, 'Transferencia'::text,
      NULL::int, NULL::text, NULL::text,
      wt.amount::numeric, w.currency::text, 'succeeded'::text,
      ${collectedState(Prisma.sql`TRUE`, Prisma.sql`wt.created_at`)},
      FALSE, NULL::text, NULL::timestamp,
      NULL::text, (wt.metadata ->> 'reference')::text, COALESCE(wt.metadata ->> 'reference', '')::text, NULL::text,
      wt.created_at, wt.created_at, wt.created_at,
      ${RECORD_COLUMNS},
      TRUE, w.customer_id
    FROM wallet_transactions wt
    JOIN wallets w ON w.id = wt.wallet_id
    LEFT JOIN users u ON u.id = w.customer_id
    ${records(storeId, 'wallet_topup', Prisma.sql`wt.id`)}
    WHERE w.store_id = ${storeId} AND wt.created_at >= ${SINCE}
      AND wt.type::text = 'credit' AND wt.state::text = 'completed' AND wt.reference_type = 'topup'
      AND wt.metadata ->> 'payment_method' ~* ${TRANSFER_TEXT}
  `;

  return Prisma.sql`
    WITH src AS (
      ${orderPayments} UNION ALL ${paymentRequests}
      UNION ALL ${layawayPayments} UNION ALL ${lodgingPayments}
      UNION ALL ${lodgingDeposits} UNION ALL ${serviceDeposits}
      UNION ALL ${receivablePayments} UNION ALL ${routeStops}
      UNION ALL ${walletTopUps}
    ),
    u AS (SELECT src.*, COALESCE(src.paid_at, src.created_at) AS effective_at FROM src)
  `;
}
