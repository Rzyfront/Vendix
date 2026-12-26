# SEO-TECH-12 — formulario de demo con un lead único (v2, 25-nov-2026)

> **DESCARTADO (Rafael, 23-dic-2026).** No se hace el formulario ni nada de este plan: pedir una demo abre WhatsApp con el mensaje listo («Hola, quiero una demo de Vendix.»). El número y el mensaje viven en `apps/frontend/src/app/public/vendix-whatsapp.ts`. Lo que sigue queda solo como historia.

> Propuesta para que Rafael la apruebe (flujo ODD). Las decisiones de negocio están cerradas; el diseño técnico del 27-oct va como anexo y vale salvo lo que cambia arriba.

## Specs

**Historia.** Como dueño de un negocio que visita vendix.online, quiero pedir una demostración desde un formulario corto, sin depender solo de WhatsApp, para que el equipo de Vendix me contacte en menos de 24 horas por el canal que elija.

**Pasos en pantalla (cuando exista):**
1. Desde la portada, /pricing o una guía, pulsar «Pedir una demostración» → https://vendix.online/contacto.
2. Llenar nombre, teléfono, negocio, sector y canal preferido; marcar la casilla obligatoria de tratamiento de datos (la opcional de novedades queda sin marcar).
3. Enviar → pantalla de gracias con la referencia corta y «Te contactaremos por <canal> en menos de 24 horas».
4. En admin@vendix.online llega un correo con el asunto «Nueva solicitud de demo · <referencia>» (sin datos personales en el asunto).

**Criterios de aceptación (lo que se observa):**
- [ ] Un envío crea un solo lead aunque se haga doble clic o se reintente: misma referencia y un solo correo.
- [ ] Un error de validación o del servidor muestra el mensaje en pantalla y **no** dispara `generate_lead`.
- [ ] El bot que llena el honeypot o envía demasiado rápido ve la misma pantalla de gracias, pero no se crea fila ni se envía correo.
- [ ] Un teléfono repetido en 24 h crea la fila marcada «posible duplicado» y el correo lo dice.
- [ ] GA4 recibe `generate_lead` una sola vez, sin nombre, teléfono ni correo, y solo si el visitante aceptó la analítica.
- [ ] Sin la casilla de tratamiento de datos, el formulario no se envía.

## Decisiones ya tomadas

| Tema | Decisión | Fuente |
|---|---|---|
| Quién atiende y en cuánto tiempo | Todo el equipo, con respuesta en **menos de 24 horas** (reemplaza las «≤ 2 h hábiles» del diseño del 27-oct) | Adel, 20-nov |
| Bandeja de destino | **admin@vendix.online** | Adel, 25-nov |
| Política de privacidad y consentimiento | Política v1.1 aprobada y publicada (/legal/privacidad responde 200). Casilla de novedades aparte y sin marcar (OPS-06 3.1). Conservación de 24 meses (OPS-06 2.1) | Socios, 3-nov |
| Página | `/contacto` (hoy 404; es nueva) | Registro OPS-11, U03 |

## Lo que decide Rafa

1. **Persistencia:** opción A (tabla global `marketing_leads` + correo), recomendada. Necesita una migración Prisma con cabecera `DATA IMPACT`, en el ámbito global de plataforma, y conlleva alto riesgo (datos personales).
2. **Límites iniciales:** 5 envíos por minuto y 10 por día por IP, y 3 por día por teléfono, ajustables por variable de entorno.
3. **Spa-rewrite:** agregar `/contacto` a `MARKETING_PAGES` (y que se aplique la función).

