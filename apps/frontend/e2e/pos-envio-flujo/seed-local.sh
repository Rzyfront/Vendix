#!/usr/bin/env bash
# pos-envio-flujo · datos de prueba e2e SOLO para la base LOCAL de Docker.
#
# Idempotente: crea (si faltan) en la tienda Roku (store 10, org 6) los métodos
# de envío E2E, una zona, sus tarifas y dos clientes; y ajusta la industria de
# la tienda y el ajuste «Pedido programado» según los argumentos.
#
#   seed-local.sh --industry retail|service|manufacturing|restaurant --scheduled on|off
#   seed-local.sh --restore      # devuelve industria y ajuste originales
#
# Guardas: el contenedor debe ser `vendix_postgres` del Docker local y el
# vhost vendix.com debe resolver a 127.0.0.1. Nunca producción.
set -euo pipefail

STORE_ID=10
ORG_ID=6
PG_CONTAINER=vendix_postgres
PG_USER=${E2E_PG_USER:-username}
PG_DB=${E2E_PG_DB:-vendix_db}
STATE_DIR=${XDG_STATE_HOME:-$HOME/.cache}/vendix-e2e
INDUSTRY=""
SCHEDULED=""
RESTORE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --industry) INDUSTRY="$2"; shift 2 ;;
    --scheduled) SCHEDULED="$2"; shift 2 ;;
    --restore) RESTORE=1; shift ;;
    *) echo "argumento desconocido: $1" >&2; exit 2 ;;
  esac
done

# --- Guardas: solo local -----------------------------------------------------
host_ip=$(dscacheutil -q host -a name vendix.com 2>/dev/null | awk '/ip_address/ {print $2; exit}')
if [[ "$host_ip" != "127.0.0.1" ]]; then
  echo "ABORTA: vendix.com resuelve a '${host_ip:-?}', no a 127.0.0.1" >&2
  exit 3
fi
docker_host=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)
if [[ "$docker_host" != unix://* ]]; then
  echo "ABORTA: el contexto docker no es local ($docker_host)" >&2
  exit 3
fi

psql_q() { docker exec -i "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 -tA "$@"; }

mkdir -p "$STATE_DIR"
if [[ ! -f "$STATE_DIR/store10.industries" ]]; then
  psql_q -c "select industries::text from stores where id=$STORE_ID" > "$STATE_DIR/store10.industries"
  psql_q -c "select coalesce(settings->'scheduled_orders','null'::jsonb)::text from store_settings where store_id=$STORE_ID" > "$STATE_DIR/store10.scheduled"
fi
if [[ ! -f "$STATE_DIR/store10.general_industries" ]]; then
  psql_q -c "select coalesce(settings->'general'->'industries','null'::jsonb)::text from store_settings where store_id=$STORE_ID" > "$STATE_DIR/store10.general_industries"
fi

if [[ $RESTORE -eq 1 ]]; then
  ind=$(cat "$STATE_DIR/store10.industries")
  sch=$(cat "$STATE_DIR/store10.scheduled")
  gin=$(cat "$STATE_DIR/store10.general_industries" 2>/dev/null || echo null)
  psql_q -v ind="$ind" -v sch="$sch" -v gin="$gin" <<'SQL'
UPDATE stores SET industries = :'ind'::industry_enum[], updated_at = now() WHERE id = 10;
UPDATE store_settings
   SET settings = CASE WHEN :'sch' = 'null' THEN settings - 'scheduled_orders'
                       ELSE jsonb_set(settings, '{scheduled_orders}', :'sch'::jsonb, true) END,
       updated_at = now()
 WHERE store_id = 10;
UPDATE store_settings
   SET settings = CASE WHEN :'gin' = 'null' THEN settings #- '{general,industries}'
                       ELSE jsonb_set(settings, '{general,industries}', :'gin'::jsonb, true) END
 WHERE store_id = 10;
SQL
  rm -f "$STATE_DIR/store10.industries" "$STATE_DIR/store10.scheduled" "$STATE_DIR/store10.general_industries"
  echo "restaurado: industries=$ind"
  exit 0
fi

case "$INDUSTRY" in retail|service|manufacturing|restaurant) ;; *) echo "--industry requerido" >&2; exit 2 ;; esac
case "$SCHEDULED" in on|off) ;; *) echo "--scheduled on|off requerido" >&2; exit 2 ;; esac
enabled=false; [[ "$SCHEDULED" == on ]] && enabled=true

psql_q -v industry="$INDUSTRY" -v enabled="$enabled" <<'SQL'
BEGIN;

-- Industria y ajuste de programados (todos los días, sin antelación mínima).
UPDATE stores SET industries = ARRAY[:'industry']::industry_enum[], updated_at = now() WHERE id = 10;
INSERT INTO store_settings (store_id, settings) VALUES (10, '{}'::jsonb)
  ON CONFLICT (store_id) DO NOTHING;
