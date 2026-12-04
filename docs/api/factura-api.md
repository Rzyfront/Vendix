# Vendix Factura API — guía del aliado

API REST para que el software de un aliado emita, ante la DIAN, la factura electrónica y las notas crédito y débito de cada uno de sus comercios.

- **Referencia interactiva (OpenAPI):** `https://<host-de-vendix>/api-docs/factura-api`. Se genera del código, así que es la fuente de verdad de campos y ejemplos.
- **URL base:** `https://<host-de-vendix>/api/v1`.
- **Alcance de v1:** factura de venta, nota crédito y nota débito. El documento soporte y la nómina electrónica aún no están en esta API: hoy se configuran en el panel (ver «Configurar DIAN»), pero no se emiten por `/v1`.

## 1. Flujo del aliado en el panel

1. **Registro como aliado.** Durante el alta, la organización elige el plan de Vendix Factura API. Si el plan tiene términos, debe aceptarlos. También acepta los Términos y la Política de privacidad de la plataforma. La organización queda como aliado, sin tienda propia ni periodo de prueba. Los planes de API no incluyen funciones de IA.
2. **Comercios.** En el panel, entra a **Comercios** y crea uno con NIT, razón social, régimen, correo y teléfono. Cada comercio paga su propio plan de API desde su ficha.
3. **Configurar DIAN.** En **Configurar DIAN** eliges el comercio y completas sus cuatro ejes: factura, documento soporte, nómina y documento equivalente. Cada eje incluye certificado, numeración (resoluciones), set de pruebas y paso a producción.
4. **Llaves.** En **Llaves** (o en la ficha del comercio), crea las llaves del comercio:
   - **Prueba** (`vdx_test_…`): simulación pura. No consume numeración ni resoluciones, no guarda nada y no envía nada a la DIAN ni por correo. No necesita configuración DIAN.
   - **Producción** (`vdx_live_…`): emite de verdad. Exige que el comercio tenga una configuración DIAN de producción marcada como predeterminada y un plan de API vigente.
   - Scopes: `fiscal:documents:read` (consultar) y `fiscal:documents:write` (emitir y enviar por correo).
   - Vencimiento opcional de 1 a 730 días. Hay un máximo de 20 llaves activas por comercio.
   - El secreto se muestra **una sola vez**: guárdalo. Si se pierde, revoca la llave y crea otra.
5. **Documentos.** En **Documentos** ves lo emitido por todos tus comercios y descargas su PDF y su XML. Puedes filtrar por comercio, tipo, estado DIAN y fechas (`AAAA-MM-DD`). Hoy esta vista no incluye la nómina.
6. **Baja de un comercio.** En la ficha del comercio puedes descargar el ZIP de sus documentos y darlo de baja. Un comercio dado de baja no admite llaves nuevas.

### Endpoints del panel (sesión JWT del aliado, no llave de API)

| Acción | Método y ruta (`/api/…`) |
| --- | --- |
| Listar o crear comercios | `GET`, `POST organization/api-partner/merchants` |
| Ficha del comercio | `GET organization/api-partner/merchants/:id` |
| Llaves del comercio | `GET`, `POST organization/stores/:storeId/api-keys` · `DELETE organization/stores/:storeId/api-keys/:id` |
| Configurar DIAN | `organization/api-partner/merchants/:merchantId/invoicing/…` (dian-config, fiscal-readiness, resolutions) |
| Documentos | `GET organization/api-partner/documents`, `/:id`, `/:id/pdf`, `/:id/xml` |
| Baja y ZIP | `GET …/merchants/:storeId/offboarding` · `POST …/merchants/:storeId/offboard` · `GET …/merchants/:storeId/documents.zip` |

Cuerpo para crear una llave:

```json
{ "name": "ERP producción", "scopes": ["fiscal:documents:read", "fiscal:documents:write"], "environment": "live", "expires_in_days": 365 }
```

`environment` es `live` o `test`. Los scopes de Flujos (`workflows:*`) no se aceptan aquí y responden 400 `API_KEY_SCOPE_INVALID`.

## 2. Autenticación

Cada petición lleva la llave del comercio:

```
Authorization: Bearer vdx_live_ab12cd_<secreto>
```

También se acepta el header `X-Api-Key: <llave>`. La llave identifica al comercio: el comercio nunca se envía en el cuerpo. Si el cuerpo trae `store_id` u `organization_id`, la API responde 422.

