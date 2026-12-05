# Vendix Factura API — guía del aliado

API REST para que el software de un aliado emita, ante la DIAN, la factura electrónica, las notas crédito y débito, el documento soporte y su nota de ajuste, la nómina electrónica y los eventos RADIAN de cada uno de sus comercios, y cargue las facturas que esos comercios reciben de sus proveedores.

- **Referencia interactiva (OpenAPI):** `https://<host-de-vendix>/api-docs/factura-api`. Se genera del código, así que es la fuente de verdad de campos y ejemplos.
- **URL base:** `https://<host-de-vendix>/api/v1`.
- **Alcance de v1:** factura de venta, nota crédito, nota débito, documento soporte, nota de ajuste al documento soporte, nómina electrónica individual (ya liquidada por el aliado), eventos RADIAN de las facturas emitidas y recepción de facturas de proveedores. Las notas de ajuste de nómina y los eventos sobre facturas recibidas aún no están en esta API.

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
| `POST payroll-documents` | write | Emite la nómina electrónica de un empleado, ya liquidada (ver «Nómina electrónica»). Exige `Idempotency-Key`. |
| `GET payroll-documents` | read | Lista paginada (`page`, `limit` ≤ 100, `status`, `period_from`, `period_to`, `employee_document`). |
| `GET payroll-documents/:id`, `/xml` | read | Detalle y XML firmado de la nómina. |
| `POST support-documents`, `GET support-documents`, `GET support-documents/:id`, `/pdf`, `/xml` | write / read | Documento soporte: compra a un proveedor no obligado a facturar (ver §4). |
| `POST support-adjustment-notes`, `GET support-adjustment-notes`, `GET support-adjustment-notes/:id`, `/pdf`, `/xml` | write / read | Nota de ajuste sobre un documento soporte aceptado (`related_invoice_id`). |
| `GET invoices/:id/events` | read | Eventos RADIAN de la factura, el más reciente primero (ver «Eventos RADIAN»). |
| `POST invoices/:id/events` | write | Registra un evento RADIAN de la factura ante la DIAN. |
| `POST received-invoices` | write | Carga una factura recibida de un proveedor (XML o JSON ya parseado) a la bandeja de recepción del comercio (ver «Factura recibida de un proveedor»). |
| `GET received-invoices` | read | Lista paginada de lo recibido (`page`, `limit` ≤ 100, `reception_status`, `review_status`, `search`). |
| `GET received-invoices/:id` | read | Detalle y estado de recepción de un documento recibido. |
| `POST webhooks`, `GET webhooks`, `GET webhooks/:id`, `PATCH webhooks/:id`, `DELETE webhooks/:id`, `GET webhooks/:id/deliveries` | write / read | Suscripciones a eventos de documentos (§7). |

Para conocer el estado DIAN de una nota o de un documento soporte, consulta su `GET …/:id`: no tienen un `dian-status` propio. También puedes recibir los cambios de estado por webhooks (§7).

### Idempotencia

Todo `POST` que crea un documento emitido (factura, notas, documento soporte, nómina) exige el header `Idempotency-Key` (1 a 80 caracteres; se recomienda un UUID). Los eventos RADIAN y las facturas recibidas no lo usan: se deduplican por su propia identidad (un evento ya aceptado responde 409 `DIAN_EVENT_003`; una factura ya recibida responde 200 con `duplicate: true`).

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

### Nómina electrónica

`POST /api/v1/payroll-documents` emite el documento soporte de pago de nómina electrónica (DSPNE) de **un empleado**, tal como lo liquidó tu software. Vendix **no liquida**: no calcula salario, seguridad social, PILA, prestaciones ni retenciones. Recibe los valores, valida que el documento cuadre, lo numera (`NEA` + consecutivo) y lo envía a la DIAN con el mismo motor de nómina electrónica del ERP de Vendix. Se envía con la configuración DIAN de **nómina** del comercio (no la de facturación) y exige un plan con nómina electrónica.

