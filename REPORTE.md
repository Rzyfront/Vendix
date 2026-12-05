# REPORTE · Nómina por API: reintentos con la misma llave (P2-1 y P2-2 de la revisión de #1650)

Rama `fix/nomina-api-reintentos` desde `origin/develop` (db7632dad). PR a develop, sin merge. Sin migraciones.

## Historias de usuario

**P2-1.** Como aliado que emite nómina por `POST /api/v1/payroll-documents`, quiero que si el servidor se cae a mitad de la emisión, reintentar con la misma `Idempotency-Key` termine ese mismo documento (número y envío a la DIAN), para no quedarme con un documento huérfano en `pending` sin número ni tener que emitir otro.

**P2-2.** Como el mismo aliado, quiero que si el envío falló (sin certificado, caída de conexión con la DIAN), reintentar con la misma llave vuelva a enviar el mismo documento y me dé el estado nuevo, para no tener que cambiar de llave ni duplicar el comprobante; y si la DIAN lo rechazó por datos inválidos, que la misma llave me siga devolviendo ese rechazo sin reenviar.

### Cómo probarlo (curl con llave `vdx_live_…` del comercio)

1. Sin configuración DIAN de nómina activa (o sin certificado en producción), `POST /api/v1/payroll-documents` con `Idempotency-Key: k1` y el cuerpo de ejemplo de `docs/api/factura-api.md`. Se ve: 201, `status: error`, `number: NEA<id>`, el motivo en `emission.message`.
2. Activar la configuración y repetir el mismo `POST` con `k1`. Se ve: 200, **el mismo `id` y `number`**, `status: accepted`, `idempotency_replayed: true`, `emission.success: true`. `GET /api/v1/payroll-documents` muestra un solo documento.
3. Un documento que la DIAN rechazó (`status: rejected`): repetir con su llave. Se ve: 200, el mismo rechazo, sin nuevo envío (el `dian_message` no cambia).
4. Un cuerpo que no cuadra (400 `API_V1_PAYROLL_INCONSISTENT`) repetido con la misma llave: el mismo 400, nada creado.
5. Caída simulada (fila `pending` sin número o numerada sin enviar, con más de 5 minutos): repetir con la llave. Se ve: el mismo documento numerado y enviado. Si la fila es reciente (primer intento en curso), responde 409 `API_V1_IDEMPOTENCY_IN_PROGRESS` o el documento en `pending`, sin reenviar.

### Criterios de aceptación
- Un solo documento por llave en todos los casos; el número nunca cambia.
- `error` → la misma llave reintenta y actualiza el estado (y el mensaje si vuelve a fallar).
- `rejected` (datos inválidos para la DIAN) y 400/422 del cuerpo → misma respuesta, sin reenviar.
- Dos reintentos simultáneos de un `error`: solo uno reenvía.

## Notas técnicas
- `ApiV1PayrollService.resume`: los tres caminos que encuentran un documento existente (replay de idempotencia, segunda barrera por llave, carrera P2002) pasan por él. Retoma solo `error`, o `pending` sin `sent_at` y sin tocar por más del TTL de idempotencia (5 min), con un `updateMany` condicional como reclamo atómico; luego numera si falta (`assignNumber`) y envía (`emit`) sobre la misma fila.
- "Error de validación": el motor DSPNE solo lanza errores de configuración, certificado, firma o conexión (el builder no lanza); los datos inválidos llegan como rechazo DIAN (`rejected`) o como 400/422 antes de crear nada. Por eso `error` se reintenta y `rejected` no.
- Guía `docs/api/factura-api.md` actualizada (sección Nómina electrónica).
- Limitación conocida (fuera de alcance): si el primer envío llegó a la DIAN pero la respuesta se perdió (timeout), el reenvío con el mismo número puede volver como rechazo por documento ya procesado.

## Verificación
- `npx jest --runInBand --config jest.isolated.config.js src/domains/api-v1/api-v1-payroll.controller.spec.ts`: 44/44 (8 nuevos).
- RED contra el servicio de develop: fallan los 5 de reintento; pasan los 3 que fijan "no reenviar" (rechazo DIAN, 400 del cuerpo, pendiente reciente).
- `test:path` con ts-jest por defecto muere por OOM (conocido, Prisma .d.ts); se usó la config aislada que usa CI.

Risk: item 4 (reclamo concurrente de la fila al reintentar) y área fiscal DIAN.