UPDATE store_settings
   SET settings = jsonb_set(
         jsonb_set(coalesce(settings, '{}'::jsonb), '{general}', coalesce(settings->'general', '{}'::jsonb), true),
         '{general,industries}', jsonb_build_array(:'industry'::text), true),
       updated_at = now()
 WHERE store_id = 10;
UPDATE store_settings
   SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{scheduled_orders}',
         coalesce(settings->'scheduled_orders', '{}'::jsonb) || jsonb_build_object(
           'enabled', :'enabled'::boolean,
           'weekly_schedule', (SELECT jsonb_agg(jsonb_build_object('day_of_week', d, 'start_time', '06:00', 'end_time', '22:00')) FROM generate_series(0, 6) d),
           'slot_duration_minutes', 120,
           'slot_capacity', 50,
           'day_capacity', null,
           'min_lead_time_hours', 0,
           'max_days_ahead', 30), true),
       updated_at = now()
 WHERE store_id = 10;

-- Suscripción local de la tienda al día (una suspendida bloquea el POS).
UPDATE store_subscriptions
   SET state = 'active', current_period_start = now() - interval '1 day',
       current_period_end = now() + interval '30 days', next_billing_at = now() + interval '30 days',
       grace_soft_until = NULL, grace_hard_until = NULL, suspend_at = NULL, lock_reason = NULL,
       updated_at = now()
 WHERE store_id = 10 AND (state <> 'active' OR current_period_end < now() + interval '2 days');

-- Producto simple E2E (sin variantes) con stock amplio en el Showroom (loc 50).
INSERT INTO products (store_id, name, slug, sku, base_price, state, product_type, track_inventory, is_sellable)
SELECT 10, 'E2E Envio Producto', 'e2e-envio-producto', 'E2E-ENVIO-001', 20000, 'active', 'physical', true, true
WHERE NOT EXISTS (SELECT 1 FROM products WHERE store_id = 10 AND slug = 'e2e-envio-producto');
INSERT INTO stock_levels (product_id, location_id, quantity_on_hand, quantity_reserved, quantity_available, cost_per_unit)
SELECT p.id, 50, 100000, 0, 100000, 10000 FROM products p
WHERE p.store_id = 10 AND p.slug = 'e2e-envio-producto'
  AND NOT EXISTS (SELECT 1 FROM stock_levels sl WHERE sl.product_id = p.id AND sl.location_id = 50 AND sl.product_variant_id IS NULL);
UPDATE stock_levels sl SET quantity_on_hand = 100000, quantity_available = 100000 - sl.quantity_reserved, updated_at = now()
  FROM products p
 WHERE sl.product_id = p.id AND p.store_id = 10 AND p.slug = 'e2e-envio-producto' AND sl.quantity_on_hand < 1000;

-- Zona E2E (Riohacha, La Guajira).
INSERT INTO shipping_zones (store_id, name, display_name, countries, regions, cities, zip_codes, is_active, source_type)
SELECT 10, 'E2E Zona Riohacha', 'E2E Zona Riohacha', ARRAY['CO'], ARRAY['La Guajira'], ARRAY['Riohacha'], ARRAY[]::text[], true, 'custom'
WHERE NOT EXISTS (SELECT 1 FROM shipping_zones WHERE store_id = 10 AND name = 'E2E Zona Riohacha');

-- Métodos E2E: recoger, tarifa fija, gratis y por distancia.
INSERT INTO shipping_methods (store_id, name, code, type, is_active, display_order, distance_pricing_enabled, origin_latitude, origin_longitude)
SELECT 10, v.name, v.code, v.type::shipping_method_type_enum, true, v.ord, v.dist, v.lat, v.lng
FROM (VALUES
  ('E2E Recoger en tienda', 'e2e_pickup', 'pickup', 90, false, NULL::numeric, NULL::numeric),
  ('E2E Domicilio tarifa fija', 'e2e_fixed', 'custom', 91, false, NULL, NULL),
  ('E2E Domicilio gratis', 'e2e_free', 'custom', 92, false, NULL, NULL),
  ('E2E Domicilio por distancia', 'e2e_distance', 'own_fleet', 93, true, 11.54444, -72.90722)
) AS v(name, code, type, ord, dist, lat, lng)
WHERE NOT EXISTS (SELECT 1 FROM shipping_methods m WHERE m.store_id = 10 AND m.name = v.name);
UPDATE shipping_methods SET is_active = true WHERE store_id = 10 AND name LIKE 'E2E %';