```json
{
  "period": { "start": "2026-11-01", "end": "2026-11-30", "payment_date": "2026-11-30", "frequency": "monthly" },
  "employee": {
    "document_type": "CC",
    "document_number": "1020304050",
    "first_name": "Laura",
    "last_name": "Gómez",
    "second_last_name": "Pérez",
    "code": "EMP-001",
    "contract_type": "indefinite",
    "salary": 1423500,
    "hire_date": "2025-02-01",
    "work_location": { "department": "11", "city": "11001", "address": "Calle 10 # 5-20" }
  },
  "payment": { "method": "bank_transfer" },
  "earnings": { "worked_days": 30, "base_salary": 1423500, "transport_subsidy": 200000 },
  "deductions": { "health_pct": 4, "health_amount": 56940, "pension_pct": 4, "pension_amount": 56940 },
  "totals": { "earnings": 1623500, "deductions": 113880, "net": 1509620 }
}
```

Campos (montos en COP con hasta 2 decimales; fechas `YYYY-MM-DD`):

- `period.frequency`: `weekly`, `ten_days`, `biweekly`, `semimonthly`, `monthly` u `other`.
- `employee.document_type`: `CC`, `CE`, `NIT`, `TI`, `PP`, `NIT_EXTRANJERIA`. `contract_type`: `indefinite`, `fixed_term`, `service`, `apprentice`. Opcionales: `other_names`, `second_last_name`, `code` (por defecto el documento), `worker_type` (`employee`, `domestic`, `apprentice`), `worker_subtype` (`00`/`01`), `high_risk_pension`, `integral_salary`, `termination_date`. `work_location` usa códigos DIVIPOLA.
- `payment.method`: `cash`, `bank_transfer` o `check`.
- `earnings` (devengos): `worked_days`, `base_salary` (sueldo de los días trabajados) y, si aplican, `transport_subsidy`, `travel_allowance_taxable`, `travel_allowance_non_taxable`, `commissions`, `overtime[]` (`hours`, `percentage`, `amount`), `bonuses[]` (`taxable`, `non_taxable`), `primas` (`quantity`, `payment`, `non_taxable_payment`), `cesantias` (`payment`, `percentage`, `interest_payment`), `vacations[]`, `disabilities[]` (`type` 1, 2 o 3) y `licenses[]` (`start_date`, `end_date`, `quantity`, `payment`).
- `deductions`: `health_pct`, `health_amount`, `pension_pct`, `pension_amount` y, si aplican, `solidarity_fund_pct`/`_amount`, `subsistence_fund_pct`/`_amount`, `retention` y `other_deductions[]` (`description`, `amount`).

**El documento debe cuadrar.** `totals.earnings` es la suma de todos los devengos, `totals.deductions` la suma de todas las deducciones y `totals.net` = `earnings − deductions`. El periodo no puede terminar antes de empezar, el ingreso no puede ser posterior al fin del periodo y cada rango (vacaciones, incapacidades, licencias) va en orden. Si algo no cuadra, la API responde 400 con el valor esperado y el recibido:

```json
{ "statusCode": 400, "error_code": "API_V1_PAYROLL_INCONSISTENT", "message": "El documento de nómina no cuadra: revisa details.fields (totales, periodo y fechas).", "details": { "fields": { "totals.net": ["No cuadra: devengos menos deducciones es 1509620.00 y totals.net es 1500000.00."] } } }
```

Respuesta (201):

```json
{
  "success": true,
  "message": "Nómina electrónica creada y enviada a la DIAN.",
  "data": {
    "id": 42, "kind": "payroll", "environment": "live", "test": false,
    "number": "NEA42", "status": "accepted", "dian_status": "accepted", "cune": "<cune>",
    "currency": "COP",
    "period": { "start": "2026-11-01", "end": "2026-11-30", "payment_date": "2026-11-30" },
    "employee": { "document_type": "CC", "document_number": "1020304050", "name": "Laura Gómez Pérez" },
    "totals": { "earnings": 1623500, "deductions": 113880, "net": 1509620 },
    "sent_at": "2026-12-01T15:04:05.000Z", "created_at": "2026-12-01T15:04:03.000Z",
    "emission": { "attempted": true, "success": true, "phase": null, "error_code": null, "message": null }
  }
}
```

