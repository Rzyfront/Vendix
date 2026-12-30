-- QUI-1499 — Recargas de saldo a favor que no llegaron a contabilidad.
--
-- SOLO LECTURA: corre dentro de una transacción READ ONLY y termina en ROLLBACK.
-- No forma parte del deploy ni de las migraciones. Ejecutarla en producción y,
-- sobre todo, registrar lo que encuentre requiere la aprobación de Rafael.
--
-- Hasta esta corrección el asiento se identificaba con la billetera y solo entraba
-- el primero de cada cliente. Desde ella, con el movimiento de la billetera.
--
-- Cómo leerla:
--   en_bandeja = true            el asiento falló y está pendiente en la bandeja de
--                                contabilidad: se reintenta allí, no se registra a mano.
--                                Una falla de antes se guardó por billetera: marca todas
--                                las recargas que le faltan a ese cliente, y reintentarla
--                                registra una sola. Después de reintentar, repetir esta
--                                consulta: las que sigan saliendo no estaban en la bandeja.
--   tienda_con_contabilidad = f  la tienda no tiene ningún asiento: seguramente no
--                                lleva la contabilidad aquí y no le falta nada.
--
-- Un asiento anterior no dice de cuál recarga es: se le asigna la más reciente de
-- ese cliente con el mismo valor, hecha antes que él. Con varias recargas iguales y
-- un asiento reintentado días después puede señalar otra del mismo valor; la
-- cantidad y el total que faltan son los mismos.
--
-- Una recarga recién hecha puede aparecer un instante; repetirla antes de concluir.
--
-- Solo lista recargas. Con la misma falla se perdieron ajustes manuales y saldos por
-- cancelación, y las ventas cobradas solo con billetera no se registraban: no salen
-- aquí. Registrar lo que lista no garantiza que Anticipos de clientes cuadre con la
-- billetera de quien también tuvo alguno de esos.

BEGIN TRANSACTION READ ONLY;

WITH asientos_de_antes AS (
  SELECT recarga.id
  FROM accounting_entries e
  JOIN wallets w ON w.id = e.source_id AND w.organization_id = e.organization_id
  CROSS JOIN LATERAL (
    SELECT wt.id
    FROM wallet_transactions wt
    WHERE wt.wallet_id = w.id
      AND wt.type::text = 'credit' AND wt.state::text = 'completed'
      AND wt.reference_type = 'topup'
      AND wt.amount = e.total_debit
      AND wt.created_at <= e.created_at + INTERVAL '1 minute'
    ORDER BY wt.id DESC
    LIMIT 1
  ) recarga
  WHERE e.source_type = 'wallet.credited'
    AND e.description LIKE '% - topup' -- los ajustes y las cancelaciones usaban el mismo origen
)
SELECT s.id AS tienda_id, s.name AS tienda,
       w.customer_id AS cliente_id,
       wt.id AS recarga_id,
       wt.created_at AS fecha_utc,
       wt.amount AS valor,
       COALESCE(wt.metadata ->> 'payment_method', SUBSTRING(wt.description FROM '^Top-up via ([a-z_]+)'), 'no se sabe') AS medio,
       EXISTS (
         SELECT 1 FROM accounting_entry_failures f
         WHERE f.organization_id = w.organization_id AND f.resolved_at IS NULL
           AND ((f.source_type = 'wallet_transaction.credited' AND f.source_id = wt.id)
             OR (f.source_type = 'wallet.credited' AND f.source_id = w.id))
       ) AS en_bandeja,
       EXISTS (SELECT 1 FROM accounting_entries e WHERE e.store_id = s.id) AS tienda_con_contabilidad,
       SUM(wt.amount) OVER (PARTITION BY s.id) AS falta_en_la_tienda
FROM wallet_transactions wt
JOIN wallets w ON w.id = wt.wallet_id
JOIN stores s ON s.id = w.store_id
WHERE wt.type::text = 'credit' AND wt.state::text = 'completed' AND wt.reference_type = 'topup'
  AND NOT EXISTS (
    SELECT 1 FROM accounting_entries e
    WHERE e.organization_id = w.organization_id
      AND e.source_type = 'wallet_transaction.credited' AND e.source_id = wt.id
  )
  AND wt.id NOT IN (SELECT id FROM asientos_de_antes)
ORDER BY s.id, w.customer_id, wt.id;

ROLLBACK;
