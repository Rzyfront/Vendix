# Seguridad de la tienda: sesiones, accesos y auditoría (QUI-1228, parte P6)

Objetivo: llenar Configuración → Seguridad con datos que ya se guardan, y quitar la pantalla vacía Apariencia.
Rama: `todo/cfg-seg` → PR a `develop`. Entrega: un PR.
Pruebas: `heavy-lock.sh run -- npx jest --runInBand --config jest.isolated.config.js --runTestsByPath <spec>` desde `apps/backend`.

## Historia de usuario

Como dueño o administrador en el panel de la tienda, quiero ver quién tiene sesión abierta, quién intentó entrar y qué se cambió, para cerrar a tiempo un acceso que no reconozco.

## Specs

- S1. Sesiones activas del personal: «persona, dispositivo, lugar aproximado, última actividad».
- S2. «cerrar una, cerrar todas las de una persona o todas menos la mía»; «cerrar una sesión la invalida de verdad».
- S3. «intentos de acceso» y «Reintentos: muestra la regla de bloqueo actual, sin cambiarla».
- S4. «auditoría con filtros por persona, acción y fecha».
- S5. «solo datos de ESTA tienda; quien trabaja en varias tiendas no expone sus otras sesiones».
- S6. «permiso propio para ver y otro para cerrar; nadie sin rango cierra la del dueño; nunca devolver tokens ni huellas».
- S7. «Si el lugar no está guardado, muestra la IP y no inventes la ciudad ni contrates servicios».
- S8. «Quita la pantalla Apariencia, vacía, redirigiendo a la marca del negocio», sin avisos.
- S9. «CERO regresiones: ningún ajuste guardado, permiso ni acceso cambia de valor».

## Tasks

- T1 (S1-S7) Backend `domains/store/security`, permisos `store:security:read` y `store:security:sessions:close`. Inline.
- T2 (S2) Cierre efectivo: motivo `closed_from_security` en JWT y refresh, código `AUTH_SESSION_CLOSED_002`. Inline.
- T3 (S1-S4, S7) Pantalla Seguridad con tres pestañas. Inline.
- T4 (S8) Retiro de Apariencia con redirección a `/admin/settings/general/negocio`. Inline.
- T5 (S5, S6, S9) Verificación independiente: permisos, sesiones y aislamiento por tienda.

## Log

- L1 (2026-12-23). Encargo: «feat(seguridad): Seguridad muestra sesiones, accesos y auditoría de la tienda (QUI-1228)», parte P6 del plan; su alcance textual está citado en Specs.
- Decisión: el lugar sale de la base GeoIP local que ya existe (QUI-1264); si no conoce la IP, se muestra la IP.
- Decisión: la clave `settings_appearance` se conserva en los ajustes guardados y en el editor de módulos (S9).
- Decisión: la migración solo agrega 2 permisos y hasta 6 asignaciones a super_admin, owner y admin.
- Verificación independiente: un defecto, corregido. El aviso `AUTH_SESSION_CLOSED_002` se perdía en `auth.service.refreshToken` y en `REFRESH_END_REASON_CODES`; ahora llega y tiene pruebas en ambos puntos.
- Decisión: el filtro de auditoría solo ofrece acciones que se guardan con la tienda; salir, cambiar contraseña y cambiar permisos hoy se guardan sin ella.
- Decisión: cerrar sesiones funciona con la suscripción bloqueada (`@SkipSubscriptionGate`).
- Decisión: «Seguridad» solo sale en el menú con `store:security:read`; el gerente veía la entrada y habría recibido un rechazo.
- Corrección 1 (revisión r1): la auditoría traduce los códigos de texto libre y deja «Otra acción» / «Otro» para los desconocidos; el filtro «Otra acción» trae todo lo que no tiene opción propia; `payment.attempt` no se muestra porque duplica cada cobro.
- Corrección 1: la tarjeta del celular usa `place`, ya escrito en la fila, porque no llama al `transform` de un valor nulo.
- Decisión: el número de orden solo sale de `metadata.order_id` o de rutas `/flow/`. `resource_id` no sirve: las órdenes de compra también se guardan como `orders`.
- Decisión: «Apariencia» se oculta del editor de módulos (`retired`) y su valor guardado se conserva.
- Límite: entrar a la tienda desde otra tienda o desde la organización no sale en Intentos de acceso; ese ingreso se guarda sin tienda desde antes.
- Límite: la última actividad de un repartidor cambia al entrar o renovar. Tocar `last_used` en cada uso haría fallar la renovación, que se rechaza si hubo uso en los últimos 30 s.