`status` es `accepted` (la DIAN lo aceptó), `rejected` (la DIAN lo rechazó: el motivo va en `emission.message`) o `error` (no se pudo enviar, por ejemplo sin certificado). En los dos últimos casos el documento queda numerado. Reintentar con la misma `Idempotency-Key` y el mismo cuerpo:

- `error`: lo vuelve a enviar sobre el mismo documento (mismo id y número, no crea otro) y responde el estado nuevo con su `emission`.
- `rejected`: los datos no son válidos para la DIAN; la misma llave devuelve el mismo rechazo sin reenviarlo. Para corregirlo, envía un documento nuevo con otra llave.
- `pending` por una caída del servidor (creado sin número, o numerado sin enviar): pasados 5 minutos, la misma llave lo numera si hace falta y lo envía, sobre el mismo documento. Antes de eso responde 409 `API_V1_IDEMPOTENCY_IN_PROGRESS` o el documento en `pending` mientras el primer intento sigue en curso.

### Documento soporte

Se emite cuando el comercio compra a un proveedor que no está obligado a facturar. El adquiriente es el comercio de la llave; el vendedor es el proveedor. Por eso el cuerpo es el de la factura, con estas diferencias:

- El proveedor va en `supplier` (en línea) o en `supplier_id` (un proveedor que el comercio ya tiene). Hay que enviar exactamente uno; sin proveedor, o con los dos, la API responde 422.
- `supplier` lleva `name`, `document_type` (código DIAN: `31` NIT, `13` cédula, `22` cédula de extranjería…), `tax_id` (sin puntos, guiones ni DV) y, opcionales, `verification_digit`, `email`, `phone` y `address` (`address_line1`, `city`, `state_province`, `country_code`, `municipality_code`). Si el tipo es NIT y viene el DV, se valida con el módulo 11 de la DIAN.
- Si el comercio ya tiene un proveedor con ese `tax_id`, se usa ese. Si no, se crea con los datos enviados.
- No se aceptan `customer_id`, `inline_customer` ni los campos `customer_*`: responden 422.
- La respuesta trae el vendedor en `supplier` y `customer` vacío. El `cufe` es el CUDS.
- La llave de producción exige una configuración DIAN de producción para documento soporte (habilitación propia, distinta de la de factura).

```http
POST /api/v1/support-documents
Authorization: Bearer vdx_live_ab12cd_<secreto>
Idempotency-Key: 0b9f8d3e-5a41-4c7e-8e0f-7d2c1a9b6e54
Content-Type: application/json
```

```json
{
  "issue_date": "2026-12-03",
  "payment_form": "1",
  "currency": "COP",
  "supplier": {
    "name": "Proveedor de Ejemplo",
    "document_type": "13",
    "tax_id": "1000000000",
    "email": "proveedor@ejemplo.co",
    "address": { "address_line1": "Calle 1 # 2-3", "city": "Bogotá", "state_province": "Bogotá D.C.", "country_code": "CO", "municipality_code": "11001" }
  },
  "items": [{ "description": "Servicio de transporte", "quantity": 1, "unit_price": 80000 }]
}
```

Respuesta `201` (resumida):

```json
{
  "success": true,
  "message": "Documento soporte creado y enviado a la DIAN.",
  "data": {
    "id": 201,
    "kind": "support_document",
    "number": "DS1",
    "status": "accepted",
    "cufe": "<cuds>",
    "customer": { "name": null, "tax_id": null, "email": null },
    "supplier": { "name": "Proveedor de Ejemplo", "tax_id": "1000000000", "email": null },
    "total": 80000,
    "emission": { "attempted": true, "success": true, "phase": null, "error_code": null, "message": null }
  }
}
```

