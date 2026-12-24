# Conciliación bancaria (QUI-1330)

## Specs

Como administrador de una tienda, quiero conciliar el extracto del banco contra mis libros (o contra mis ventas y gastos si no llevo contabilidad) para saber qué falta por explicar.

- Interruptor por tienda `store_settings.settings.bank_reconciliation.enabled`, apagado sin clave. Apagado: todo igual que antes, también sus defectos.
- Con contabilidad activa la diferencia es banco − saldo de la cuenta contable del banco. Sin ella se cruza con ventas y gastos y la pantalla no menciona libros.
- Completar exige todo cruzado y diferencia cero. Cruzar y completar nunca crean asientos.
- Lo completado antes se marca «Método anterior» (`closing_basis` nulo) y no se reabre.
- Una cuenta que usan varias tiendas la concilia un responsable de la organización; las demás personas ven solo lo de su tienda, sin saldos.
- Un traslado entre dos bancos propios es un solo asiento y soporta una línea en cada banco. Una venta o un gasto sirve una sola vez en toda la organización.
- Bajo un solo NIT, el responsable de la organización compara con todo lo de la cuenta contable; la tienda, con la regla de los reportes (tienda de la línea), y se le avisa si hay registros que no ve.
- La reversión de un asiento de otro periodo se muestra sin poder cruzarla. Si saldo inicial + movimientos ≠ saldo final, se avisa y se pueden corregir los dos saldos sin perder los cruces. Con contabilidad ese aviso no impide completar; sin ella sí, porque la diferencia sale de esos saldos.
- Una línea del banco se cruza en una sola conciliación; en otra se ve sin poder elegirla. No se abren dos conciliaciones de la misma cuenta sobre los mismos días.
- Lo cerrado se lee con lo que se cerró (`closing_basis`): `ledger`, `ledger_own` (había registros de la cuenta que la tienda no ve) o `sales`.
- Un asiento contabilizado después de cerrar el periodo de su fecha se muestra en el siguiente como «De un periodo ya conciliado». No es obligatorio cruzarlo y el cruce automático no lo toma.
- Lo cerrado con el método nuevo muestra solo lo que se cruzó. Lo que entra después no aparece ahí.
- Un movimiento o registro de $0 no se exige cruzar.
- Un movimiento del banco sin cruzar se puede eliminar desde la revisión de una conciliación abierta.
- El contenido del extracto no va a los registros técnicos.

### Subir el extracto en PDF o Excel (E1)

Como responsable de la cuenta del banco, quiero subir el extracto tal como lo entrega el banco para no pasar los movimientos a mano.

Pasos: Contabilidad → Bancos → Importar → elegir la cuenta → subir el archivo → Siguiente → revisar → «Cargar N movimientos».

- Acepta PDF, Excel, CSV, OFX, MT940 y un ZIP con un solo extracto, hasta 10 MB. Con el interruptor apagado, los mismos archivos de antes.
- Si el PDF tiene clave, la pide. La clave no se guarda ni se registra.
- Antes de cargar muestra banco, cuenta, periodo, movimientos y saldos. Nada entra si la cuenta es otra o si saldo inicial + entradas − salidas ≠ saldo final. Si el archivo no trae los saldos, la persona los escribe.
- Lo que se parece a algo ya cargado (mismo día, valor y sentido, otra descripción) queda fuera salvo que la persona marque que es distinto.
- La IA se ofrece solo si el formato es desconocido y la tienda tiene saldo de IA; la persona la pide y después revisa lo leído. Usa la aplicación `import_document_extract`, que nace apagada.
- El original queda privado: solo lo ve, baja o borra el responsable de la cuenta. Borrarlo no borra movimientos ni conciliaciones.
- Una fecha con año corto o que no existe se rechaza con su motivo (también con el interruptor apagado). Si solo trae día y mes, toma el año del periodo impreso en el PDF o Excel; sin periodo, o fuera de él, se rechaza.
- Solo un número de cuenta claro dice que el extracto es de otra: un año, una fecha o una cédula no bloquean la carga.
- Si los valores no traen signo ni saldo inicial, no se supone: la persona escribe los saldos o el extracto se rechaza.
- Anular una anulación deja el asiento original a la vista. No se repite un periodo ya cerrado con el método nuevo. Quien no es responsable de una cuenta compartida no recibe sus saldos.
- Solo se declara «probado» un banco leído con un extracto real: hoy, Nequi.

### Cruzar el extracto con ventas y gastos (E2)

