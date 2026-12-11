# Cuentas contables de raíz: significado validado en todo código que viene del sistema

Objetivo: que ningún camino asigne una cuenta por número sin validar su significado, en planes sembrados e importados; si no coincide, nunca en silencio.
Rama `feat/cuentas-contables-gobernanza` (PR #1836, sin push desde aquí). Entrega: commits por tarea en la rama; push/PR los hace Perla.
Tests: Jest backend uno por uno (`~/.openclaw/workspace/scripts/heavy-lock.sh run -- npx jest -c jest.isolated.config.js <spec>` desde `apps/backend`); specs de frontend uno por uno con el cerrojo; sin servidores de desarrollo.

## Lo que pidió Rafael (copia textual de PEDIDO.md)

1. «el PR #1836 de cuentas contables se reabre, pero con un agente NUEVO»
2. «Esta vez nada de parches: hay que solucionarlo DE RAÍZ y que no quede ningún error.»
3. «Alcance: todo el mecanismo de cuentas por defecto y mapeos en planes importados y propios.»
4. «Cubre todos los huecos de la r11 (retenciones, propuesta del asistente, conceptos de retención nuevos, carga inicial)»
5. «y cualquier otro camino que asigne cuentas por número sin validar su significado.»
6. «Hay que inventariar TODOS los puntos de asignación antes de tocar código.»
7. (de la orden previa, 10-dic) «validar nombre/tipo además del número, y si no coincide, no asignar en silencio (avisar o dejar sin asignar)»
8. Siguen vigentes C1–C6 de TICKET.md (pedido original del 9-dic).

## Historia de usuario

Como contador o dueño de una tienda Vendix con el PUC sembrado por Vendix o con un plan importado (Decreto 2650 u otro), quiero que cada asiento automático, cada propuesta del asistente y cada cuenta que el sistema asigna por su cuenta solo use una cuenta cuyo nombre, tipo y naturaleza correspondan al concepto, para que mi contabilidad nunca quede en una cuenta ajena sin que yo me entere.

Pasos en pantalla para probarlo:
1. Tienda con el PUC de Vendix: Contabilidad → Configuración → Mapeos. Todas las filas por defecto salen en verde, igual que hoy. Vender, comprar, aprobar un gasto o hacer una carga inicial de inventario genera el asiento como siempre.
2. Tienda con plan importado donde 510568 se llama «Aportes ARP» y 413505 «Venta de vehículos automotores»: en Mapeos, «Aportes salud del empleador» y «Ingreso por venta» salen en rojo con el texto «En tu plan, 510568 es "Aportes ARP": no corresponde a este concepto. Elige una subcuenta». Si el plan tiene una única cuenta con el significado correcto (p. ej. «Aportes a EPS» con otro número), la fila sale en azul: «Usamos 510569 "Aportes a EPS", equivalente a la cuenta del sistema».
3. En esa tienda se aprueba una nómina: el asiento usa la cuenta equivalente; si no la hay, el asiento SE CONTABILIZA en la cuenta transitoria 289590 «Partidas por Clasificar» y queda un aviso en la bandeja de asientos (flujo, clave, «la cuenta del sistema 510568 es “Aportes ARP” en tu plan», «se registró en 289590 Partidas por Clasificar», «elige la subcuenta en Mapeos y reclasifica con un asiento manual») y, en Contabilidad, un aviso de una línea lleva a Mapeos. Al elegir la cuenta en Mapeos, los siguientes asientos la usan.
4. Asistente fiscal → paso de mapeos → «Aplicar propuesta»: solo aplica las cuentas que coinciden en significado; las otras quedan marcadas «Requiere tu elección» y no se aplican.
5. Retenciones → crear un concepto de servicios sin cuenta en el plan importado (236520 = «Comisiones»): se guarda sin cuenta propia y muestra «La cuenta del sistema no corresponde en tu plan; este concepto usará el mapeo de retención (revisa Mapeos)».
6. Mapeos: elegir a mano una cuenta (aunque su nombre difiera del sistema) y guardar: se respeta y sale en verde «Elegida por ti».

Criterios de aceptación observables:
- Ninguna fila de Mapeos sale verde si el motor no va a contabilizar en esa cuenta, y el texto de cada fila dice exactamente lo que hará el motor.
- Ningún asiento automático usa un código del sistema cuyo nombre, tipo o naturaleza no correspondan; usa el equivalente mostrado o se contabiliza en «Partidas por Clasificar» con aviso visible (flujo, clave, motivo, cómo reclasificar). Ningún flujo queda sin asiento por este motivo.
- Las cuentas elegidas por el usuario no se tocan ni se reemplazan.
- Asientos ya contabilizados intactos; todo asiento creado cuadra.

## Inventario

Rutas de backend relativas a `apps/backend/src/`, de frontend a `apps/frontend/src/app/`. Líneas en HEAD `2b7c9ec529` (rama más merge de develop del 11-dic). «Guard20» = `DEFAULT_ACCOUNT_NAME_GUARD` (`common/services/data/default-account-mappings.data.ts:1213`), que solo cubre 20 códigos, solo nombre/tipo/naturaleza y solo líneas marcadas `default_mapping_key`. «2650» = plan importado del Decreto 2650 u otro con nombres propios.

### A. Motor de posteo (`domains/store/accounting/auto-entries/`)

| # | archivo:línea | Qué asigna | Origen del código | Existe | Postable/activa | Significado | Usuario/auto | Sembrado vs 2650 | Riesgo |
|---|---|---|---|---|---|---|---|---|---|
| A1 | `auto-entry.service.ts:488` `resolveAccountLine` (~182 llamadas, ~60 handlers) | Cualquier clave de mapeo | fila tienda > fila org > `DEFAULT_ACCOUNT_MAPPINGS` (vía `getMapping`) | Solo en `createAutoEntry` | No | Guard20 solo si `source='default'` (marca `default_mapping_key`, `:509`) | Mixto | Sembrado ok. 2650: 413505, 613505, 143505, 130505, 220505, 370505, 2408xx, 5105xx no guardados… se contabilizan en la cuenta de otro significado | ALTO |
| A2 | `auto-entry.service.ts:1924-1948` (guard de `createAutoEntry`) | Valida líneas con `default_mapping_key` | Guard20 | Sí (`:1990` lanza si falta) | **No** valida `accepts_entries`/`is_active` para mapeos | Guard20 (`includes` + tipo + naturaleza) | — | Solo 20 de ~115 códigos del sistema | ALTO |
| A3 | `auto-entry.service.ts:795-807` `resolveWithholdingLines` (respaldo) | Retención practicada (2365/2367/2368) y sufrida (135510/135515/135517) | `getMapping` directo | No | No | **Ninguno** (no marca `default_mapping_key`) | Auto | 2650: 135510 = Anticipo de ICA, 236525 = Servicios → formulario 350 y exógena distorsionados | ALTO (r11 H1) |
| A4 | `auto-entry.service.ts:795` (concepto) | Cuenta del concepto de retención | `withholding_concepts.account_code` | Sí | Sí | Solo prefijo por tipo | Usuario o default persistido (ver C3) | Prefijo correcto no implica significado | MEDIO |
| A5 | `auto-entry.service.ts:1349` `splitRevenueByDeclaredAccount` | Ingreso por defecto de factura (`:2913`), pago POS (`:4266`), crédito (`:4569`), devolución (`:6432`), separé (`:8152`) | `getMapping` directo | No | No | **Ninguno** | Auto | 2650: 413505 no es «Venta de mercancías» | ALTO |
| A6 | `auto-entry.service.ts:1380-1410` | Ingreso por línea: snapshot > variante > producto > categoría | override de entidad | Sí | Sí | `ANY_POSTABLE_ACCOUNT_RULE`: cualquier prefijo para producto/variante | Usuario | Un 1105 o 2xxx como ingreso pasa | ALTO |
| A7 | `auto-entry.service.ts:261` `resolveEntityOrMappingLine` (gasto `:4682/:9820/:9871`; depreciación `:8379/:8390/:8459`) | Gasto por categoría; depreciación/gasto por categoría de activo | entidad > `resolveAccountLine` | Sí | Sí | Prefijo por regla | Usuario | Respaldo hereda A1 | MEDIO |
| A8 | `auto-entry.service.ts:3995-4030` | Contrapartida de cobro | `bank_accounts.chart_account_id` > `store_payment_methods.custom_config.accounting.account_code` > clave | Sí | Sí | **No** (ni clase 11) | Usuario | — | ALTO |
| A9 | `auto-entry.service.ts:7357, 7851, 7924` + `resolveBankAccountChartCode` `:7416` | Banco en anticipos, cuotas, depósitos | cuenta bancaria | Sí | Sí | No | Usuario | — | MEDIO |
| A10 | `auto-entry.service.ts:4943` `resolvePayrollCostCenterLine`, `:4983` | Gasto de nómina por centro de costo | `clave.<cc>` > `clave` | Al postear | No | Guard20 solo para 5105/5205/7205-68/69/70 si default | Auto | Provisiones 25xx, 5105xx restantes sin guard | ALTO |
| A11 | `auto-entry.service.ts:355` `postedLedger`, `:386` `reversalLines` | Reversas de gasto y baja de activo | asiento original | Heredado | No | Heredado | Auto | Reproduce lo posteado | BAJO |
| A12 | `auto-entry.service.ts:7246-7262` `onInventoryAdjusted` | Carga inicial (`inventory.initial_load.equity` → 370505) y faltantes (`inventory.adjusted.shrinkage` → 529505) | A1 | Al postear | No | 370505 **fuera** del Guard20; 529505 dentro | Auto | Plan heredado de 198 cuentas sin 3705 → 370505 no existe → bandeja (r10 H2, sigue abierto: la migración solo crea 1320 en el paso 1a) | ALTO (r11 «carga inicial») |
| A13 | `accounting-events.listener.ts:30-48` `resolveSaasLine` | Doble asiento SaaS (`saas_subscription_expense.*`, `saas_revenue.*`) | `getMapping` directo | No | No | **Ninguno** | Auto | — | MEDIO |
| A14 | `auto-entry.service.ts:9705` (intercompañía) | CxC intercompañía en `intercompany_transactions` | `getMapping` directo + `findFirst` por código | Sí | No | **Ninguno** | Auto | 2650: 132005 puede ser otra vinculada | MEDIO |
| A15 | `auto-entry.service.ts:10132` (liquidación de IVA) | Lee saldos de IVA generado/descontable | `getMapping` directo | No | No | **Ninguno** | Auto | Liquida IVA con saldos de una cuenta ajena | MEDIO |
| A16 | `auto-entry.service.ts:3191` `codeOf`, `:8675` `getProvisionAvailableBalance` | Lecturas (propina/descuento; saldo de provisión de liquidación) | `getMapping` directo | No | No | Ninguno | Auto | Distorsiona cálculos, no postea | MEDIO |
| A17 | `auto-entry.service.ts:3174, 3315, 3324` | Heurística `startsWith('4' / '1355')` | Literal de prefijo | — | — | — | Auto | Prefijo estable | BAJO |
| A18 | `journal-entries.service.ts:610-624, 773-785, 970-977`; `journal-entry-flow.service.ts:163-197`; `journal-entries-bulk-import.handler.ts:150-195` | Asiento manual, reverso manual, importación de asientos | Usuario | Sí | Sí | No aplica (usuario) | Usuario | — | BAJO |

Cuentas fijas en código que asignan una línea: **ninguna** (la `'2365'` de retenciones ya se quitó). Los literales restantes son prefijos de reglas (`entity-account-code.ts`), heurísticas (A17) o el resumen de IVA de la IA (`ai-engine/tools/domains/accounting.tools.ts:1222-1249`, lectura por rango 2408).

### B. Mapeos y asistente

| # | archivo:línea | Qué hace | Origen | Existe | Postable/activa | Significado | Usuario/auto | Sembrado vs 2650 | Riesgo |
|---|---|---|---|---|---|---|---|---|---|
| B1 | `domains/store/accounting/account-mappings/account-mapping.service.ts:391-480` `getMapping` | Resuelve tienda > org > default, caché 300 s | fila o constante | No (default) | No | No | Auto | Devuelve el número sin mirar el plan | ALTO (raíz) |
| B2 | `account-mapping.service.ts:489-690` `getMappings` + `mappingAccountStatus` | Estado por fila en Mapeos | ídem | Sí | Sí | Guard20 solo `source='default'` (`:675-677`) | Auto | Fila persistida (org/tienda) con cuenta ajena sale `ok` | ALTO |
| B3 | `account-mapping.service.ts:278-380` `getIndustrySuggestions` | Propuesta por industria (todas las claves) | `DEFAULT_ACCOUNT_MAPPINGS` + presets (`industry-account-presets.data.ts:52-59`: 412095, 413005, 413505, 414005, 414010, 417005, 612095, 613005, 613505, 614005, 614010, 617005) | Sí | Sí | **No** | Auto propone | 2650: 414010 = campamentos; propone el código del sistema aunque la fila esté en `name_mismatch` | ALTO (r11 H1, H8) |
| B4 | `account-mapping.service.ts:700-760` `upsertMapping`, `:834-905` `bulkUpsertMappings`, `assertAccountsUsableForMapping` `:775` | Persiste filas | Cliente | Sí | Sí | No; ni tipo respecto de la clave (un ingreso a una cuenta de gasto pasa) | Usuario o asistente | La fila persistida queda fuera de todo guard | ALTO |
| B5 | `account-mapping.service.ts:912-935` `resetToDefaults` | `deleteMany` de filas de la tienda u org | — | — | — | — | Usuario | Borra también lo elegido a mano | MEDIO |
| B6 | `domains/organization/accounting/account-mappings/account-mappings.service.ts` | Reenvía a B2/B4 | — | Sí | Sí | No | Usuario | Hereda B2/B4 | MEDIO |
| B7 | `domains/superadmin/accounting/account-mappings/account-mappings.service.ts:28-95` (lista sin `account_status`), `:115-197` `setOverride`/`resetOverride` (sin `invalidateCache`) | Mapeos de plataforma | Cliente | Sí | Sí | No | Usuario | Pantalla sin avisos; motor lee valor viejo hasta 300 s | MEDIO |
| B8 | `shared/components/fiscal-activation-wizard/utils/account-mapping-suggestion.util.ts:41-58` `suggestionPatch` | «Aplicar propuesta» al formulario | B3 | Indirecto | Indirecto | No | Usuario | Aplica 510568 a una fila rota en plan 2650 | ALTO (r11 H1) |
| B9 | `shared/components/fiscal-activation-wizard/steps/fiscal-accounting-mappings-step.component.ts:658-679` | «Continuar» hace PUT de **todas** las claves con cuenta, también las que seguían en default | Formulario | Sí | Sí | No | Usuario | Convierte defaults en filas persistidas → salen del guard | ALTO |
| B10 | `fiscal-accounting-mappings-step.component.ts:575-590`; `shared/components/forms/account-mappings-form/account-mappings-form.component.ts:44` | «Aplicar defaults» = `POST reset` (borra filas) | — | — | — | — | Usuario | Etiqueta engañosa | MEDIO |
| B11 | `private/modules/store/accounting/components/account-mappings/account-mappings.component.ts:329-340` `effectiveStatus` | Marca `ok` toda fila editada en sesión | Selector | — | — | No | Usuario | Verde sin validar | MEDIO |
| B12 | `private/modules/store/accounting/components/shared/accounting-finder.ts:217-230` | Textos de estado; «no recibe asientos» para agrupación | `account_status` | — | — | — | Auto | Contradice A2: una fila persistida en agrupación **sí** se contabiliza | MEDIO |
| B13 | `shared/components/account-select/account-select.component.ts:549`, `shared/services/chart-account-lookup.service.ts:266-286`, `private/modules/store/products/components/account-code-select.component.ts:267-270` | Selectores | API | Sí | Sí (el de producto no filtra a propósito) | Prefijo | Usuario | — | BAJO |

### C. Siembras, migraciones, deploy, entidades e importadores

| # | archivo:línea | Qué crea/persiste | Origen | Existe | Postable/activa | Significado | Usuario/auto | Sembrado vs 2650 | Riesgo |
|---|---|---|---|---|---|---|---|---|---|
| C1 | `apps/backend/prisma/seeds/default-account-mappings.seed.ts:48-93` (en `seed-production.ts:24`, corre en cada deploy: `.github/workflows/deploy-backend-ec2.yml:497`) | Filas de org (`store_id=null`) por cada clave | `DEFAULT_ACCOUNT_MAPPINGS` | Sí, por org (mapa código→id sin entidad: gana la última) | No | No | Auto | Crea filas «de usuario» con códigos del sistema → exentas del guard | ALTO (r11 H1) |
| C2 | `apps/backend/prisma/seeds/default-puc.seed.ts:72-150` (solo `seed.ts`) | PUC; `update` de nombre/tipo/naturaleza si el código existe | `colombia-puc.data.ts` | — | — | Pisa significado | Auto (dev) | Renombraría un plan importado | MEDIO |
| C3 | `apps/backend/prisma/seeds/withholding-tax.seed.ts:154-190` (solo `seed.ts`) | `withholding_concepts.account_code` | `RETEFUENTE_ACCOUNT_BY_APPLIES_TO`, `236505` | No | No | No | Auto (dev) | — | MEDIO |
| C4 | `domains/store/withholding-tax/withholding-tax.service.ts:105-116` `createConcept`; `:132-172` `updateConcept` | Default por `applies_to` persistido en el concepto | `RETEFUENTE_ACCOUNT_BY_APPLIES_TO` | Sí | Sí | Solo prefijo 2365 | Auto, persistido | 2650: 236520 = Comisiones, 236525 = Servicios | ALTO (r11 H1) |
| C5 | Migración `20270310090000_…`, paso 1a (`:64-82`) | Padre 1320 | VALUES | Padre por código | — | No | Auto | Falta 3705 → 370505 no se crea en planes de 198 cuentas (r10 H2) | ALTO |
| C6 | Misma, paso 1b (`:84-95`) | 73 auxiliares | VALUES | Padre por código | **No filtra** `p.accepts_entries = FALSE`; `level = 4` fijo | No compara nombre del padre | Auto | Cuelga hijos de un padre postable o de otro significado | MEDIO (r11 H5) |
| C7 | Misma, pasos 2 y 3 (`:200-410`, `name_guard`) | Mueve `account_id` de filas en agrupación | VALUES | Sí | Destino activo y postable | 20 códigos, solo nombre, igualdad exacta (TS usa `includes`) | Auto | ~170 claves se mueven sin revisar significado | MEDIO |
| C8 | Misma, `:300-303` y `:654-657` | `settlement.paid.{severance,severance_interest,bonus,vacation}` → 261005 | VALUES | — | — | — | Auto | Claves que ningún handler usa, y cruzan de padre (2615/2620 → 2610) | BAJO (r11 H7) |
| C9 | Migración `20270311090000_…` | `account_code` de 7 conceptos sembrados | VALUES | Sí | Sí | Nombre exacto, sin tipo/naturaleza | Auto | Único camino con guard de nombre completo | BAJO |
| C10 | Migraciones `20260702100007_seed_puc_236505` y anteriores (`20260719170000`, `20260704120000`, `20261201090000`) | Auxiliares y un `UPDATE` que renombra 236505 | VALUES | Padre por código | — | No | Auto | Histórico ya aplicado: no se reescribe | BAJO (fuera de alcance, ya desplegado) |
| C11 | `common/services/default-chart-of-accounts-seeder.service.ts:151-231` (`POST seed-default`, `force=true`) | Siembra; con `force` actualiza nombre/tipo/naturaleza/postable/activa de cuentas existentes por número | `colombia-puc.data.ts` | — | — | Pisa significado | Usuario | Convierte un plan 2650 a nombres Vendix, también cuentas con movimientos | ALTO |
| C12 | `domains/store/accounting/chart-of-accounts/chart-of-accounts.service.ts:255-312` `create`, `:316-406` `update` | Cuentas a mano; renombrar o cambiar tipo/naturaleza de una cuenta mapeada | Usuario | — | — | No avisa a mapeos que la usan | Usuario | Un mapeo puede cambiar de significado sin aviso | MEDIO |
| C13 | `shared/components/fiscal-activation-wizard/steps/fiscal-puc-step.component.ts:225-236` (importar CSV) | POST por fila con `code,name,account_type,parent_code` | CSV | — | — | — | Usuario | El DTO exige `nature` y no admite `parent_code` (`forbidNonWhitelisted`, `main.ts:311`): **la importación falla con 400**. No hay otro importador de PUC | ALTO (planes importados) |
| C14 | `domains/store/products/products.service.ts:394-425` (`:1410`, `:4831`), `product-variant.service.ts:52-65`, `products-bulk-edit.service.ts:330, 810, 1584-1596` → `auto-entry.service.ts:942` `validateProductAccountCodes` | `account_code` de producto/variante (también en lote) | Usuario | Sí (por org, no por entidad) | Sí | **No exige clase 4** | Usuario | Gasto o pasivo como ingreso | ALTO |
| C15 | `bank-accounts.service.ts:332-345, 401-416` | `chart_account_id` | Usuario | Sí (sin entidad) | **No** | No exige clase 11 | Usuario | — | ALTO |
| C16 | `store-payment-method.dto.ts:24` (`custom_config?: any`) | `custom_config.accounting.account_code` | Usuario | No al guardar | No al guardar | No | Usuario | Se ignora al postear con un warning de log | MEDIO |
| C17 | `domains/store/expenses/expenses.service.ts:465-505`, `domains/store/categories/categories.service.ts:72-76, 211-215`, `domains/store/accounting/fixed-assets/fixed-asset-categories.service.ts:71-84` | Cuenta de categoría de gasto (5/6/7 sin 54/59), de producto (41/42 sin 4175), de activo (1592/1597; 5160/5165/5260/5265/73) | Usuario | Sí | Sí | Prefijo | Usuario | — | BAJO (elección del usuario con regla de clase) |
| C18 | Baja de activo: `auto-entry.service.ts:8503-8512` | Costo del activo siempre de `disposal.fixed_asset.asset_cost` (152005) | Mapeo | — | — | — | Auto | Vehículo/equipo de cómputo deja saldo y 152005 negativo | MEDIO (r11 H4) |
| C19 | Default `disposal.fixed_asset.gain` → 425005 (`default-account-mappings.data.ts:621`) | Utilidad en venta de PPE | Default | — | — | Guard20 | Auto | El PUC de Vendix nombra 4245 «Utilidad en venta de inversiones» y 4250 «Utilidad en venta de PPE» (`colombia-puc.data.ts:466-469`); en el 2650 es al revés | MEDIO (r11 H3) |
| C20 | `ai-engine/tools/domains/accounting.tools.ts:2231, 2394, 2605` | Crear/editar cuenta y mapeo desde la IA | Usuario vía IA | Heredado | Heredado | Heredado | Usuario | Heredan C12 y B4 | MEDIO |
| C21 | `apps/backend/prisma/seeds/vendix-platform-org.seed.ts:170-205` | `5295.01`, `1305.99` de plataforma | Literal | Padre | — | No | Auto | Solo plataforma | BAJO |
| C22 | Migraciones `20270310090000` (paso 2) y `20270312090000` (backfill de `origin`) — hallado en r1 H2 | Filas que siguen en un default **histórico** del sistema distinto de `left(default, 4)`: aportes patronales en 5110 «Honorarios», provisiones en 5205, liquidación en 2610–2625, saldo a favor en 2335 (30 pares, `FORMER_SYSTEM_DEFAULTS`) | Seeds anteriores (git) | Sí | Agrupación | No | Auto, pero se marcaban `user` y el paso 3 las movía por número (5110 → subcuenta de Honorarios) | — | ALTO (corregido en r1) |

Sin `account_code` propio (no aplican): centros de costo, conceptos de nómina (van por claves), onboarding, importación masiva de productos.

## Diagnóstico de raíz

1. **El significado se valida con una lista negra, no con un catálogo.** `defaultAccountNameMismatch` devuelve «ok» para cualquier código fuera de los 20 guardados. Hay ~115 códigos distintos que el sistema elige por su cuenta (97 en `DEFAULT_ACCOUNT_MAPPINGS`, 12 de presets, 5 de retefuente, más los que crea la migración) y 95 no tienen significado esperado declarado. En un plan importado del 2650 basta con que el número exista.
2. **No hay un único punto de resolución.** `getMapping` devuelve un número y nueve llamadores lo usan directo (A3, A5, A13, A14, A15, A16 y la cascada de nómina). El guard vive en `createAutoEntry` y depende de una marca (`default_mapping_key`) que solo pone `resolveAccountLine`. Cada camino nuevo nace sin guard.
3. **«Sistema» y «usuario» se confunden al persistir.** El seed de cada deploy (C1), el «Continuar» del asistente (B9) y «Aplicar propuesta» (B8) escriben filas con códigos del sistema; el guard exime toda fila persistida porque asume que la eligió el usuario. Por eso el diseño de r10 tiene fugas: el número del sistema se «blanquea» al guardarse.
4. **La pantalla calcula el estado por su lado.** `getMappings` replica parte de la lógica del motor (y la del frontend la vuelve a replicar en `effectiveStatus`), con lo que pantalla y motor divergen (B2, B11, B12).
5. **Elecciones del usuario sin regla de clase en tres entidades** (producto/variante, cuenta bancaria, medio de pago) y sin regla de tipo en el mapeo manual: no es un problema de significado del sistema, pero sí asignación por número sin validar.
6. **El único camino para traer un plan propio está roto** (C13) y el sembrador con `force` puede reescribir el significado de un plan importado (C11).

## Diseño de raíz (uno solo)

**D1. Catálogo de significado** — `apps/backend/src/common/services/data/system-account-meanings.data.ts` (nuevo, único). Para cada código que el sistema puede elegir: `{ code, names: string[], account_type, nature, auxiliary: true }`. `names[0]` es el nombre del PUC de Vendix (se deriva de `colombia-puc.data.ts`, no se copia); el resto son nombres equivalentes aceptados (p. ej. el del 2650 cuando significa lo mismo, «Nacionales» para 130505/220505). Cada alias del 2650 se cita contra el texto oficial del Decreto 2650 en un comentario; si no se puede verificar, no se añade alias (falla cerrado). Reemplaza a `DEFAULT_ACCOUNT_NAME_GUARD` (que queda como lista de «significados en conflicto conocidos», solo para el mensaje). Spec: todo código de `DEFAULT_ACCOUNT_MAPPINGS`, presets, `RETEFUENTE_ACCOUNT_BY_APPLIES_TO`, conceptos sembrados y VALUES de la migración tiene entrada.

**D2. Una sola regla de coincidencia** — `matchSystemAccount(code, account)` en el mismo módulo: `ok` si la cuenta está activa, acepta movimientos, su tipo y naturaleza son los del catálogo y su nombre normalizado contiene todas las palabras significativas de alguno de `names`; si no, `meaning_mismatch` (con el motivo: `not_postable`, `inactive`, `type`, `nature`, `name`). Nombre desconocido = no coincide (falla cerrado). Se exporta también como datos para el frontend vía API (el frontend no reimplementa la regla).

**D3. Un solo resolvedor** — `AccountMappingResolver.resolve({ organization_id, store_id, accounting_entity_id, mapping_key })` en `domains/store/accounting/account-mappings/` devuelve `{ account_code | null, source: 'store'|'organization'|'default', origin: 'user'|'system', status: 'ok'|'equivalent'|'meaning_mismatch'|'missing', expected, actual, equivalent_code? }`:
- Fila con `origin='user'`: se respeta; solo se exige que exista, esté activa y acepte movimientos (si no, `meaning_mismatch` con motivo `not_postable`/`inactive`: nunca se contabiliza en silencio en una agrupación).
- Código del sistema (default, o fila con `origin='system'`): se aplica D2. Si no coincide, se busca un **equivalente** en el plan de la entidad: exactamente una cuenta activa, postable, del mismo tipo y naturaleza, cuyo nombre coincida con `names`. Si hay una → `equivalent` (se usa y se informa). Si no hay o hay varias → `meaning_mismatch`, `account_code = null`.
- `getMapping` pasa a privado del resolvedor; un spec de arquitectura falla si aparece `account_mapping_service.getMapping(` fuera de él.

**D4. Origen persistido** — columna `accounting_account_mappings.origin VARCHAR(10) NOT NULL DEFAULT 'user'` (`'user'|'system'`). Backfill: `'system'` para filas cuyo código es el default de su clave o un preset de esa clave (las sembró el deploy o el asistente); el resto `'user'`. Guardar desde el selector de Mapeos = `'user'` (es una elección explícita, aunque sea el mismo número: así el usuario puede «confirmar» un código del sistema en su plan). Lo aplicado por «Aplicar propuesta» = `'system'`. El seed deja de crear filas (los defaults viven en código).

**D5. Comportamiento cuando no coincide, por tipo de camino**

| Camino | Coincide | Equivalente único | No coincide |
|---|---|---|---|
| Posteo (todo `AES`, listener SaaS, intercompañía) | Contabiliza | Contabiliza en el equivalente; aviso informativo en la bandeja (`DETECTED_DEFAULT_EQUIVALENT`) | **Contabiliza en la transitoria «Partidas por Clasificar»** (D7) y deja aviso en la bandeja con causa `DETECTED_ACCOUNT_SUSPENSE` (flujo, clave, motivo y cómo reclasificar); aviso de una línea en el módulo de Contabilidad que lleva a Mapeos (no en el panel principal). Igual para una fila elegida por el usuario que hoy es agrupación o inactiva, y para un código de mapeo que no existe en el plan sin equivalente. Decisión de Rafael P1 = B |
| Lecturas (IVA, provisión, `codeOf`) | Lee | Lee el equivalente | Devuelve null y el llamador degrada como hoy con «sin mapeo» (la liquidación de IVA avisa en su pantalla) |
| Pantalla de Mapeos (tienda, org, superadmin) | Verde «Cuenta del sistema» / «Elegida por ti» | Azul «Usamos Z, equivalente» | Rojo con el motivo y «mientras no elijas una, los asientos de este concepto van a Partidas por Clasificar»: el mismo resultado del resolvedor que usa el motor |
| Propuesta del asistente | Se propone | Se propone el equivalente | Se omite de «Aplicar propuesta» y se muestra «Requiere tu elección» |
| Creación/edición de concepto de retención | Se guarda la cuenta | Se guarda el equivalente | Se guarda sin `account_code` (el concepto usa el mapeo por tipo, que pasa por el resolvedor) y la respuesta trae el aviso que muestra el modal |
| Seed (deploy) | No crea filas (D4) | — | — |
| Migraciones | VALUES generados desde el catálogo; solo mueven/crean si coincide (mismo D2 en SQL: tipo, naturaleza, nombre normalizado con `unaccent`/`lower`) | No elige equivalentes en SQL | No toca la fila |

**D6. Elecciones del usuario** se respetan siempre en significado. Solo se exige la regla estructural de la clave o la entidad: activa, postable, de la entidad, y del tipo contable que espera el concepto (mapeo manual: mismo `account_type` que el catálogo de la clave; producto/variante: 41/42 como la categoría; cuenta bancaria: 1105/1110/1120; medio de pago: 11xx). Las que hoy no cumplen no se borran: Mapeos y la entidad las marcan y el motor sigue D5.

**D7. Cuenta transitoria «Partidas por Clasificar»** (decisión de Rafael P1 = B, 11-dic 12:10). Código **289590**, pasivo, naturaleza crédito, auxiliar bajo **2895 Diversos** (28 Otros pasivos). Criterio: el PUC colombiano no trae una cuenta de suspenso propia; 2895 «Diversos» agrupa pasivos varios en el PUC de Vendix y en el Decreto 2650, y en el 2650 sus subcuentas son 289505 (préstamos de productos), 289510 (reembolso de costos exploratorios), 289515 (programa de extensión agropecuaria) y 289595 (otros): **289590 está libre** en ambos planes, así que no choca con un significado oficial. Entra al catálogo D1 y se valida igual que cualquier código del sistema. Resolución por entidad contable (`AccountMappingResolver.ensureSuspenseAccount`): 1) cuenta activa y postable cuyo nombre coincide con «partidas por clasificar» (cualquier código, pasivo crédito); 2) si no, se crea 289590 bajo 2895 cuando el código está libre y 2895 es agrupación «Diversos» (se crea 2895 bajo 28 si falta, si 28 existe y es agrupación); 3) si 289590 está ocupado por otro significado, se prueban 289580 y 289570. Si nada es posible, el asiento cae al camino de error de siempre (bandeja con reintento). Se siembra en `colombia-puc.data.ts` (tiendas nuevas) y una migración idempotente la crea en cada plan existente (sin tocar cuentas existentes ni asientos). Reclasificar = asiento manual de 289590 a la cuenta correcta; el aviso lo dice.