### Nota de ajuste al documento soporte

Se emite sobre un documento soporte del mismo comercio que la DIAN ya aceptó. Toma el proveedor del documento original, así que no lleva `supplier`, `supplier_id` ni `customer_*`.

```json
{
  "related_invoice_id": 201,
  "issue_date": "2026-12-04",
  "items": [{ "description": "Ajuste por menor valor del servicio", "quantity": 1, "unit_price": 10000 }]
}
```

Un documento de otro comercio, o una factura en lugar de un documento soporte, responde 404.

### Eventos RADIAN

Los eventos de la factura electrónica como título valor (Res. 000085 de 2022) se registran sobre una factura del comercio ya aceptada por la DIAN, con el mismo motor, códigos y estados del panel:

| `event_code` | Evento |
| --- | --- |
| `030` | Acuse de recibo de la factura |
| `031` | Reclamo (envía `description` con el motivo) |
| `032` | Recibo del bien o prestación del servicio |
| `033` | Aceptación expresa |
| `034` | Aceptación tácita (la declara el emisor al vencer los 3 días hábiles) |
| `035` a `051` | Circulación como título valor (aval, inscripción, endosos, mandato, pago…) que ya soporta el ERP |

```http
POST /api/v1/invoices/101/events
Authorization: Bearer vdx_live_<prefijo>_<secreto>
Content-Type: application/json

{ "event_code": "030" }
```

Respuesta (201):

```json
{
  "success": true,
  "message": "Evento RADIAN 030 aceptado por la DIAN.",
  "data": {
    "id": 55, "invoice_id": 101, "environment": "live", "test": false,
    "event_code": "030", "event_name": "Acuse de recibo de la factura",
    "status": "accepted", "event_number": "55", "cude": "<cude-del-evento>",
    "referenced_cufe": "<cufe-de-la-factura>", "dian_status_code": "00",
    "dian_status_message": "Procesado Correctamente.",
    "issued_at": "2026-12-04T15:00:00.000Z", "created_at": "2026-12-04T15:00:00.000Z"
  }
}
```

- `status`: `accepted` (la DIAN lo aceptó), `rejected` (la DIAN lo rechazó: motivo en `dian_status_message`) o `error` (la DIAN no respondió). Un intento `rejected` o `error` se reintenta con el mismo `POST` y reutiliza su consecutivo.
- Un evento ya aceptado para la factura responde 409 `DIAN_EVENT_003`: no se duplica.
- La factura debe estar aceptada y tener CUFE (409 `DIAN_EVENT_001`). Los eventos con varios tipos de operación, datos de negociación o endosatario (endosos, pago, mandato…) los piden por nombre: 422 `DIAN_EVENT_005` con la lista de opciones.
- Con llave de producción exige configuración DIAN de producción (409 `API_V1_LIVE_KEY_*`), igual que la emisión.
- Una factura de otro comercio responde 404, para consultar y para registrar.

### Factura recibida de un proveedor

Carga a la bandeja de recepción del comercio la factura que le emitió un proveedor. Dos formas:

1. **El documento tal como llegó:** `xml` (texto) o `xml_base64`, con `Invoice`, `CreditNote` o `DebitNote` UBL 2.1, o el `AttachedDocument` de la DIAN. Opcional `file_name`.
2. **Ya parseada por el software del aliado (JSON):**

