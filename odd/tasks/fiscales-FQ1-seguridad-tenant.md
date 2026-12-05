# FQ1 · Seguridad multi-tenant y permisos financieros

Fase FQ1 del plan `odd/tasks/modulos-fiscales-siempre-visibles.md` (rama de plan `Vendix-modulos-fiscales`, v2-r6, §8 «FQ1»). Rama: `feat/fiscales-FQ1-seguridad-tenant` · PR #1613 · base `develop`. Riesgo: item 2 (permisos, guardas y aislamiento de tenant) → verificador independiente + RDD. Tests: una ruta por invocación (`npm run buildcheck:test -- src/<ruta>.spec.ts`, rutas relativas a `apps/backend`).

## 1. Lo que pidió Rafael

Frases textuales. Cuando la frase es una respuesta a una pregunta, se cita la Q, la letra que eligió y su DT; el texto entre comillas es el de la opción que eligió en `PREGUNTAS-RAFAEL.md` (Rafael respondió con la letra). La condición que agregó a Q2 está registrada como DT-38 en el plan; su redacción literal no quedó guardada en otra fuente.

- **R1** (encargo, Regla 1, [R-1] del plan §1.2) «Los módulos fiscales y financieros (facturación electrónica, operación fiscal, impuestos, contabilidad, nómina, documentos soporte, y cualquier otro de Finanzas) se ven SIEMPRE, en CUALQUIER plan y sin importar el estado del asistente. Se puede entrar, ver, configurar y manipular todo.»
- **R2** (Q1 = A · DT-37) «Primero seguridad; luego, en paralelo con lo demás, los mensajes de error; nómina, impuestos, contabilidad y cartera se corrigen antes de abrir el menú.»
- **R3** (Q2 = A con condición · DT-38) «Sí, operar: facturas en borrador, asientos manuales, empleados y liquidar nómina; lo único que no sale es el envío a la DIAN.» Condición registrada en DT-38: «cada acción depende de dos cosas: (1) que el plan permita la emisión de ese proceso y (2) que la configuración de la tienda sea suficiente (operativa) para ese proceso concreto. Si falta algo, se avisa qué falta y cómo completarlo (asistente permisivo) sin bloquear el resto del módulo; el envío a la DIAN conserva sus candados.»
- **R4** (regla transversal · DT-68) «NUNCA mostrar identificadores internos al usuario. En pantallas, mensajes, confirmaciones, exportaciones y en lo que dice Vex: siempre nombres reales o etiquetas legibles (cliente, documento, cuenta, registro). Aplica también a Vex: aunque por dentro manipule ids, lo que muestra y confirma va con nombres.»
- **R5** (Q5 = A · DT-43) «Como módulo propio dentro de Finanzas, en la tienda y en la organización, con sus propios permisos.» (Cartera.)
- **R6** (adenda 3, [AQ-1] del plan §2.3, tal como llegó en el encargo) «los módulos financieros están muy atrás; el usuario sale perdido con errores poco claros, datos incorrectos o faltantes y pasos sin guía». Pide «(3) en el plan, una fase temprana que corrija lo que la auditoría encuentre y el estándar como criterio de aceptación de todas las fases y tickets».
- **R7** (regla de Rafael, 3-dic 19:18, sobre este documento) «Cada fase lleva su ODD en `odd/tasks/`, abriendo con «Lo que pidió Rafael» … Cada spec y cada task cita el número que cubre; nada sin cubrir y nada que él no haya pedido. Ambigüedades → «Preguntas para Rafael» en formato ICFES».

## 2. Contexto y alcance

**Historia de usuario.** Como dueño de una tienda en el panel de tienda (`STORE_ADMIN`), quiero que nadie de otra tienda u organización vea o toque mis fallos contables ni mis cuentas por pagar, y que nadie de mi tienda sin permiso de nómina, retenciones o exógena pueda ejecutar esas operaciones, para que abrir los módulos fiscales a todos (R1) no deje ver ni mover datos ajenos (R2).