## 3. Endpoints de emisión y consulta

| Método y ruta (`/api/v1/…`) | Scope | Qué hace |
| --- | --- | --- |
| `POST invoices` | write | Crea la factura y la envía a la DIAN. Exige `Idempotency-Key`. |
| `GET invoices` | read | Lista paginada (`page`, `limit` ≤ 100, `status`, `date_from`, `date_to`). |
| `GET invoices/:id` | read | Detalle de la factura. |
| `GET invoices/:id/pdf` | read | PDF de la factura. |
| `GET invoices/:id/xml` | read | XML; responde 409 `API_V1_XML_NOT_AVAILABLE` si aún no se envió. |
| `GET invoices/:id/dian-status` | read | Estado DIAN. Con `?refresh=true` vuelve a consultar a la DIAN. |
| `POST invoices/:id/email` | write | Envía la factura por correo al adquirente. |
| `POST credit-notes`, `GET credit-notes`, `GET credit-notes/:id`, `/pdf`, `/xml` | write / read | Nota crédito sobre una factura (`related_invoice_id`). |
| `POST debit-notes`, `GET debit-notes`, `GET debit-notes/:id`, `/pdf`, `/xml` | write / read | Nota débito sobre una factura. |

Para conocer el estado DIAN de una nota, consulta `GET credit-notes/:id` o `GET debit-notes/:id`: no tienen un `dian-status` propio. No hay webhooks: el estado se consulta.

### Idempotencia

Todo `POST` que crea un documento exige el header `Idempotency-Key` (1 a 80 caracteres; se recomienda un UUID).

- La misma llave con el mismo cuerpo devuelve el mismo documento, con HTTP 200 e `idempotency_replayed: true`.
- La misma llave con otro cuerpo responde 409 `API_V1_IDEMPOTENCY_CONFLICT`.

### Límites

120 peticiones por minuto por llave. Al superarlo, la API responde 429 `API_KEY_RATE_LIMITED`.

## 4. Ejemplo: emitir una factura

```http
POST /api/v1/invoices
Authorization: Bearer vdx_live_ab12cd_<secreto>
Idempotency-Key: 6f1c2b9e-0d7a-4f43-9b0e-2b8a1e5c7d10
Content-Type: application/json
```

```json
{
  "issue_date": "2026-12-03",
  "due_date": "2027-01-02",
  "payment_form": "2",
  "currency": "COP",
  "inline_customer": {
    "document_type": "NIT",
    "document_number": "900000000",
    "verification_digit": "5",
    "legal_name": "Cliente de Ejemplo SAS",
    "email": "facturas@cliente-ejemplo.co"
  },
  "items": [{ "description": "Servicio de mantenimiento mensual", "quantity": 1, "unit_price": 100000 }],
  "notes": "Pedido 1234 del software del aliado"
}
```

Respuesta `201`:

```json
{
  "success": true,
  "message": "Factura creada y enviada a la DIAN.",
  "data": {
    "id": 101,
    "kind": "invoice",
    "environment": "live",
    "test": false,
    "number": "SETP990000001",
    "status": "accepted",
    "dian_status": "accepted",
    "cufe": "<cufe>",
    "qr_code": "<texto del QR>",
    "issue_date": "2026-12-03",
    "currency": "COP",
    "customer": { "name": "Cliente de Ejemplo SAS", "tax_id": "900000000", "email": "facturas@cliente-ejemplo.co" },
    "subtotal": 100000,
    "tax_total": 0,
    "total": 100000,
    "related_invoice_id": null,
    "emission": { "attempted": true, "success": true, "phase": null, "error_code": null, "message": null }
  }
}
```

Si la DIAN rechaza el documento o la emisión falla, el documento queda creado. En ese caso `emission.success` es `false`, y `emission.error_code` y `emission.message` explican la causa.

### Nota crédito o débito

```json
{
  "related_invoice_id": 101,
  "note_concept_code": "1",
  "reason": "Devolución parcial del servicio",
  "items": [{ "source_invoice_item_id": 501, "quantity": 1, "unit_price": 50000 }]
}
```

## 5. Llave de prueba (simulación)

Con una llave `vdx_test_…`, la API responde con la misma forma que en producción y valida igual (400/422). El documento es ficticio y viene marcado:

- `test: true` y `environment: "test"`.
- id `test_…`, número `PRUEBA-…` (`PRUEBA-NC-…` y `PRUEBA-ND-…` para las notas) y CUFE `TEST…`.
- PDF con la marca de agua «PRUEBA · SIN VALIDEZ FISCAL» y XML con un comentario de simulación.

Además:

- No consume numeración ni resoluciones, no se guarda y no se envía a la DIAN.
- El envío por correo responde `simulated: true` sin enviar nada.
- `GET` sobre un id `test_…` (y `/pdf`, `/xml`, `/dian-status`) regenera el mismo documento.
- Las notas de prueba se emiten sobre una factura simulada (`related_invoice_id: "test_…"`).
- Las listas con llave de prueba vienen vacías. Una llave de prueba no ve documentos de producción (404), y una de producción nunca recibe una simulación.

**Importante:** la simulación no consulta la DIAN ni numera, pero en `POST` sí valida la suscripción del comercio (ver §6). Fuera de eso no consulta sus datos: lo que depende de ellos solo se valida con la llave de producción: el cliente por `customer_id`, `resolution_id`, `profile_id`, la configuración DIAN de producción y el plan con emisión. Por eso, un cuerpo aceptado en prueba aún puede fallar en producción.

## 6. Errores

Cuerpo de error:

```json
{ "statusCode": 422, "error_code": "API_V1_VALIDATION", "message": "La solicitud tiene campos inválidos. Revisa details.fields.", "details": { "fields": { "items.0.quantity": ["quantity must be a number"] } } }
```

| HTTP | `error_code` | Cuándo |
| --- | --- | --- |
| 400 | `INVOICING_ACQUIRER_EMAIL_REQUIRED` | Factura sin `customer_id` cuyo comprador identificado no trae correo. También con llave de prueba. |
| 400 | `INVOICING_ACQUIRER_EMAIL_INVALID` | El correo del comprador no es válido. También con llave de prueba. |
| 400 | (validación de `:id`) | Con llave de producción, el `:id` de la ruta no es un entero. Con llave de prueba, un id que no es `test_…` responde 404. |
| 401 | `API_KEY_INVALID` | Llave inválida, revocada, vencida o con un prefijo que no corresponde a su ambiente. |
| 403 | `AUTH_PERM_001` | La llave no tiene el scope de la operación. El mensaje es el genérico «Access denied». |
| 402 | `SUBSCRIPTION_*` | Solo en `POST`, con cualquier llave: suscripción suspendida, bloqueada, en borrador o con plan retirado (`SUBSCRIPTION_002`, `_008`, `_009`, `_011`). |
| 403 | `SUBSCRIPTION_*` | Solo en `POST`, con cualquier llave: suscripción cancelada, vencida o sin plan (`SUBSCRIPTION_003`, `_004`). |
| 403 | `PLAN_MODULE_NOT_INCLUDED` | Al emitir con llave de producción, el plan del comercio no incluye la emisión o venció. |
| 404 | `SUBSCRIPTION_001` | Solo en `POST`, con cualquier llave: el comercio no tiene suscripción. |
| 404 | `API_V1_DOCUMENT_NOT_FOUND` | El documento no existe, es de otro comercio o es de otro ambiente. |
| 409 | `API_V1_IDEMPOTENCY_CONFLICT` | Se reusó una `Idempotency-Key` con otro cuerpo. |
| 409 | `API_V1_IDEMPOTENCY_IN_PROGRESS` | Ya hay una solicitud en curso con esa llave. |
| 409 | `API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG` | Llave de producción en un comercio sin configuración DIAN de producción. |
| 409 | `API_V1_LIVE_KEY_TEST_CONFIG_IN_USE` | La configuración DIAN predeterminada del comercio es la de habilitación. |
| 409 | `API_V1_XML_NOT_AVAILABLE` | El documento aún no tiene XML. |
| 422 | `API_V1_VALIDATION` | Cuerpo inválido; `details.fields` trae los errores por campo. |
| 422 | `API_V1_IDEMPOTENCY_KEY_REQUIRED` | Falta `Idempotency-Key` o tiene más de 80 caracteres. |
| 429 | `API_KEY_RATE_LIMITED` | Más de 120 peticiones por minuto con la llave. |

Las lecturas (`GET`) hoy no se bloquean por suscripción.

Una emisión en producción puede devolver además códigos `INVOICING_*` del motor de facturación, ya sea en el error HTTP o dentro de `emission.error_code`.