```http
POST /api/v1/received-invoices
Authorization: Bearer vdx_live_<prefijo>_<secreto>
Content-Type: application/json

{
  "document_type": "invoice",
  "invoice_number": "FE-4521",
  "document_key": "<cufe-de-la-factura-del-proveedor>",
  "issuer_tax_id": "900111222",
  "issuer_name": "Proveedor de Ejemplo SAS",
  "receiver_tax_id": "900333444",
  "receiver_name": "Comercio del Aliado SAS",
  "issue_date": "2026-12-01",
  "due_date": "2026-12-31",
  "payment_condition": "credit",
  "currency": "COP",
  "subtotal_amount": "100000.00",
  "discount_amount": "0.00",
  "tax_amount": "19000.00",
  "total_amount": "119000.00",
  "items": [
    {
      "description": "Resma de papel carta",
      "quantity": "10.0000",
      "unit_price": "10000.000000",
      "discount_amount": "0.00",
      "net_amount": "100000.00",
      "total_amount": "119000.00",
      "taxes": [{ "tax_type": "iva", "tax_name": "IVA", "rate": "19.00", "base_amount": "100000.00", "amount": "19000.00" }]
    }
  ]
}
```

Los montos van como texto con hasta 2 decimales (cantidades 4, precio unitario 6). `document_type`: `invoice`, `credit_note`, `debit_note` o `non_electronic`.

Respuesta (201; 200 si ya estaba):

```json
{
  "success": true,
  "message": "Documento recibido en la bandeja del comercio.",
  "data": {
    "id": 812, "environment": "live", "test": false, "duplicate": false,
    "document_type": "invoice", "number": "FE-4521", "cufe": "<cufe-de-la-factura-del-proveedor>",
    "issuer": { "tax_id": "900111222", "name": "Proveedor de Ejemplo SAS" },
    "receiver": { "tax_id": "900333444", "name": "Comercio del Aliado SAS" },
    "issue_date": "2026-12-01", "due_date": "2026-12-31", "currency": "COP",
    "subtotal": 100000, "tax_total": 19000, "total": 119000,
    "reception_status": "ready", "validation_status": "valid", "review_status": "pending",
    "source_channel": "manual", "created_at": "2026-12-04T15:00:00.000Z"
  }
}
```

- **Validación de estructura:** 422 `API_V1_VALIDATION` con los errores por campo (`details.fields`); un XML ilegible responde 422 en `details.fields.xml`.
- **Deduplicación:** por CUFE (`document_key`) si existe; si no, por NIT del emisor + tipo + número + fecha. El mismo documento otra vez responde 200 con el existente y `duplicate: true` (no se guarda otro). La misma identidad con otros datos responde 409 `API_V1_RECEIVED_DOCUMENT_CONFLICT`; si ya entró por otra tienda de la empresa, 409 `API_V1_RECEIVED_DOCUMENT_OTHER_STORE`.
- **Estado:** `reception_status` (`ready`, `processing`…), `validation_status` (`valid`, `needs_review`, `invalid`: aritmética y NIT del adquirente contra el del comercio; un documento `invalid` igual queda en la bandeja para revisión) y `review_status` (`pending` hasta que el comercio lo revisa en el panel). `source_channel` es `api` para XML y `manual` para JSON.
- La recepción **no genera asientos contables ni eventos RADIAN**: el comercio revisa y contabiliza desde el panel.
- **Permisos:** `fiscal:documents:write` carga y `fiscal:documents:read` consulta, siempre que el usuario de la llave tenga en el panel los permisos de recepción (`invoicing:received:import` / `invoicing:received:read`); si no, 403.

## 5. Llave de prueba (simulación)

Con una llave `vdx_test_…`, la API responde con la misma forma que en producción y valida igual (400/422). El documento es ficticio y viene marcado:

- `test: true` y `environment: "test"`.
- id `test_…`, número `PRUEBA-…` (`PRUEBA-NC-…` y `PRUEBA-ND-…` para las notas, `PRUEBA-DS-…` para el documento soporte y `PRUEBA-NAS-…` para su nota de ajuste) y CUFE `TEST…`.
- PDF con la marca de agua «PRUEBA · SIN VALIDEZ FISCAL» y XML con un comentario de simulación.

Además:

- No consume numeración ni resoluciones, no se guarda y no se envía a la DIAN.
- El envío por correo responde `simulated: true` sin enviar nada.
- `GET` sobre un id `test_…` (y `/pdf`, `/xml`, `/dian-status`) regenera el mismo documento.
- Las notas de prueba se emiten sobre una factura simulada (`related_invoice_id: "test_…"`), y la nota de ajuste sobre un documento soporte simulado.
- El documento soporte de prueba no crea el proveedor ni registra nada en contabilidad. Con `supplier_id`, la simulación no lee el proveedor guardado: `supplier` viene vacío.
- Las listas con llave de prueba vienen vacías. Una llave de prueba no ve documentos de producción (404), y una de producción nunca recibe una simulación.
- Nómina electrónica: la respuesta trae número `PRUEBA-NE-…` y CUNE `TEST…`, y valida igual (422 y 400 si no cuadra). La simulación de nómina no se guarda: el `POST` devuelve el documento completo y `GET` sobre su id responde 404.
- Eventos RADIAN: se registran sobre una factura simulada (`test_…`) y validan igual (422). La respuesta trae `test: true`, id `test_evt_…` y CUDE `TEST…`: no se firma, no consume consecutivo, no se guarda ni se envía. `GET …/events` de una factura simulada viene vacío; una llave de prueba no registra eventos sobre facturas reales (404).
- Facturas recibidas: misma validación de estructura (422), respuesta con `test: true` e id `test_rcv_…`. No se guarda, no deduplica contra la bandeja (`duplicate` siempre `false`), no compara el NIT del adquirente con el del comercio (en JSON `validation_status` es `not_checked`) y no genera asientos. La lista viene vacía y `GET` de un id `test_rcv_…` responde 404.

**Importante:** la simulación no consulta la DIAN ni numera, pero en `POST` sí valida la suscripción del comercio (ver §6). Fuera de eso no consulta sus datos: lo que depende de ellos solo se valida con la llave de producción: el cliente por `customer_id`, el proveedor por `supplier_id`, `resolution_id`, `profile_id`, la configuración DIAN de producción y el plan con emisión. Por eso, un cuerpo aceptado en prueba aún puede fallar en producción.

## 6. Errores

Cuerpo de error:

```json
{ "statusCode": 422, "error_code": "API_V1_VALIDATION", "message": "La solicitud tiene campos inválidos. Revisa details.fields.", "details": { "fields": { "items.0.quantity": ["quantity must be a number"] } } }
```

