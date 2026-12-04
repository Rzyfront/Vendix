import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { ApiV1Module } from '../api-v1.module';
import { filterFiscalDocument } from './api-v1-openapi.filter';

export {
  API_V1_FISCAL_PATH_PREFIXES,
  API_V1_FISCAL_TAGS,
  filterFiscalDocument,
} from './api-v1-openapi.filter';

/** Where the public invoicing reference is served (P13 = A). */
export const API_V1_FISCAL_DOCS_PATH = 'api-docs/factura-api';

const DESCRIPTION = [
  'API REST de Vendix Factura API: factura electrónica, notas crédito y débito, documento soporte y su nota de ajuste, nómina electrónica y eventos RADIAN de cada comercio, emitidos ante la DIAN desde el software del aliado, y recepción de facturas de sus proveedores.',
  '',
  '**Autenticación:** `Authorization: Bearer <llave del comercio>` (o `X-Api-Key`). Cada llave pertenece a un comercio: el comercio sale de la llave, nunca del cuerpo. Llaves de producción `vdx_live_…` y de prueba `vdx_test_…`.',
  '',
  '**Scopes:** `fiscal:documents:read` (consultar) y `fiscal:documents:write` (emitir, registrar eventos, cargar facturas recibidas y enviar por correo).',
  '',
  '**Idempotencia:** `POST` de documentos exige `Idempotency-Key` (1 a 80 caracteres). La misma llave con el mismo cuerpo devuelve el mismo documento; con otro cuerpo responde 409 (con llave de prueba, otro cuerpo da otro documento simulado).',
  '',
  '**Estado DIAN:** por consulta (`GET …/dian-status`). No hay webhooks en esta versión.',
  '',
  '**Límites:** 120 peticiones por minuto por llave (429 al pasarse); hasta 20 llaves activas por comercio.',
  '',
  '**Errores:** cuerpo `{ error_code, message, details? }` con códigos estables. 400 correo del adquiriente faltante o inválido (`INVOICING_ACQUIRER_EMAIL_REQUIRED`/`_INVALID`, también con llave de prueba) o `:id` no entero con llave de producción; 401 llave inválida o revocada; 403 sin scope (`AUTH_PERM_001`) o plan sin emisión al emitir en producción (`PLAN_MODULE_NOT_INCLUDED`); en `POST` (con cualquier llave) se valida la suscripción del comercio y, si está bloqueada, responde `SUBSCRIPTION_*` con 402 (suspendida, bloqueada, en borrador o plan retirado), 403 (cancelada, vencida o sin plan) o 404 (sin suscripción); las lecturas (`GET`) hoy no se bloquean por suscripción; 404 documento de otro comercio o ambiente; 409 idempotencia, o llave de producción sin configuración DIAN de producción; 422 validación con `details.fields`; 429 límite.',
  '',
  '**Llaves de prueba (`vdx_test_…`): solo simulaciones.** Sirven para probar la integración sin tocar la DIAN. Facturas y notas responden con la misma forma y la misma validación (400/422) que en producción, pero el documento es ficticio y viene marcado: `test: true`, `environment: "test"`, id `test_…`, número `PRUEBA-…` (`PRUEBA-NC-…`, `PRUEBA-ND-…`, `PRUEBA-DS-…`, `PRUEBA-NAS-…`), CUFE `TEST…`, XML con un comentario de simulación y PDF (URL `data:`) con la marca de agua «PRUEBA · SIN VALIDEZ FISCAL». No consume numeración ni resoluciones, no se guarda, no se envía a la DIAN ni por correo (el envío por correo responde `simulated: true`). La misma `Idempotency-Key` con el mismo cuerpo da el mismo documento, y `GET` sobre su id `test_…` (y `/pdf`, `/xml`, `/dian-status`) lo regenera igual. Las notas de prueba se emiten sobre una factura simulada (`related_invoice_id: "test_…"`) y la nota de ajuste sobre un documento soporte simulado. El documento soporte de prueba no crea el proveedor ni registra nada en contabilidad. Las listas con llave de prueba vienen vacías, y una llave de prueba no ve documentos de producción (404). Una llave de producción nunca recibe una simulación. La simulación no consulta la DIAN ni numera, pero en `POST` sí valida la suscripción del comercio. Fuera de eso no consulta sus datos: lo que depende de ellos (cliente por `customer_id`, `resolution_id`, `profile_id`, configuración DIAN de producción, plan con emisión) solo se valida con la llave de producción, así que un cuerpo aceptado en prueba aún puede fallar en producción.',
  '',
  '**Nómina electrónica (`/v1/payroll-documents`):** llega liquidada desde el software del aliado; Vendix no calcula nómina (ni seguridad social, PILA o prestaciones). Valida que cuadre (400 `API_V1_PAYROLL_INCONSISTENT` si los totales o las fechas no coinciden), la numera (`NEA…`) y la envía a la DIAN con el motor de nómina electrónica del ERP. Usa los mismos scopes, idempotencia y simulación de prueba que la factura; las simulaciones de nómina no se guardan (`GET` de su id responde 404).',
  '',
  '**Documento soporte:** compra a un proveedor no obligado a facturar. El adquiriente es el comercio de la llave; el vendedor va en `supplier` (en línea; se reutiliza el proveedor del comercio con el mismo `tax_id` o se crea) o en `supplier_id` (proveedor existente), exactamente uno, y la respuesta lo trae en `supplier` (con `customer` vacío). La llave de producción exige configuración DIAN de producción para documento soporte. La nota de ajuste toma el proveedor del documento original, que debe estar aceptado por la DIAN.',
  '',
  '**Eventos RADIAN (`/v1/invoices/{id}/events`):** consulta y registra ante la DIAN los eventos de una factura del comercio (030 acuse de recibo, 031 reclamo, 032 recibo del bien o servicio, 033 aceptación expresa, 034 aceptación tácita y los de circulación como título valor que ya soporta el ERP), con los mismos códigos, reglas y estados del panel. Un evento ya aceptado no se duplica (409 `DIAN_EVENT_003`). Con llave de prueba se simulan sobre una factura simulada.',
  '',
  '**Facturas recibidas (`/v1/received-invoices`):** carga la factura de un proveedor (XML tal como llegó o JSON ya parseado) a la bandeja de recepción del comercio, con validación de estructura, deduplicación por CUFE o por NIT del emisor + número, y estado de recepción, validación y revisión. No genera asientos contables. Usa los mismos scopes: `fiscal:documents:write` carga y `fiscal:documents:read` consulta (si el usuario de la llave tiene los permisos de recepción del panel).',
  '',
  '**Alcance de v1:** factura de venta, notas crédito y débito, documento soporte y su nota de ajuste, nómina electrónica individual, eventos RADIAN de las facturas emitidas y recepción de facturas de proveedores. Las notas de ajuste de nómina y los eventos sobre facturas recibidas aún no están en esta API.',
].join('\n');

export function buildApiV1FiscalDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Vendix Factura API')
    .setDescription(DESCRIPTION)
    .setVersion('1.0')
    .addServer('/api')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description: 'Llave de API del comercio (vdx_live_… o vdx_test_…).',
      },
      'api-key',
    )
    .build();
  const doc = SwaggerModule.createDocument(app, config, {
    include: [ApiV1Module],
  });
  return filterFiscalDocument(doc);
}

/**
 * Separate from the internal `api-docs`: only `/v1` invoicing, so a partner's
 * developer sees nothing else. Called where the internal docs are set up.
 */
export function setupApiV1FiscalDocs(app: INestApplication): void {
  SwaggerModule.setup(API_V1_FISCAL_DOCS_PATH, app, buildApiV1FiscalDocument(app));
}
