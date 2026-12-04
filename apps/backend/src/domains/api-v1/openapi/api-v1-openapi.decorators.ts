import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import type { ApiHeaderOptions } from '@nestjs/swagger';
import { ERROR_EXAMPLES } from './api-v1-openapi.examples';

export const IDEMPOTENCY_HEADER: ApiHeaderOptions = {
  name: 'Idempotency-Key',
  required: true,
  description:
    'Obligatoria al crear (1 a 80 caracteres; se recomienda un UUID). Misma llave y mismo cuerpo → mismo documento; otro cuerpo → 409 (con llave de prueba: otro documento simulado).',
};

const DESCRIPTIONS: Record<keyof typeof ERROR_EXAMPLES, string> = {
  401: 'Llave inválida, revocada o vencida.',
  403: '`AUTH_PERM_001` (mensaje «Access denied»): la llave no tiene el scope de la operación. `SUBSCRIPTION_003`/`_004` (solo en `POST`, con cualquier llave): suscripción cancelada, vencida o sin plan; otros bloqueos de suscripción responden 402 o 404 (ver la descripción general). `PLAN_MODULE_NOT_INCLUDED`: al emitir con llave de producción, el plan del comercio no incluye la emisión o venció.',
  404: 'Documento de otro comercio o de otro ambiente (una llave de prueba no ve documentos de producción ni una de producción los simulados), o inexistente.',
  409: 'Idempotency-Key reusada con otro cuerpo o en curso; llave de producción en un comercio sin configuración DIAN de producción.',
  422: 'Validación: details.fields trae los errores por campo.',
  429: 'Más de 120 peticiones por minuto con esta llave.',
};

/** Error responses every `/v1` invoicing route can return, with stable codes. */
export const ApiV1ErrorResponses = () =>
  applyDecorators(
    ...(Object.keys(ERROR_EXAMPLES) as Array<`${keyof typeof ERROR_EXAMPLES}`>).map(
      (status) =>
        ApiResponse({
          status: Number(status),
          description: DESCRIPTIONS[Number(status) as keyof typeof ERROR_EXAMPLES],
          content: {
            'application/json': {
              example: ERROR_EXAMPLES[Number(status) as keyof typeof ERROR_EXAMPLES],
            },
          },
        }),
    ),
  );