| HTTP | `error_code` | Cuándo |
| --- | --- | --- |
| 400 | `INVOICING_ACQUIRER_EMAIL_REQUIRED` | Factura sin `customer_id` cuyo comprador identificado no trae correo. También con llave de prueba. |
| 400 | `INVOICING_ACQUIRER_EMAIL_INVALID` | El correo del comprador no es válido. También con llave de prueba. |
| 400 | `API_V1_PAYROLL_INCONSISTENT` | La nómina no cuadra: totales distintos a la suma de sus líneas o fechas fuera de orden. `details.fields` trae el esperado y el recibido. También con llave de prueba. |
| 400 | (validación de `:id`) | Con llave de producción, el `:id` de la ruta no es un entero. Con llave de prueba, un id que no es `test_…` responde 404. |
| 401 | `API_KEY_INVALID` | Llave inválida, revocada, vencida o con un prefijo que no corresponde a su ambiente. |
| 403 | `AUTH_PERM_001` | La llave no tiene el scope de la operación. El mensaje es el genérico «Access denied». |
| 402 | `SUBSCRIPTION_*` | Solo en `POST`, con cualquier llave: suscripción suspendida, bloqueada, en borrador o con plan retirado (`SUBSCRIPTION_002`, `_008`, `_009`, `_011`). |
| 403 | `SUBSCRIPTION_*` | Solo en `POST`, con cualquier llave: suscripción cancelada, vencida o sin plan (`SUBSCRIPTION_003`, `_004`). |
| 403 | `PLAN_MODULE_NOT_INCLUDED` | Al emitir con llave de producción, el plan del comercio no incluye la emisión o venció. |
| 404 | `SUBSCRIPTION_001` | Solo en `POST`, con cualquier llave: el comercio no tiene suscripción. |
| 404 | `API_V1_DOCUMENT_NOT_FOUND` | El documento no existe, es de otro comercio o es de otro ambiente. También el documento original de una nota que no es del tipo esperado (factura para notas crédito y débito, documento soporte para la nota de ajuste). |
| 409 | `API_V1_IDEMPOTENCY_CONFLICT` | Se reusó una `Idempotency-Key` con otro cuerpo. |
| 409 | `API_V1_IDEMPOTENCY_IN_PROGRESS` | Ya hay una solicitud en curso con esa llave. |
| 409 | `API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG` | Llave de producción en un comercio sin configuración DIAN de producción (de factura, o de documento soporte al emitir documento soporte o nota de ajuste). |
| 409 | `API_V1_LIVE_KEY_TEST_CONFIG_IN_USE` | La configuración DIAN predeterminada del comercio es la de habilitación. |
| 409 | `API_V1_XML_NOT_AVAILABLE` | El documento aún no tiene XML. |
| 404 | `WEBHOOK_NOT_FOUND` | La suscripción no existe, fue eliminada, es de otro comercio o de otro ambiente. |
| 409 | `WEBHOOK_LIMIT_REACHED` | Ya hay 10 suscripciones activas en el comercio y ambiente de la llave. |
| 409 | `DIAN_EVENT_001` | Evento RADIAN sobre una factura no aceptada por la DIAN o sin CUFE. |
| 409 | `DIAN_EVENT_003` | El evento RADIAN ya fue aceptado para esa factura. |
| 412 | `DIAN_EVENT_004` | La tienda no tiene activa la integración directa con la DIAN (software propio) que exigen los eventos. |
| 409 | `API_V1_RECEIVED_DOCUMENT_CONFLICT` | Factura recibida con el mismo CUFE (o NIT + número) que una ya recibida, pero con otros datos. |
| 409 | `API_V1_RECEIVED_DOCUMENT_OTHER_STORE` | La factura recibida ya entró por otra tienda de la empresa. |
| 422 | `DIAN_EVENT_005` | Al evento le falta el tipo de operación, datos de negociación o el endosatario; el mensaje dice cuál. También con llave de prueba. |
| 422 | `API_V1_VALIDATION` | Cuerpo inválido; `details.fields` trae los errores por campo. |
| 422 | `API_V1_IDEMPOTENCY_KEY_REQUIRED` | Falta `Idempotency-Key` o tiene más de 80 caracteres. |
| 429 | `API_KEY_RATE_LIMITED` | Más de 120 peticiones por minuto con la llave. |

Las lecturas (`GET`) hoy no se bloquean por suscripción.

Una emisión en producción puede devolver además códigos `INVOICING_*` del motor de facturación, ya sea en el error HTTP o dentro de `emission.error_code`.

## 7. Webhooks

En lugar de consultar `dian-status` en bucle, registra una URL y Vendix le avisa cada cambio de estado de los documentos del comercio de la llave.

### Suscribirse

```bash
curl -X POST https://<host>/api/v1/webhooks \
  -H "Authorization: Bearer vdx_live_ab12cd_<secreto>" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://aliado-ejemplo.co/webhooks/vendix", "events": ["document.issued", "document.accepted", "document.rejected"] }'
```

- La URL debe ser **https** y pública (sin IP privada, `localhost`, credenciales en la URL ni puertos bajo 1024 distintos de 443). Si no, 422 `API_V1_VALIDATION` con el motivo en `details.fields.url`.
- La respuesta (201) trae `secret` (`whsec_…`) **una sola vez**. Guárdalo: `GET` solo muestra `secret_hint` (`whsec_…` + últimos 4 caracteres). Si lo pierdes, elimina la suscripción y crea otra.
- `PATCH webhooks/:id` cambia `url`, `events`, `description` o `is_active` (pausar/reanudar). `DELETE webhooks/:id` la elimina: deja de recibir eventos y sus entregas pendientes se cancelan.
- Crear, editar y eliminar piden el scope `fiscal:documents:write`; consultar, `read` o `write`.
- Máximo 10 suscripciones activas por comercio y ambiente (409 `WEBHOOK_LIMIT_REACHED`).