Como responsable de la cuenta del banco, quiero que Vendix cruce el extracto con mis ventas y gastos y me diga por qué, para revisar solo lo que tiene duda.

Pasos: Contabilidad → Bancos → Conciliaciones → Nueva → escribir periodo y saldos → Crear. Se abre ya cruzada, en tres grupos: Cruzados, Por revisar y Sin explicación.

- Cada cruce muestra su motivo y su confianza. Por debajo de 80 % queda cruzado como «Probable», con filtro para verlos y se deshace con un toque.
- Si sobra algún candidato del mismo valor en días cercanos, no escoge: los muestra en Por revisar. Si hay tantos registros como movimientos iguales, los empareja por fecha, como probables.
- Un movimiento puede cruzarse con varios registros, o varios movimientos con uno, solo con suma exacta. A mano la pantalla muestra lo que falta por explicar.
- Mira hasta 5 días antes y después del periodo. Un registro de esos días se ofrece, pero no es obligatorio.
- Deshacer un grupo lo libera completo; el cruce automático no lo repite, aunque sigue como sugerencia.
- Si una venta del grupo cambia de valor o se cancela, el cruce deja de valer y pasa a Por revisar.
- «Son distintos» vale para los parecidos que la persona vio; si cambian, se revisa otra vez. Con líneas sin leer, los saldos impresos no se pueden cambiar.
- En OFX, un identificador repetido es el mismo movimiento solo si coinciden fecha, valor y sentido.
- Otro banco bloquea la carga solo si sale del encabezado; si no, avisa.

Código: `apps/backend/src/domains/store/accounting/bank-reconciliation/` (`statement-reconciliation.service.ts` es el flujo nuevo) y `apps/frontend/.../accounting/components/bank-reconciliation/`.

## Tasks

- [x] E0 · T0–T2: H1–H17 reproducidos; H1–H8, H12, H13 y H16 corregidos.
- [x] E1 · T5–T7: leer PDF y Excel (H14), con confirmación, prueba de saldos, original privado y lectura con IA.
- [ ] Probar con extractos reales los demás bancos y encender la aplicación de IA.
- [ ] Permiso de S3 para borrar todas las versiones de un extracto (`*/bank-statements/*`).
- [x] E2 · T8–T10: cruce con motivo, días vecinos, grupos y empates (H9, H10, H11), y pantalla en tres grupos.
- [ ] Guardar quién completó, junto con el cierre con nota.
- [ ] Ajustes, cuenta puente de recaudos, cierre con nota, reapertura e informe (H15, H17).
- [ ] Antes de encender el interruptor: cierre con nota (cubre un asiento de otro mes anulado después, un asiento con fecha de un mes ya conciliado que nunca pasó por el banco y, sin contabilidad, los reembolsos por transferencia y pagos a proveedores, que no se ofrecen para cruzar) y recorrido en navegador, en computador y celular.

## Log

- 2026-12-23 · E0. Hallazgos extra con el interruptor apagado: el cruce automático guarda un tipo que la base no conoce; «Siguiente» de la carga nunca se enciende; los botones llevan a `/store/accounting/...`, que no existe.
- 2026-12-23 · Corrección 1: traslados entre bancos propios, uso simultáneo en dos bancos, reversiones de otro mes, asientos de la organización, aviso de cifras del extracto y opciones guardadas de la cuenta.
- 2026-12-23 · Corrección 2: un depósito ya no concilia dos ventas, periodos abiertos sin solaparse, lo cerrado no cambia si se activa o apaga la contabilidad, gastos devueltos, borrar con bloqueo y aviso de registros no sumados al completar y después.
- 2026-12-24 · Corrección 3: corregir saldos, asientos de un periodo ya conciliado a la vista, $0 sin exigir cruce, lo cerrado sin pendientes nuevos, eliminar movimientos y separador decimal según todo el archivo.
- 2026-12-24 · E1. Los extractos se leen con reglas; la IA es el último recurso. Un PDF con año corto en las fechas no se completa con el periodo: se rechaza con motivo.
- 2026-12-24 · E1, corrección 1: formato mensual de Davivienda (año del periodo, signo aparte, título centrado), cuenta que no se confunde con el año, retiros iguales sin signo, dos cargas a la vez, y cuenta y banco también con lectura de IA. Probado con datos inventados; sigue faltando un extracto real de Davivienda.
- 2026-12-24 · E2. El cruce automático ya no toma el primero cuando hay varios candidatos (antes sí). La comisión del datáfono queda para la etapa siguiente: a mano se puede cruzar la venta y el gasto de la comisión con el abono.