**Pasos en pantalla / API para probarlo.**
1. Entrar como dueño de la tienda A (seed `owner@techsolutions.co`) → Contabilidad → asientos automáticos pendientes: solo aparecen fallos de A y de su organización sin tienda.
2. Con el token de una tienda de otra organización, pedir el reintento de un fallo de A → «No encontramos ese asiento automático pendiente en esta tienda…» (404), sin número de registro.
3. Con un usuario vendedor (rol `employee`) llamar a `GET /api/store/payroll/runs`, `PATCH /api/store/payroll/runs/:id/pay`, `GET /api/store/payroll/pila/report` y `GET /api/store/exogenous/reports` → «Acceso denegado» (403). Con el dueño → 200, como hoy.
4. Con el vendedor en el POS, agregar al carrito una venta con retención → la retención se sigue viendo en el resumen y el cobro sale igual que hoy.
5. En una organización `fiscal_scope` STORE con tiendas A y B: desde A, Cartera → Cuentas por pagar no lista las de B, y pagar, programar o castigar una de B → no encontrado.
6. Cartera → ordenar por una columna inexistente (`?sort_by=foo`) → 400 «No se puede ordenar la lista por ese campo…»; abrir `/cuentas-por-pagar/abc` → 400, no 500.

**Criterios de aceptación observables.** Lo que la persona ve en los pasos 1-6, sin pantallas con datos de otra tienda ni errores técnicos o con identificadores internos.

**Qué es FQ1.** La primera fase de correcciones (FQ1-FQ11) que R2 pone antes de abrir el menú: cierra C-04, N-04, I-11, K-07 y la parte de seguridad de K-25 de `AUDITORIA-FINANCIERA.md` (R6). Va antes de F1, que quita `ModuleFlowGuard` y dejaría alcanzables estos controladores (plan §8, NR15).

**No entra (va en su fase).**
- `fiscal_scope` ORGANIZATION y los demás modelos de alcance organización con `store_id` (`payroll_novelties`, `fixed_assets`, `budgets`, `employee_advances`, `bank_accounts`, `ap_reception_links`): T1.4 (F1a), que reutiliza el helper de TQ1.4.
- Filtro por tienda de reportes, libro diario, nómina y retenciones bajo ORGANIZATION: T1.3 (F1a).
- Quitar `ModuleFlowGuard` y `isProcessReady` (R3): T1.0/T1.1 (F1a/F1b).
- Mensajes de éxito en inglés, texto por defecto de `ParseIntPipe`, códigos en el `ERROR_MESSAGES` del frontend: FQ2.
- `ParseIntPipe` en nómina: FQ3. `ParseIntPipe` en `:year` de exógena (I-11 lo menciona; TQ1.3 del plan solo nombra `:id`): FQ5. Pantalla de fallos contables (C-04 «cero UI»): FQ6/FQ7. Ordenamiento muerto en las tablas de Cartera (resto de K-25): FQ8.
- Cambios de seed, migraciones o del menú: ninguno en FQ1.

## 3. Requisitos