### Eventos

| Evento | Cuándo |
| --- | --- |
| `document.issued` | El documento se transmitió a la DIAN y tiene veredicto; llega una vez, justo antes de `document.accepted` o `document.rejected`. |
| `document.accepted` | La DIAN aceptó el documento. |
| `document.rejected` | La DIAN rechazó el documento. |
| `document.radian_event` | Se registró y la DIAN aceptó un evento RADIAN del documento (trae `data.radian_event`). |

Aplican a facturas de venta, notas crédito y débito, documento soporte y nota de ajuste del comercio, emitidos por la API, el panel o el POS.

### Qué se envía

`POST` a la URL con `Content-Type: application/json`:

```json
{
  "id": "evt_<40-hex>",
  "type": "document.accepted",
  "api_version": "v1",
  "created_at": "2026-12-04T15:04:07.000Z",
  "environment": "live",
  "test": false,
  "data": { "document": { "id": 101, "kind": "invoice", "number": "FE-101", "status": "accepted", "dian_status": "accepted", "cufe": "<cufe>", "…": "mismo objeto que GET /v1/invoices/:id" } }
}
```

Cabeceras:

| Cabecera | Valor |
| --- | --- |
| `X-Vendix-Event-Id` | Id del evento (= `id` del cuerpo). Es el mismo en todos los reintentos: úsalo para descartar duplicados. |
| `X-Vendix-Event` | Tipo del evento. |
| `X-Vendix-Delivery` | Id de la entrega (para soporte). |
| `X-Vendix-Signature` | `t=<unix>,v1=<hex>`. |
| `X-Vendix-Test` | `true` solo en eventos de prueba. |

### Verificar la firma

`v1 = hex(HMAC-SHA256(secret, "<t>.<cuerpo crudo>"))`. Calcúlalo sobre el cuerpo **tal como llegó** (antes de parsear el JSON), compáralo en tiempo constante y rechaza `t` con más de 5 minutos de diferencia con tu reloj.

```js
const crypto = require('crypto');
function verify(secret, header, rawBody) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1 || '', 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
```

### Reintentos

- Responde **2xx en menos de 10 s**. Cualquier otro código, un error de red o el tiempo agotado cuentan como fallo. No se siguen redirecciones.
- Tras un fallo se reintenta a 1 min, 5 min, 30 min, 2 h y 12 h (6 intentos en total). Después la entrega queda `dead`.
- El cuerpo y el `X-Vendix-Event-Id` son idénticos en cada reintento; la firma se recalcula con un `t` nuevo.
- Un mismo evento llega una sola vez por suscripción, aunque el estado se repita dentro de Vendix. Aun así, procesa por `X-Vendix-Event-Id` de forma idempotente.
- `GET webhooks/:id/deliveries` (`limit` ≤ 50) muestra cada entrega: `status` (`pending`, `processing`, `delivered`, `failed` = se reintentará en `next_attempt_at`, `dead`), el último código y error, y `attempt_log` con los últimos 10 intentos.

### Modo prueba

Una suscripción creada con una llave `vdx_test_…` es de prueba. Cada documento simulado (factura, nota crédito/débito, documento soporte o nota de ajuste) le envía `document.issued` y `document.accepted` con `test: true`, `environment: "test"` y la cabecera `X-Vendix-Test: true`. Repetir la misma `Idempotency-Key` con el mismo cuerpo no genera eventos nuevos. Una suscripción de prueba nunca recibe eventos de producción, ni una de producción los de prueba, y cada llave solo ve las suscripciones de su ambiente.

### Aislamiento

El comercio y el ambiente salen de la llave. Una suscripción solo recibe eventos de su comercio; la de otro comercio responde 404.