**Archivos críticos:** el endpoint público según el molde de PQR (`apps/backend/src/domains/support/pqr/pqr.controller.ts`, `create-pqr-public.dto.ts`, `pqr-email.service.ts`, `extractClientIp`); el modelo y la migración nuevos; la página `/contacto` en el frontend (zoneless y signals); `spa-rewrite.js`; el sitemap y el smoke SEO; el evento en el servicio de analítica con consentimiento (#1154, TECH-06).

**Se reutiliza:** el patrón completo de PQR (throttle, IP real y correo), `bucketHash` para IP y teléfono, `applyMarketingPageMetadata` y el consentimiento de analítica existente.

## Tasks
1. [ ] Modelo, migración y servicio con idempotencia y dedupe blando.
2. [ ] Endpoint público con throttle, honeypot y DTO.
3. [ ] Correo a admin@vendix.online después del commit.
4. [ ] Página /contacto con su consentimiento, pantalla de gracias y `generate_lead`.
5. [ ] Enlaces desde la portada, /pricing y las guías; sitemap, smoke y spa-rewrite.
6. [ ] Job de purga a 24 meses.
7. [ ] Pruebas: las 20 del diseño del 27-oct (§11).

## Log
- 27-oct: diseño técnico.
- 20-nov: responsable y SLA (todo el equipo, < 24 h).
- 25-nov: bandeja admin@vendix.online.
- 15-dic: llevado a `odd/tasks` para la aprobación de Rafael. Alto riesgo (datos personales y migración): RDD.
- 23-dic: descartado por Rafael: «Más que un formulario para pedir una demo en la web, lo que quiero es que cuando pidan una demo los manden de una vez a WhatsApp con el mensaje rellenado de que quiero una demo; con eso me basta».

## Anexo: diseño técnico (27-oct-2026)

Vigente salvo lo que cambian las decisiones de arriba (SLA < 24 h, bandeja admin@vendix.online, política v1.1).

### 2. Precedente en el código (se reutiliza el patrón)

El formulario público de PQR ya resuelve casi todo y es el molde:

| Pieza | Dónde en `develop` |
|---|---|
| Endpoint público con `@Public()` y `@Throttle({ default: { limit: 20, ttl: 60_000 } })` | `apps/backend/src/domains/support/pqr/pqr.controller.ts:28-31` |
| IP real con `extractClientIp(req)` (nunca `x-forwarded-for` a mano) | `pqr.controller.ts:33-36`; util en `apps/backend/src/common/utils/client-ip.util.ts:51` |
| DTO público con `class-validator` | `apps/backend/src/domains/support/pqr/dto/create-pqr-public.dto.ts` |
| Correo transaccional | `apps/backend/src/domains/support/pqr/pqr-email.service.ts:184` → `EmailService.sendEmail` (`apps/backend/src/email/email.service.ts:17`) |
| Throttler global llaveado por IP real | `apps/backend/src/common/guards/vendix-throttler.guard.ts:40-41`; techo global en `apps/backend/src/app.module.ts:146-151` |
| Cubetas Redis compuestas (IP + hash de dato) | `apps/backend/src/common/middleware/rate-limit.middleware.ts:65` (`createRateLimitMiddleware`), ejemplo por cuenta con `bucketHash` en `:204` |
| Aceptación de documentos legales | modelo `document_acceptances` en `apps/backend/prisma/schema.prisma:5427` (inferencia: está pensado para usuarios registrados; para un lead anónimo se guarda versión y fecha en la fila del lead) |

### 3. Contrato del endpoint

`POST /api/public/demo-requests` (módulo nuevo propuesto: `apps/backend/src/domains/public/demo-requests/`, junto a `public/legal` y `public/subscriptions`; ruta exacta a confirmar por Rafa).

- `@Public()`; sin JWT.
- `@Throttle({ default: { limit: 5, ttl: 60_000 } })` por IP real (más estricto que PQR: es un formulario de marketing).
- Middleware de cubetas Redis (mismo patrón que `RateLimitMiddleware`):
  - `rl:demo:ip:<ip>` → 10 / 24 h,
  - `rl:demo:tel:<bucketHash(telefono_normalizado)>` → 3 / 24 h (evita que una IP rotando inunde a un mismo número; la clave no expone el teléfono).
- Respuestas:
  - `201` `{ success: true, data: { referencia: "<uuid opaco>" , mensaje } }`,
  - `200` mismo cuerpo si la `idempotency_key` ya existía (replay),
  - `400` validación con mensajes por campo (formato del proyecto),
  - `429` con `retryAfter` (formato existente de `rate-limit.middleware.ts:117-124`).
- Honeypot o envío demasiado rápido: `201` con cuerpo idéntico y **sin** persistir ni notificar (no se le da señal al bot). Se registra un contador interno `demo_spam_descartado` en logs, sin datos del envío.

#### DTO (borrador)

```ts
// apps/backend/src/domains/public/demo-requests/dto/create-demo-request.dto.ts (propuesto)
import { Equals, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID,
         Length, Matches, MaxLength, Min } from 'class-validator';
import { Transform } from 'class-transformer';

const trim = ({ value }) => (typeof value === 'string' ? value.trim() : value);

export class CreateDemoRequestDto {
  @Transform(trim) @IsString() @Length(2, 120)
  nombre: string;

  // Celular colombiano: 10 dígitos que empiezan por 3, con o sin +57 / espacios.
  @Transform(({ value }) => typeof value === 'string' ? value.replace(/[\s()-]/g, '') : value)
  @Matches(/^(\+?57)?3\d{9}$/, { message: 'Escribe un celular colombiano de 10 dígitos' })
  telefono: string;

  @IsOptional() @Transform(trim) @IsEmail() @MaxLength(254)
  email?: string;

  @Transform(trim) @IsString() @Length(2, 120)
  negocio: string;

  @IsIn(['retail', 'restaurant', 'service', 'gym', 'manufacturing', 'construction', 'otro'])
  sector: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(80)
  ciudad?: string;

  @IsIn(['whatsapp', 'llamada', 'correo'])
  canal_preferido: string;

  @IsOptional() @Transform(trim) @IsString() @MaxLength(1000)
  mensaje?: string;

  // Consentimiento obligatorio de tratamiento (Ley 1581 de 2012).
  @Equals(true, { message: 'Debes autorizar el tratamiento de datos para que te contactemos' })
  acepta_tratamiento: boolean;

  @IsString() @MaxLength(32)
  version_politica: string;              // p. ej. '2026-10-xx', validada contra la vigente

  // Comunicaciones comerciales: opcional, por defecto false (OPS-06 3.1).
  @IsOptional() @IsBoolean()
  acepta_comunicaciones?: boolean;

  @IsOptional() @IsIn(['header', 'hero', 'pricing', 'footer', 'guia', 'sector', 'otro'])
  origen?: string;                       // de ?origen= (catálogo), nunca texto libre

  @IsOptional() @IsString() @MaxLength(100) utm_source?: string;
  @IsOptional() @IsString() @MaxLength(100) utm_medium?: string;
  @IsOptional() @IsString() @MaxLength(100) utm_campaign?: string;

  // Antispam e idempotencia
  @IsUUID('4')
  idempotency_key: string;               // generado al montar el formulario

  @IsString() @MaxLength(512)
  form_token: string;                    // firmado por el servidor (ver 4.2)

  @IsOptional() @IsString() @MaxLength(0, { message: 'invalid' })
  sitio_web?: string;                    // honeypot: debe llegar vacío
}
```

Notas:
- El `ValidationPipe` global ya usa `whitelist: true` y `forbidNonWhitelisted: true` (`apps/backend/src/main.ts:288-291`): un campo extra produce 400.
- El honeypot no se valida con error visible: el controlador lo revisa **antes** del pipe de negocio y responde 201 silencioso (si `MaxLength(0)` devolviera 400 se le daría señal al bot; preferible `@IsOptional() @IsString()` y chequeo manual — decisión de implementación).

### 4. Antispam

#### 4.1 Honeypot
Campo `sitio_web` con etiqueta «Sitio web (déjalo vacío)», fuera de pantalla con CSS (`position:absolute; left:-10000px`), `tabindex="-1"`, `autocomplete="off"`, `aria-hidden="true"`. Si llega con contenido → descarte silencioso.

#### 4.2 Tiempo mínimo con token firmado
Un timestamp enviado por el cliente se falsifica trivialmente. Propuesta:
- `GET /api/public/demo-requests/form-token` devuelve `form_token = base64url(iat).HMAC_SHA256(secret, iat)` (`secret` en Secrets Manager, rotable).
- Al recibir el POST: firma válida, `ahora − iat ≥ 3 s` y `≤ 2 h`. Si falla → descarte silencioso (201) y contador interno.
- Sin cookies ni almacenamiento: no requiere consentimiento.

#### 4.3 Otras señales (sin terceros)
- Rechazo de `mensaje` con más de 2 URL o con caracteres de control.
- Normalización y bloqueo de dominios de correo desechable: **no** en fase 1 (lista que mantener; decisión pendiente).
- Sin reCAPTCHA/hCaptcha/Turnstile: añadirían un tercero con cookies que exige consentimiento (OPS-06). Reconsiderar solo si el spam supera, p. ej., 20 % de envíos durante 2 semanas.

### 5. Rate limit por IP real

Regla de la skill `vendix-trust-proxy-chain`: `req.ip` es confiable porque `main.ts` instala el predicado de `TRUST_PROXY_HOPS` (producción = 1 salto: nginx del EC2). El endpoint **solo** usa `extractClientIp(req)`; nunca lee `X-Forwarded-For`. CloudFront no está delante de la API (según la skill), así que no hay que subir saltos.

Sonda obligatoria tras desplegar: `curl -H 'X-Forwarded-For: 6.6.6.6'` seis veces seguidas al endpoint debe recibir `429` en la sexta (la cabecera falsa no abre cubetas nuevas).

### 6. Idempotencia

- El frontend genera `idempotency_key` (UUID v4) **una vez por instancia del formulario** y la reutiliza en reintentos y doble clic.
- La tabla del lead tiene índice único en `idempotency_key`. Inserción con `ON CONFLICT DO NOTHING` (o captura de `P2002`) y relectura → responde `200` con la misma `referencia`.
- Correo a Ventas y evento interno se emiten **después del commit** y solo si la fila es nueva.
- Dedupe blando adicional: si el mismo `bucketHash(telefono)` envió otra solicitud en las últimas 24 h, se crea la fila marcada `posible_duplicado = true` y el correo lo indica (no se rechaza: puede ser otra sucursal).

### 7. Persistencia y destino del lead

| Opción | Pros | Contras |
|---|---|---|
| **A. Tabla `marketing_leads` + correo a Ventas** (recomendada) | Fuente de verdad para `generate_lead`, dedupe real, conservación y borrado controlables (OPS-06 2.1: 24 meses) | Requiere migración Prisma y vista mínima en SuperAdmin o export XLSX |
| B. Solo correo a Ventas | Sin migración | No hay fuente de verdad ni idempotencia persistida; el CRM se llena a mano; contrato de medición pide «solicitud aceptada por backend» |
| C. Escribir directo en Google Sheets (CRM Drive) | Llega al CRM actual | Credenciales de Google en el backend, nuevo encargado del tratamiento, fallos externos en la ruta crítica |

Propuesta A (campos): `id`, `referencia` (uuid), `idempotency_key` (único), `nombre`, `telefono_e164`, `email?`, `negocio`, `sector`, `ciudad?`, `canal_preferido`, `mensaje?`, `acepta_tratamiento`, `version_politica`, `acepta_comunicaciones` (default false), `consentimiento_at`, `origen?`, `utm_*?`, `ip_hash` (`bucketHash(ip)`, no la IP en claro), `user_agent_familia` (solo navegador/SO, no la cadena completa), `posible_duplicado`, `estado` (`nuevo`, `contactado`, `descartado`), `created_at`, `purge_after` (= `created_at + 24 meses`, OPS-06 2.1). Al ser modelo global de plataforma (no de tienda), va en el ámbito global de Prisma (skill `vendix-prisma-scopes`). Migración con cabecera `DATA IMPACT` (skill `vendix-prisma-migrations`).

**Notificación:** correo a la bandeja de Ventas (dirección a definir por los socios; la de atención de privacidad confirmada es `admin@vendix.online`) con nombre, negocio, sector, canal preferido y enlace a la ficha; asunto sin datos personales. Fase 2: export diario XLSX para pegar en la hoja «Leads» del CRM, o integración C si se aprueba.

**Respuesta al visitante:** pantalla de gracias con la referencia corta y «Te contactaremos por <canal> en horario hábil». No se envía correo de confirmación en fase 1 (evita que el formulario sirva para enviar correos a terceros).

### 8. Consentimiento (texto a aprobar por PRIV)

- Casilla **obligatoria**, sin marcar: «Autorizo a QUICKSS SOLUCIONES RÁPIDAS DE SOFTWARE S.A.S. a tratar mis datos para responder esta solicitud, según la [Política de privacidad]». El enlace va a `/legal/privacidad` (hoy 404 en GET directo de producción según OPS-11 U08: **bloqueo** antes de publicar).
- Casilla **opcional**, sin marcar: «Quiero recibir novedades y promociones de Vendix por el canal que elegí».
- Se guarda `version_politica` y `consentimiento_at`. Horarios y frecuencia de contacto según OPS-06 punto 3.
- El formulario en sí no usa cookies ni almacenamiento; la analítica sigue su propio consentimiento.

### 9. Eventos (sin PII)

| Momento | Evento | Parámetros |
|---|---|---|
| Primer campo enfocado | `form_start` (opcional) | `form_id=demo`, `placement` |
| 201 nuevo (no replay, no spam) | `generate_lead` | `form_id=demo`, `vertical` (= `sector` de catálogo), `placement` |
| 400 / 429 | ninguno (o `form_error` con `error_type` de catálogo: `validation`, `rate_limit`, `network`) | sin el campo ni el valor |

Prohibido enviar: nombre, teléfono, correo, negocio, ciudad, mensaje, `referencia`, `idempotency_key`. Todo condicionado a `analytics_storage` concedido.

### 10. Frontend (resumen)

- Componente standalone zoneless en la ruta `/contacto` del host comercial (skills `vendix-zoneless-signals`, `vendix-angular-forms`): `FormGroup` tipado, estado `signal()` (`idle | enviando | ok | error`), botón deshabilitado mientras envía.
- Metadatos propios con `applyMarketingPageMetadata` (como `help-center.component.ts`), canonical `https://vendix.online/contacto`, sin parámetros en canonical.
- `?origen=` se lee, se valida contra catálogo y **no** se re-escribe en la URL; ningún dato personal va en la URL.
- Accesible: etiquetas visibles, errores por campo con `aria-describedby`, foco al primer error.

### 11. Plan de pruebas

#### Happy path
1. Envío válido con WhatsApp como canal → 201, fila creada, correo a Ventas, `generate_lead` = 1 en DebugView (con consentimiento).
2. Envío con `acepta_comunicaciones` sin marcar → fila con `false`.
3. Envío con `?origen=pricing&utm_source=google` → origen y utm guardados; canonical sin query.

#### Sad path
4. Sin `acepta_tratamiento` → 400 con mensaje del campo; sin fila; sin evento.
5. Teléfono fijo, con letras o de 9 dígitos → 400.
6. `sector` fuera de catálogo / campo extra → 400.
7. Correo inválido (si se envía) → 400; correo vacío → OK (es opcional).
8. `mensaje` de 1.001 caracteres → 400.
9. Caída de correo (SMTP falla) → la fila queda creada (201) y el fallo se registra para reintento; el visitante no ve error.
10. Política no publicada (`/legal/privacidad` 404) → **no se despliega** el formulario (gate).

#### Spam / abuso
11. Honeypot con contenido → 201 idéntico, sin fila, sin correo, sin evento.
12. Envío 1 s después de obtener `form_token` → descarte silencioso.
13. `form_token` alterado o de hace 3 h → descarte silencioso.
14. Sexto envío en un minuto desde la misma IP → 429; con `X-Forwarded-For` falso rotando → sigue 429 (sonda de trust proxy).
15. Cuarto envío en 24 h con el mismo teléfono desde IPs distintas → 429 por cubeta `rl:demo:tel:*`; la clave de Redis no contiene el número.
16. Doble clic / reintento con la misma `idempotency_key` → una fila, una notificación, 200 en el segundo, un solo `generate_lead`.
17. Mensaje con 5 URL → descarte o 400 (decisión de implementación).

#### Privacidad
18. Revisión de payloads de GA4: ningún valor del formulario aparece.
19. Revisión de logs del backend: no se imprime el cuerpo del formulario.
20. Purga: job que borra o anonimiza filas con `purge_after` vencido (prueba con fecha simulada).

Verificación con curl (API) y Playwright MCP en el vhost local (skill `how-to-test`), con datos de prueba marcados; sin crear leads en producción.