-- Tarifas por método en la zona E2E.
INSERT INTO shipping_rates (shipping_zone_id, shipping_method_id, name, type, base_cost, is_active, source_type, distance_tiers)
SELECT z.id, m.id, r.rname, r.rtype::shipping_rate_type_enum, r.cost, true, 'custom', r.tiers
FROM (VALUES
  ('E2E Recoger en tienda', 'E2E recoger', 'free', 0::numeric, NULL::jsonb),
  ('E2E Domicilio tarifa fija', 'E2E fija', 'flat', 7000, NULL),
  ('E2E Domicilio gratis', 'E2E gratis', 'free', 0, NULL),
  ('E2E Domicilio por distancia', 'E2E distancia', 'flat', 5000,
     '[{"from_km":0,"to_km":3,"price":6000},{"from_km":3,"to_km":null,"price":11000}]'::jsonb)
) AS r(mname, rname, rtype, cost, tiers)
JOIN shipping_methods m ON m.store_id = 10 AND m.name = r.mname
JOIN shipping_zones z ON z.store_id = 10 AND z.name = 'E2E Zona Riohacha'
WHERE NOT EXISTS (SELECT 1 FROM shipping_rates x WHERE x.shipping_method_id = m.id AND x.shipping_zone_id = z.id);

-- Clientes E2E (con y sin dirección).
INSERT INTO users (username, email, password, state, first_name, last_name, organization_id, document_number, document_type, main_store_id, created_at, updated_at)
SELECT v.username, v.email, '!e2e-no-login', 'active', v.fn, v.ln, 6, v.doc, 'CC', 10, now(), now()
FROM (VALUES
  ('e2e-envio-con', 'e2e-envio-con@roku.vendix.local', 'E2E Cliente', 'ConDireccion', '900000001'),
  ('e2e-envio-sin', 'e2e-envio-sin@roku.vendix.local', 'E2E Cliente', 'SinDireccion', '900000002'),
  ('e2e-envio-nocoords', 'e2e-envio-nocoords@roku.vendix.local', 'E2E Cliente', 'SinCoordenadas', '900000003')
) AS v(username, email, fn, ln, doc)
WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.email = v.email);

INSERT INTO user_roles (user_id, role_id)
SELECT u.id, 8 FROM users u
WHERE u.email LIKE 'e2e-envio-%@roku.vendix.local'
  AND NOT EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 8);

INSERT INTO store_users (store_id, user_id)
SELECT 10, u.id FROM users u
WHERE u.email LIKE 'e2e-envio-%@roku.vendix.local'
  AND NOT EXISTS (SELECT 1 FROM store_users su WHERE su.user_id = u.id AND su.store_id = 10);

-- Dirección guardada con coordenadas (centro de Riohacha) solo para «ConDireccion».
INSERT INTO addresses (store_id, user_id, organization_id, address_line1, city, state_province, country_code, type, is_primary, latitude, longitude)
SELECT 10, u.id, 6, 'Calle 2 # 7-15', 'Riohacha', 'La Guajira', 'CO', 'shipping', true, 11.54419, -72.90698
FROM users u
WHERE u.email = 'e2e-envio-con@roku.vendix.local'
  AND NOT EXISTS (SELECT 1 FROM addresses a WHERE a.user_id = u.id);

-- Dirección SIN coordenadas para «SinCoordenadas» (ADENDA-2 caso a).
INSERT INTO addresses (store_id, user_id, organization_id, address_line1, city, state_province, country_code, type, is_primary)
SELECT 10, u.id, 6, 'Carrera 7 # 12-40', 'Riohacha', 'La Guajira', 'CO', 'shipping', true
FROM users u
WHERE u.email = 'e2e-envio-nocoords@roku.vendix.local'
  AND NOT EXISTS (SELECT 1 FROM addresses a WHERE a.user_id = u.id);

-- Precondiciones fijas: el POS guarda coordenadas geocodificadas en la libreta
-- del cliente; cada corrida vuelve al estado base (con / sin coordenadas).
UPDATE addresses a SET latitude = 11.54419, longitude = -72.90698
  FROM users u WHERE a.user_id = u.id AND u.email = 'e2e-envio-con@roku.vendix.local';
UPDATE addresses a SET latitude = NULL, longitude = NULL
  FROM users u WHERE a.user_id = u.id AND u.email = 'e2e-envio-nocoords@roku.vendix.local';

-- Teléfono de entrega (obligatorio en domicilio) en las direcciones E2E.
UPDATE addresses a SET phone_number = '+573001234567'
  FROM users u
 WHERE a.user_id = u.id AND u.email LIKE 'e2e-envio-%@roku.vendix.local' AND a.phone_number IS NULL;
UPDATE users SET phone = '+573001234567'
 WHERE email LIKE 'e2e-envio-%@roku.vendix.local' AND phone IS NULL;

COMMIT;
SQL

echo "seed-local OK: store=$STORE_ID industry=$INDUSTRY scheduled=$SCHEDULED"