- **RQ1.1** (R2, R6 · C-04) La lista de fallos de asientos automáticos de una petición solo trae filas de la organización del contexto y, si hay tienda, de esa tienda o sin tienda (`store_id null`). Nunca de otra tienda ni de otra organización. Sin organización en el contexto: lista vacía.
- **RQ1.2** (R2, R4, R6 · C-04 · DT-68) Reintentar (HTTP y herramientas de Vex) un fallo inexistente o ajeno responde 404 `ACC_ENTRY_FAILURE_NOT_FOUND` con el mismo mensaje en español en los dos casos, sin revelar ni mostrar el identificador. En Vex (`list_entry_failures`, `retry_entry_failure`): el error usa el mensaje de `ACC_ENTRY_FAILURE_NOT_FOUND`; lo que Vex muestra y confirma (lista, tarjeta de confirmación, resultado) describe el fallo con nombres legibles (evento, documento, nombre de la tienda, fecha) y nunca con el id del fallo, el `store_id` ni el id del documento de origen. El id solo viaja como manejador interno (`failure_ref`) que Vex no muestra. El texto del error (`error_message` en la lista, «Último error» en la tarjeta y el error de encolado) se sanea antes de exponerlo: los identificadores se cambian por su etiqueta (nombre de la tienda o «Tu tienda», «tu organización», «el documento», «el registro») y se conserva el resto (montos, fechas, códigos PUC, periodo). Requisito firme por la regla transversal R4 (DT-68); P4 resuelta. El cambio de forma es de la salida de las herramientas de Vex, no del HTTP (RQ1.8 sigue igual).
- **RQ1.3** (R2 · C-04) El registro de fallos desde listeners y jobs y la lectura del worker de reintentos conservan `withoutScope()` (corren fuera de una petición), con el porqué escrito en el código.
- **RQ1.4** (R2, R6 · N-04) Corridas de nómina, reglas de nómina y PILA exigen `PermissionsGuard` y un `@Permissions` del seed en cada handler. Sin permiso de nómina → 403 en listar corridas, pagar una corrida y PILA; el dueño → 200.
- **RQ1.5** (R2, R6 · I-11) Retenciones y exógena exigen `PermissionsGuard` (sus `@Permissions` se evalúan) y los `:id` de exógena usan `ParseIntPipe`. Un usuario sin el permiso → 403.
- **RQ1.6** (R2, R5, R6 · K-07) Con `fiscal_scope` STORE, la tienda A no lista, no abre, no paga, no programa ni castiga cuentas por pagar de la tienda B (ni sus pagos ni sus programaciones). ORGANIZATION queda como hoy (T1.4).
- **RQ1.7** (R6 · K-25, parte de seguridad) `sort_by` de cuentas por cobrar y por pagar acepta solo una lista blanca; fuera de ella → 400 con mensaje en español. `sort_order` también se valida con lista blanca (`asc`/`desc`) como parte de la misma validación de entrada (un valor inválido daba 500); queda sujeto a la pregunta P3. Los parámetros numéricos de ruta de los dos controladores de Cartera usan `ParseIntPipe` (400, no 500).
- **RQ1.8** (R1, R3 · no regresión) Quien hoy opera con su rol sigue operando: dueño, administrador y gerente → 200 en todo lo anterior; todos los roles del seed que cobran en el POS (`cashier`, `waiter`, `employee`, `carrier`) siguen viendo la retención del carrito (`POST /store/withholding-tax/preview` → 200). Contratos: solo se agrega el código `ACC_ENTRY_FAILURE_NOT_FOUND`; no cambia ninguna forma de respuesta.
- **RQ1.9** (R4) Ningún mensaje que FQ1 agrega o reescribe muestra identificadores internos (id de fallo, de cuenta, de documento).

## 4. Tasks

| Task | Cubre | Aceptación verificable | Route | Commit |
|---|---|---|---|---|
| **TQ1.1** Fallos de asientos por tenant | R2, R4, R6 · RQ1.1, RQ1.2, RQ1.3, RQ1.9 | Lista con dos organizaciones y dos tiendas: solo propias + organización sin tienda; reintento ajeno o inexistente → 404 en español sin id (HTTP y Vex); sin organización → vacío/404; jobs y worker sin filtro, documentados. | inline | `7677abedf` |
| **TQ1.2** Nómina con guardas y permisos | R2, R6 · RQ1.4, RQ1.8 | Guarda en la clase de los 3 controladores; cada handler con permiso del seed (`store:payroll:runs:read|create|manage`, `store:payroll:rules:read|update`, los de PILA); vendedor → 403; dueño → 200. | inline | `f1ad8e77d` |
| **TQ1.3** Retenciones y exógena | R2, R6 · RQ1.5, RQ1.8 | Guarda en la clase de los 2 controladores; `ParseIntPipe` en los `:id` de exógena; vendedor → 403 en conceptos, certificados y reportes; todos los roles de POS → 200 en `preview`. | inline | `5e5e164d2` |
| **TQ1.4** Cuentas por pagar en STORE | R2, R5, R6 · RQ1.6, RQ1.8 | Organización STORE con A y B: desde A no aparece ni se paga, programa o castiga nada de B; ORGANIZATION sin cambio; helper reutilizable por T1.4. | inline | `4eb13b832` |
| **TQ1.5** Cartera: `sort_by` y `ParseIntPipe` | R6 · RQ1.7 | `sort_by=foo` → 400 en español; todas las columnas ordenables del frontend de tienda y organización siguen aceptadas; `:id=abc` → 400. | inline | `1fd11daa3` |