**Cobertura de los MINOR de r11:**
- H2 (flujo sin asiento): resuelto por D5 + D7: equivalente o transitoria con aviso; ningún flujo queda sin asiento por significado (P1 = B).
- H3 (425005): no se cambia el default; el PUC de Vendix nombra 4250 «Utilidad en venta de PPE» y es coherente con su flujo. En un plan 2650, 425005 no coincide en significado → D5 (equivalente «utilidad en venta de propiedades, planta y equipo» o bandeja). Así el plan importado nunca lo usa en silencio.
- H4 (costo del activo en la baja): se implementa `fixed_asset_categories.asset_account_code` (auxiliar 15xx sin 1592/1597), cascada categoría > mapeo en la baja (T10).
- H5 (padre postable, nivel fijo): se corrige en la migración `20270310090000` (no está en develop ni en producción): `p.accepts_entries = FALSE`, `p.level + 1` y el nombre del padre validado con el catálogo.
- H7 (claves muertas `settlement.paid.*`): se sacan de los movimientos de la migración y del catálogo visible de Mapeos.
- H6 y H8: H6 (textos) entra en T7; H8 (414010) lo cubre D5 en la propuesta.

## Specs

- **S1** (PEDIDO 3, 5, 7; C1): catálogo único de significado D1 con todos los códigos que el sistema elige; spec que lo fija contra `DEFAULT_ACCOUNT_MAPPINGS`, presets, `RETEFUENTE_ACCOUNT_BY_APPLIES_TO`, conceptos sembrados y la migración.
- **S2** (PEDIDO 7): regla única D2; nombre desconocido no coincide; tipo, naturaleza, postable y activa obligatorios.
- **S3** (PEDIDO 2, 3, 5; C2, C6): resolvedor único D3 con equivalente; ningún `getMapping` directo fuera de él (spec de arquitectura).
- **S4** (PEDIDO 4, 5, 7; C2; r11 H1, H2; P1 = B): todos los caminos de posteo A1–A16 usan S3; un código del sistema que no coincide nunca se contabiliza en esa cuenta: usa el equivalente o la transitoria D7 con aviso (flujo, clave, motivo, cómo reclasificar); `createAutoEntry` exige postable y activa en todas las líneas de mapeo (si no, transitoria con aviso).
- **S15** (P1 = B): transitoria 289590 «Partidas por Clasificar» sembrada en el PUC de Vendix, creada por migración idempotente en todo plan existente y bajo demanda si falta, validada con el catálogo; Mapeos y Contabilidad muestran el aviso.
- **S5** (PEDIDO 3, 4; r11 H1): origen persistido D4, backfill idempotente con `DATA IMPACT`; el seed de mapeos deja de crear filas.
- **S6** (PEDIDO 4; C3; r11 H1, H8): propuesta del asistente filtrada por S3; «Aplicar propuesta» no aplica lo que no coincide; «Continuar» guarda solo lo cambiado, con origen.
- **S7** (PEDIDO 4, 7): concepto de retención nuevo o editado con default del sistema pasa por S2/S3; si no coincide queda sin cuenta propia y con aviso.
- **S8** (PEDIDO 3, 7; C1): Mapeos de tienda, org y superadmin muestran el estado del resolvedor; textos iguales a lo que hace el motor; sin `effectiveStatus` optimista; «Aplicar defaults» se llama «Volver a las cuentas del sistema» y confirma que borra lo elegido; superadmin invalida caché; aviso de una línea en Contabilidad cuando hay conceptos pendientes.
- **S9** (PEDIDO 5; C4, C5): reglas estructurales D6 en mapeo manual, producto/variante (también edición en lote), cuenta bancaria y medio de pago; validadas en la entidad fiscal.
- **S10** (PEDIDO 4; r10 H2): carga inicial de inventario: 3705 se crea como padre en planes heredados (paso 1a, con su significado validado) y 370505 está en el catálogo.
- **S11** (PEDIDO 3; r11 H5, H7): migración `20270310090000` corregida (padre no postable, `level + 1`, nombre del padre por catálogo, sin claves muertas) y sus VALUES verificados contra el catálogo por spec.
- **S12** (PEDIDO 5; r11 H4): cuenta del activo por categoría de activo fijo en la baja.
- **S13** (PEDIDO 3, 5): planes propios: la importación CSV del asistente funciona (naturaleza por convención PUC —marca (CR)/(DB), nombre de correctora, padre del mismo tipo, clase— (r2 H1), padre por código, valida jerarquía); `seed-default` con `force` solo crea faltantes y nunca reescribe nombre/tipo/naturaleza de cuentas existentes; editar el nombre/tipo/naturaleza de una cuenta usada por un mapeo devuelve el aviso de los conceptos afectados.
- **S14** (PEDIDO 2, 6, 8): documentación: AUDITORIA.md, skills `vendix-accounting-rules` y `vendix-auto-entries` (propiedad del catálogo y del resolvedor), cuerpo del PR, consulta de dry-run de solo lectura que cuenta, por entidad contable, los códigos del sistema que no coinciden.