## 5. Diseño

**Endpoints y guardas.**

| Endpoint (prefijo `/api/store`) | Guarda | Permiso | Error |
|---|---|---|---|
| `GET accounting/entry-failures` | `PermissionsGuard` (ya existía) | `store:accounting:journal_entries:read` | — (lista filtrada) |
| `POST accounting/entry-failures/:id/retry` | ídem + `ParseIntPipe` | `store:accounting:journal_entries:update` | 404 `ACC_ENTRY_FAILURE_NOT_FOUND` |
| `payroll/runs/**` (17 handlers) | `PermissionsGuard` en la clase | `store:payroll:runs:read` (lecturas), `:create` (crear), `:manage` (editar, calcular, aprobar, enviar, pagar, cancelar, DIAN, ajuste, ACH) | 403 `AUTH_PERM_001` |
| `payroll/rules/**` (5) | ídem | `store:payroll:rules:read|update` | 403 |
| `payroll/pila/**` (5) | ídem | los `@Permissions` que ya declaraba | 403 |
| `withholding-tax/**` (14) | ídem | `withholding:read|write|delete`; `preview`: `withholding:read`, `store:pos:access` (cajero, mesero) o `store:cash_registers:open_session` (vendedor, domiciliario) | 403 |
| `exogenous/**` (8) | ídem + `ParseIntPipe` en `:id` | `exogenous:read|write` | 403 / 400 |
| `accounts-payable/**`, `accounts-receivable/**` | ya existía; `ParseIntPipe` en `:id` y `:scheduleId`; DTO con `@IsIn` | sin cambio (R5) | 400 (validación) / 404 |

**Aislamiento.**
- C-04: `AccountingEntryFailureService.currentTenantWhere()` arma `{ organization_id, OR: [{ store_id }, { store_id: null }] }` desde `RequestContextService`; `listUnresolved` y `findOneForCurrentTenant` lo usan. `findOne` sin filtro queda solo para el worker.
- K-07: `StorePrismaService` filtra `accounts_payable`, `ap_payments` y `ap_payment_schedules` (por la relación a `accounts_payable`) con `buildOrgModelStoreScope(fiscal_scope, store_id)`: en STORE, `store_id` propio o `null`; en ORGANIZATION, nada todavía (T1.4).

**Código de error nuevo.** `ACC_ENTRY_FAILURE_NOT_FOUND` (404): «No encontramos ese asiento automático pendiente en esta tienda. Vuelve a la lista de asientos pendientes y elige uno de los que aparecen.» Aditivo (DT-3).

## 6. Pruebas

| Spec (`apps/backend/src/…`) | Prueba |
|---|---|
| `domains/store/accounting/auto-entries/accounting-entry-failure.service.spec.ts` (nuevo) | RQ1.1, RQ1.2, RQ1.3 |
| `ai-engine/tools/domains/accounting.tools.spec.ts` (casos FQ1 TQ1.1 y «R4 · DT-68») | RQ1.2 (Vex), RQ1.9 |
| `domains/store/payroll/payroll-runs/payroll-runs.controller.spec.ts`, `…/calculation/payroll-rules.controller.spec.ts`, `…/pila/pila-report.controller.spec.ts` (nuevos, reflexión + nombres del seed) | RQ1.4 |
| `domains/store/withholding-tax/withholding-tax.controller.spec.ts`, `domains/store/exogenous/exogenous.controller.spec.ts` (nuevos) | RQ1.5 |
| `withholding-tax.controller.spec.ts`: un caso por rol de POS del seed (`cashier`, `employee`, `carrier`, `waiter`) sobre `preview` | RQ1.8 |
| `prisma/services/store-prisma.service.spec.ts` (casos nuevos), `domains/store/accounts-payable/accounts-payable.service.spec.ts` (nuevo, sobre el scoping real) | RQ1.6 |
| `domains/store/accounts-{payable,receivable}/dto/a{p,r}-query.dto.spec.ts` (nuevos) | RQ1.7 |
| `curl` en vivo con dueño, vendedor, cajero y otra organización (pasos 1-6) | RQ1.2, RQ1.4, RQ1.5, RQ1.8 |