## Tasks

Ruta: inline salvo que se indique; T4 y T7 pueden ir en paralelo con escritores (`sopus`: Sonnet) por tener superficies disjuntas (backend migración/seed vs frontend). Cada tarea = un commit convencional en español.

| ID | Specs / PEDIDO | Archivos | Ruta | Estado |
|---|---|---|---|---|
| T1 | S1, S2 · 3, 5, 7 | `common/services/data/system-account-meanings.data.ts` (+spec), `default-account-mappings.data.ts` (Guard20 → conflictos conocidos), `colombia-puc.data.ts` (solo lectura) | inline, test-first | hecho · 1c654e8618 |
| T2 | S3 · 3, 5 | `domains/store/accounting/account-mappings/account-mapping-resolver.service.ts` (+spec), `account-mapping.service.ts` (`getMapping` privado, `getMappings` vía resolvedor), módulo, spec de arquitectura | inline, test-first | hecho · 00792283e5 |
| T3 | S4 · 4, 5, 7 | `auto-entries/auto-entry.service.ts` (A1–A16), `accounting-events.listener.ts`, `accounting-entry-failure.service.ts` (motivos nuevos), specs `auto-entry.default-name-guard`, `auto-entry.withholding-account`, `auto-entry.sale-revenue-cascade` + nuevo `auto-entry.system-account-meaning.spec.ts` | inline, test-first | hecho · 00792283e5 |
| T4 | S5, S10, S11 · 3, 4 | `prisma/schema.prisma`, nueva migración `2027031209xxxx_account_mapping_origin` (columna + backfill, `DATA IMPACT`), migración `20270310090000` (pasos 1a/1b/2/3 y claves muertas), `prisma/seeds/default-account-mappings.seed.ts`, `withholding-tax.seed.ts`, spec que cruza SQL y catálogo | inline (skill `vendix-prisma-migrations`) | hecho · 2108e8d715 |
| T5 | S6 · 4; C3 | `account-mapping.service.ts` (`getIndustrySuggestions`), `upsertMapping`/`bulkUpsertMappings` (origen), `fiscal-activation-wizard/utils/account-mapping-suggestion.util.ts` (+spec), `steps/fiscal-accounting-mappings-step.component.ts` | inline | hecho · 00792283e5, 8f3bea039d |
| T6 | S7 · 4, 7 | `withholding-tax/withholding-tax.service.ts` (+spec), `withholding-concept-form-modal.component.ts` (aviso) | inline, test-first | hecho · daa13dc3b5, 8f3bea039d |
| T7 | S8 · 3, 7; C1 | `account-mappings.component.ts/.html` (tienda), `organization/.../account-mappings.component.ts`, `shared/accounting-finder.ts`, `account-mappings-form.component.ts`, superadmin `account-mappings.service.ts` (estado + caché), aviso de una línea en Contabilidad | inline o escritor paralelo | hecho · 8f3bea039d, f0ef6c9ac7, 5b6f48a0c3 |
| T8 | S9 · 5; C4, C5 | `auto-entry.service.ts:942` `validateProductAccountCodes` → `entity-account-code.ts` (regla de ingreso), `products.service.ts`, `product-variant.service.ts`, `products-bulk-edit.service.ts`, `bank-accounts.service.ts`, DTO de medio de pago, `assertAccountsUsableForMapping` (tipo por clave) | inline, test-first | hecho · c029000d21 |
| T9 | S13 · 3, 5 | `fiscal-puc-step.component.ts` (CSV), `chart-of-accounts.service.ts` (aviso de mapeos afectados), `default-chart-of-accounts-seeder.service.ts` (`force` no reescribe) | inline | hecho · 6c1cc7b1e3 |
| T10 | S12 · 5 | `schema.prisma` + migración `fixed_asset_categories.asset_account_code`, DTO, `fixed-asset-categories.service.ts`, baja en `auto-entry.service.ts:8503`, `fixed-asset-categories-modal.component.ts` | inline, test-first | hecho · b225e81051, 8f3bea039d |
| T3b | S15 · P1 = B | `colombia-puc.data.ts` (289590), resolvedor `ensureSuspenseAccount`, migración de la transitoria (en T4) | inline, test-first | hecho · 1c654e8618, 00792283e5, 2108e8d715 |
| T11 | S14 · 2, 6, 8 | `AUDITORIA.md` del encargo, `skills/vendix-accounting-rules/SKILL.md`, `skills/vendix-auto-entries/SKILL.md`, `PR-BODY.md`, consulta de dry-run | inline | hecho · (commit de docs) |
| T12 | S3, S5, S8, S11 · 3, 5, 7 (revisión r1) | Resolvedor: significado desde la clave (H1); catálogo «Otros» del 2650 (H3); migración: paso 3 sin elegir por número y defaults históricos (H2, C22); transitoria sin carrera (H4) y su vista previa en Mapeos (H5); retenciones al cambiar `applies_to` (H6) | inline, test-first | hecho · 5352456ce0, 274ec9723a, 456d1c74f0, 3bd0d69320, a171511999, 96febba78b |

Orden: T1 → T2 → T3 → T4 → (T5, T6, T7 en paralelo posible) → T8 → T9 → T10 → T11. T3 depende de T2 y T4 (columna `origin`) se puede adelantar con el resolvedor leyendo `origin` opcional.

## Plan de pruebas (specs uno a uno, con el cerrojo)

Backend (`apps/backend`, `jest.isolated.config.js`):
1. `src/common/services/data/system-account-meanings.data.spec.ts` (nuevo): cobertura del catálogo; `matchSystemAccount` con «Caja General», «CAJA GENERAL», «Aportes ARP» para 510568, tipo/naturaleza distintos, agrupación, inactiva, nombre desconocido.
2. `src/domains/store/accounting/account-mappings/account-mapping-resolver.service.spec.ts` (nuevo): fila de usuario respetada; fila `system` validada; default que coincide; equivalente único; dos candidatos → mismatch; fila de usuario en agrupación → mismatch.
3. `src/domains/store/accounting/account-mappings/account-mapping.architecture.spec.ts` (nuevo): ningún `getMapping(` fuera del resolvedor.
4. `src/domains/store/accounting/auto-entries/auto-entry.system-account-meaning.spec.ts` (nuevo): retención sufrida con 135510 «Anticipo de ICA» → bandeja; ingreso por defecto con 413505 «Venta de vehículos» → bandeja; nómina con equivalente → contabiliza en el equivalente; SaaS e intercompañía pasan por el resolvedor; carga inicial con 370505 en plan heredado.
5. `auto-entry.default-name-guard.spec.ts`, `auto-entry.withholding-account.spec.ts`, `auto-entry.sale-revenue-cascade.spec.ts`, `auto-entry.expense-category-account.spec.ts`, `auto-entry.entity-account-cascade.spec.ts`, `auto-entry.settlement-provision.spec.ts`, `auto-entry.mapping-keys.spec.ts` (regresión, uno por uno).
6. `account-mapping.status.spec.ts`, `account-mapping.suggestions.spec.ts`, `account-mapping.d2.spec.ts` (estado = resolvedor; propuesta sin mismatch; origen al guardar).
7. `src/domains/store/withholding-tax/withholding-tax.service.spec.ts` (default sin coincidencia → sin cuenta y aviso).
8. `prisma` cruce SQL/catálogo: `src/common/services/data/system-account-meanings.migration.spec.ts` (nuevo, lee los `.sql`).
9. `entity-account-code.spec.ts`, `expenses.service.spec.ts`, `fixed-assets.service.spec.ts`, spec de `bank-accounts.service` y `products.service` en el caso de cuenta de ingreso.
10. Superadmin `account-mappings.service.spec.ts` (estado e invalidación de caché).
11. Dry-run de las migraciones en la BD local de desarrollo con un plan sembrado y uno importado de muestra (no vacía); verificar idempotencia corriéndolas dos veces y que `accounting_entries` no cambia (hash de conteos).