## 7. Riesgos y no regresión

- **Roles que pierden acceso al activar `PermissionsGuard`.** Esperado: supervisor, vendedor y cajero sin permisos de nómina reciben 403 en corridas (lo pide TQ1.2). No esperado: cualquier rol que cobra en el POS sin `withholding:read` perdería la retención en pantalla y el cobro saldría sin ella sin aviso (el frontend convierte el 403 en retención 0). RQ1.8 lo impide; se verifica rol por rol contra el seed.
- **Cuentas por pagar de la organización (`store_id null`) en STORE.** Todas las tiendas las siguen viendo y pagando como hoy; con NIT por tienda, pagar una cuenta de la organización desde una tienda cruza entidades fiscales (pregunta P1).
- **Costo.** El filtro de K-07 consulta `organizations` una vez por petición: `resolveFiscalScope` memoriza la promesa por objeto del AsyncLocalStorage; sin ALS (jobs) consulta siempre. Un cambio de `fiscal_scope` se ve en la petición siguiente.
- **Fuga vigente fuera de FQ1.** Con `fiscal_scope` STORE, `payroll_runs` (tiene `store_id`) se filtra solo por organización: la tienda A ve y opera corridas de B (pregunta P2).
- **Contrato.** Solo se agrega un código; la app móvil no consume estos endpoints.
- **Prueba diferencial.** Para cada endpoint tocado, comparar código HTTP por rol del seed antes y después; toda diferencia fuera de «sin permiso → 403» es regresión.

## 8. Preguntas para Rafael

**P1. Cuentas por pagar de la organización (bodega central o gastos aprobados en la organización) cuando cada tienda tiene su propio NIT.**
Hoy cualquier tienda de la organización las ve y las paga.
- **A) Como hoy: cada tienda las ve y las puede pagar; el filtro solo quita lo de otra tienda.**
- B) Solo desde el panel de la organización; la tienda no las ve.
- C) La tienda las ve en solo lectura; se pagan desde la organización.

Por qué A: no le quita a ninguna tienda algo que hoy opera; T1.4 revisa el caso del NIT compartido.

**P2. Corridas de nómina entre tiendas de la misma organización con NIT por tienda.**
Hoy la tienda A ve y puede aprobar o pagar la nómina de la tienda B.
- **A) Cerrarlo ya en FQ1, con el mismo filtro de cuentas por pagar.**
- B) Cerrarlo en F1a (T1.4), antes de abrir el menú.
- C) Cerrarlo en FQ3 (nómina).

Por qué A: «primero seguridad» (Q1); es el mismo filtro y no espera a otra fase.

**P3. Lo que FQ1 ya hizo y el plan no nombraba: validar `sort_order` en Cartera.**
Un valor inválido daba error 500, igual que `sort_by`.
- **A) Se queda en FQ1, junto con la lista blanca de `sort_by`.**
- B) Se quita de FQ1 y va a FQ8 (Cartera).
- C) Se quita sin reemplazo.

Por qué A: es la misma causa del hallazgo K-25 y ya está probada.

**P4. ~~Textos de Vex sobre fallos contables que incluían el número interno~~ — RESUELTA por DT-68 (regla transversal R4).**
No era una decisión abierta: R4 prohíbe mostrar identificadores internos también en lo que dice Vex. Se aplicó en FQ1 (fix2): RQ1.2 lo exige sin condiciones y TQ1.1 lo verifica. Las opciones B y C quedan descartadas.

## Log