Frontend (cerrojo, un spec por invocación):
12. `account-mapping-suggestion.util.spec.ts`, `account-mappings.component.spec.ts`, `accounting-finder.spec.ts`, `withholding-concept-form-modal.component.spec.ts`, spec nuevo del paso PUC (CSV).

`tsc --noEmit` solo con el cerrojo y si la memoria lo permite; si no, se reporta como pendiente para CI.

## Riesgos

- **Asientos que van a Partidas por Clasificar en planes importados o renombrados** (falla cerrado por nombre). Mitigación: equivalente único, aviso visible con cómo reclasificar, y la consulta de dry-run de S14 para que Rafael vea cuántas entidades se afectan antes del deploy.
- **Alias del 2650 mal puestos** harían pasar un significado ajeno. Mitigación: solo alias verificados contra el texto oficial; sin verificar, no hay alias (falla cerrado, no abierto).
- **Migración de datos** (backfill de `origin`): solo `ADD COLUMN IF NOT EXISTS` y `UPDATE ... WHERE` acotado; sin borrar, sin tocar asientos; requiere aprobación explícita de este plan y snapshot de producción antes del deploy (CLAUDE.md §6.3).
- **Editar `20270310090000`**: solo es seguro porque no está en develop ni en producción; si algún entorno compartido ya la aplicó, la corrección va en una migración nueva (lo comprueba T4 antes de editar).
- **Contrato de API** (riesgo ítem 3): `account_status` gana valores (`equivalent`, `meaning_mismatch`) y `origin`; la app móvil no consume Mapeos (se comprueba con grep, sin tocar `apps/mobile`).
- **Caché de 300 s** de mapeos: el resolvedor cachea por entidad y se invalida al guardar, al editar una cuenta del plan y en el deploy de la migración.
- **Rendimiento del motor**: el resolvedor carga el plan de la entidad una vez por asiento (ya lo hace `createAutoEntry`); el equivalente se busca solo cuando no coincide.
- Risk line prevista: ítems 1 (datos/migración), 3 (contrato de API) y 6 en lecturas de saldo; verificador independiente al final de la feature.