- **L1** (3-dic, encargo de esta fase, literal) «Escribir el ODD de la fase FQ1 y validar lo ya implementado contra él … No cambies código de producción: tu entrega es el ODD y un informe de validación.»
- **L2** (3-dic) Fuentes: `PREGUNTAS-RAFAEL.md`; plan §1.2, §2.3, §5.1-§5.4 (DT-37, DT-38, DT-43, DT-68) y §8 FQ1 (TQ1.1-TQ1.5); `AUDITORIA-FINANCIERA.md` (C-04, N-04, I-11, K-07, K-25); `REVIEW-FQ1.md`.
- **L3** (3-dic) Validación del PR #1613 contra este documento: `~/.openclaw/tmp/encargos/modulos-fiscales/VALIDACION-FQ1.md`. Huecos abiertos: RQ1.8 (rol `employee` pierde la retención del POS), verificación en vivo pendiente, CI «Backend Tests» en rojo por un worker de Jest terminado (SIGTERM) en `store-prisma.service.spec.ts`.
- **L4** (3-dic, encargo fix1, literal) «**P1-1 (regresión) · El rol `employee` pierde la vista previa de retención en el POS.** … Inclúyelo donde corresponda (guarda o `@Permissions`) y agrega el caso al spec para que los tres roles sigan viendo la vista previa.» y, sobre P3: «**No la quites**: es una lista blanca de seguridad … Déjala documentada como parte del requisito de validación de entrada del ODD y anota la pregunta para Rafael.»
- **L5** (3-dic) Fix1. `preview` acepta además `store:cash_registers:open_session`: el permiso que propuso la review (`store:payments:process`) no existe en el seed (el filtro de `employee` lo nombra, pero no hay fila), y `carrier` tampoco tenía `store:pos:access` aunque el comentario anterior lo daba por cubierto. Spec por rol del seed: 4/4 roles de POS pasan; `employee` sigue sin `withholding:read` y sin el resto del módulo. P2-2: `fiscal_scope` memorizado por petición. P3-2: nota de codemode corregida. RQ1.7 documenta `sort_order` (P3 sigue abierta). Verificación en vivo (`curl`) sigue pendiente: procedimiento en `RESULTADO-FQ1-fix1.md`.
- **L6** (3-dic, encargo fix2, literal) «en las respuestas/herramientas de Vex para fallos de asientos, **no expongas el id del fallo ni el `store_id`**; usa el mensaje de `ACC_ENTRY_FAILURE_NOT_FOUND` y **nombres legibles** (nombre de la tienda, fecha, documento). Agrega el spec que lo fije.» y «Marca P4 como **resuelta por DT-68** (regla transversal) y deja el requisito firme, sin preguntas abiertas sobre esto.»
- **L7** (3-dic) Fix2. `list_entry_failures` devuelve `label` («Pago FV-1024 · Tienda Centro · 2026-09-15»), `event`, `document`, `store` y `failure_ref` (interno), sin `id`, `store_id` ni `source.id`. `retry_entry_failure`: tarjeta y resultado con el mismo `label`; fallo ajeno o inexistente → mensaje de `ACC_ENTRY_FAILURE_NOT_FOUND` y `error_code`. Nombre de tienda vía `storeNamesForCurrentTenant` (solo tiendas de la organización de la petición). RQ1.2 firme; P4 resuelta por DT-68. Prueba en vivo sigue para QA: `RESULTADO-FQ1-fix2.md`.
- **L8** (3-dic, encargo fix3, literal) «sanea el mensaje antes de exponerlo (quita ids numéricos y claves internas, deja el texto legible del error y el nombre de la tienda/documento cuando aplique) y agrega el spec que fije que un `error_message` con ids sale sin ellos. Si el saneo puede romper un mensaje útil, conserva la descripción y reemplaza solo los identificadores por su etiqueta («Tu tienda», «el documento»).»
- **L9** (3-dic) Fix3. `sanitizeFailureMessage` en `accounting.tools.ts` se aplica a `error_message` de `list_entry_failures`, a «Último error» del `preview` de `retry_entry_failure` y al error de encolado. Un `#id` cualquiera pasa a «el documento» (no al número del documento del fallo: puede ser de otra entidad). RED observado sobre `HEAD`; spec 49/49. P3-1 de la r3: el ODD ya cita `pila/report`. Prueba en vivo sigue para QA: `RESULTADO-FQ1-fix3.md`.