## Preguntas para Rafael

Respondida (11-dic 12:10): **B**. Ver D7 y L4.

1. Cuando un código del sistema significa otra cosa en el plan de la tienda y no hay una única cuenta equivalente, ¿qué hace el asiento automático? A) **Queda pendiente en la bandeja de asientos con el motivo y reintento, y se avisa en Contabilidad hasta que elijan la cuenta en Mapeos (es la excepción aceptada a «ningún flujo queda sin asiento»)** B) Se contabiliza en una cuenta transitoria «partidas por clasificar» y se avisa para reclasificar C) Se contabiliza en la cuenta del número con un aviso (sigue usando una cuenta ajena)

## Log

- L1 (11-dic, PEDIDO.md, textual): «el PR #1836 de cuentas contables se reabre, pero con un agente NUEVO» · «Esta vez nada de parches: hay que solucionarlo DE RAÍZ y que no quede ningún error.» · «Alcance: todo el mecanismo de cuentas por defecto y mapeos en planes importados y propios.» · «Cubre todos los huecos de la r11 (retenciones, propuesta del asistente, conceptos de retención nuevos, carga inicial)» · «y cualquier otro camino que asigne cuentas por número sin validar su significado.» · «Hay que inventariar TODOS los puntos de asignación antes de tocar código.» · (10-dic) «validar nombre/tipo además del número, y si no coincide, no asignar en silencio (avisar o dejar sin asignar)».
- L2 (11-dic): merge de `origin/develop` (33006ccc68) en la rama, sin conflictos (`2b7c9ec529`). Inventario hecho con tres exploradores de solo lectura y muestreo propio: `getMapping` directo en `auto-entry.service.ts:795, 1349, 3191, 8675, 9705, 10132` y `accounting-events.listener.ts:38`; seed de mapeos en `seed-production.ts:24`; «Continuar» del asistente guarda todas las claves (`fiscal-accounting-mappings-step.component.ts:658-679`); la importación CSV del PUC manda un payload que el DTO rechaza (`create-account.dto.ts:36-42`, `main.ts:311`); la migración solo crea 1320 en el paso 1a (r10 H2 abierto).
- L3 (11-dic): decisiones tomadas con criterio conservador: falla cerrado ante nombre desconocido; no cambiar el default 425005 (coherente con el PUC de Vendix; el plan 2650 queda protegido por el catálogo); implementar H4 en vez de solo documentarlo; editar la migración no desplegada para H5/H7. Siguiente paso: aprobación de Rafael y respuesta a la Pregunta 1; después T1.
- L4 (11-dic 12:10, DECISIONES.md, Rafael vía Aurora): Pregunta 1 = **B**: «cuando un código del sistema significa otra cosa en el plan de la tienda y no hay una única cuenta equivalente, el asiento automático SE CONTABILIZA en una cuenta transitoria «partidas por clasificar» y se avisa (bandeja/Contabilidad y Mapeos) para reclasificar.» «Ya NO hay excepción a «ningún flujo queda sin asiento»». Plan APROBADO, incluida la migración de backfill de `origin`. Ajustados D5, H2, S4 y Riesgos; añadidos D7, S15 y T3b. Transitoria elegida: 289590 bajo 2895 (libre en el PUC de Vendix y en el 2650).
- L5 (2026-12-11): implementación completa T1–T11. Specs del cambio en verde, uno a uno con el cerrojo. Dry-run de las migraciones en una copia aislada de la BD local (dos pasadas): idempotentes, asientos y líneas idénticos (md5), 289590 en los 24 planes. Consulta de solo lectura `scripts/accounting-system-meaning-dry-run.ts`: 0 códigos del sistema sin coincidencia en los datos locales (todos con el PUC de Vendix). Fallos previos fuera de alcance: 2 tests de `auto-entry.service.sale-recognition.spec.ts` fallan igual en HEAD antes del cambio.
- L6 (2026-12-11, revisión r1, 72/100): H1 BLOCKER: el significado esperado de una fila `system` sale de la clave (default o preset de la clave; si no, el default de la clave), no del número; spec de ida y vuelta con el plan 2650. H2 MAJOR: el paso 3 solo mueve al default de la propia clave (sin XX95, canónica ni XX05); al revisarlo apareció C22 (defaults históricos del sistema, 30 pares sacados del historial de git): el paso 2 mueve los de agrupación al default actual (+9 auxiliares de 5105 en el paso 1b) y el backfill los marca `system`. Dry-run local con ROLLBACK: paso 2 2864 filas, paso 3 48 (antes 224, 176 iban por número a subcuentas ajenas), segunda pasada 0; quedan en agrupación solo claves que ningún flujo usa (`settlement.paid.*`, `payroll.approved.liability_*`). H3 MAJOR: «Otros/Otras» XX95 coinciden si el padre lleva el nombre del padre en el PUC de Vendix (mismo prefijo, tipo y naturaleza). H4–H6 corregidos; H7 queda como ticket de alineación (AUDITORIA §5); H8 no se tipó (sin `tsc` local no es verificable). Detalle en FIX-r1.md del encargo.
