# Conciliación bancaria (QUI-1330)

## Specs

Como administrador de una tienda, quiero conciliar el extracto del banco contra mis libros (o contra mis ventas y gastos si no llevo contabilidad) para saber qué falta por explicar.

- Interruptor por tienda `store_settings.settings.bank_reconciliation.enabled`, encendido sin clave desde QUI-1438 (solo lo apaga un `false` guardado; si no se puede leer, avisa). Apagado: todo igual que antes, también sus defectos.
- Con contabilidad activa la diferencia es banco − saldo de la cuenta contable del banco. Sin ella se cruza con ventas y gastos y la pantalla no menciona libros.
- Completar sin nota exige todo cruzado y diferencia cero; con pendientes se cierra con una nota general. Cruzar y completar nunca crean asientos: solo aprobar un ajuste.
- Lo completado antes se marca «Método anterior» (`closing_basis` nulo) y no se reabre; lo cerrado con el método nuevo sí.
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

### Causas y ajustes (E3)

Como dueño o contador, quiero que Vendix me diga qué es cada movimiento sin cruzar y me proponga el ajuste para contabilizar comisiones, 4×1000 o intereses sin digitarlos.

Pasos: abrir la conciliación → Sin explicación (causa de cada movimiento) → Ajustes → abrir el detalle → revisar la cuenta → Aprobar, uno por uno o varios elegidos.

- Lo que ya puede estar en los libros no se propone como ajuste, aunque se haya registrado otro día del periodo, en un solo total o por partes: aparece en Por revisar para cruzarlo. Vale igual al aprobar y para los traslados.
- Si el costo ya está en Gastos con un nombre o una categoría del banco, o en Contabilidad contra Caja, es del mismo mes (o a 5 días) y no salió de este banco, la propuesta es «Pago de un gasto ya registrado»: pasa el valor de Caja al banco sin repetir el gasto. Si no era ese gasto, se descarta y vuelve la comisión. Un gasto sin pagar, uno que salió de otro banco, un registro de otro mes o uno de la organización solo se avisan. Un gasto cualquiera del mismo valor no reemplaza la comisión: se propone la comisión con un aviso. La comisión y su IVA registrados juntos se reconocen aunque ese día haya 4×1000 u otros cobros. Un gasto del banco de esas fechas que no coincide con ningún movimiento se avisa en la tarjeta. Un gasto por aprobar también se avisa: todavía no está en los libros, así que la comisión se propone igual. «Elegir todos» no incluye las tarjetas con aviso.
- Un pago que no es del banco y tiene el mismo valor que un gasto registrado sigue como «No sé», pero muestra el gasto y cómo no repetirlo, también en «Registrar ajuste».
- Un ajuste por concepto y mes, con sus movimientos. Se pueden dejar movimientos por fuera, cambiar la cuenta contable o descartarlo; lo descartado no se vuelve a proponer.
- Nada se contabiliza sin que lo apruebe una persona con permiso de contabilizar asientos. Queda quién, cuándo, lo sugerido y lo aprobado. Dos toques crean un solo asiento.
- Las causas salen de reglas. Ante la duda dice «No sé». La IA solo ayuda con lo no reconocido, cuando la persona la pide y la tienda tiene saldo; recibe solo las palabras que usa un banco; valores, números y cualquier otra palabra (puede ser un nombre) salen como «[oculto]».
- La cuenta se sugiere por su nombre, no solo por su número: en un plan Decreto 2650 los mismos números dicen otra cosa. Si no hay una clara, o es el IVA de la comisión, la elige la persona.
- Datáfono y pasarelas: agrupa las ventas del abono y muestra cuánto descontaron; la persona lo reparte en comisión, IVA y retenciones según el soporte, y solo así se aprueba. Si hay una retención, también escribe el nombre y el NIT de quien la practicó: queda como tercero del asiento. Si Vendix ya registró sola la comisión de esas ventas, no se repite: por el mismo valor se paga «Comisiones por pagar»; por otro valor se avisa y no se propone. Vale igual si la cobran aparte del abono. Si no es claro qué ventas trae, pide el soporte. Un pago sin registrar muestra ventas o cartera por el mismo valor: decide la persona.
- Redondeo: solo si la diferencia sin identificar es de $49 o menos, y siempre con aprobación. El del periodo no se propone si la cuenta tiene una conciliación anterior abierta o movimientos anteriores sin explicar.
- Sin contabilidad hay causas, pero no ajustes.

### Cierre, reapertura e informe (E4)

Como dueño o contador, quiero cerrar el mes aunque falte algo, con una nota, para no frenar la contabilidad y saber qué quedó pendiente.

Pasos: Completar → ver los pendientes → escribir la nota → Cerrar. Después: Informe (Excel) y, si hace falta, Reabrir con un motivo.

- La nota es una sola y obligatoria cuando hay pendientes; estos pasan a la conciliación siguiente como «De un periodo anterior». Un cruce que ya no es válido se deshace antes de cerrar.
- El asiento de saldos iniciales dentro del periodo se reconoce como «Saldo inicial» y no impide cerrar. Un asiento de fin de mes que el banco registra al mes siguiente se cierra con nota y se cruza allá.
- Cerrada queda bloqueada. Reabre quien tenga el permiso, con motivo, y solo la última cerrada de la cuenta. «Permitir reabrir» se apaga en la lista de conciliaciones.
- Cada cierre guarda quién, cuándo, su nota y su informe; reabrir no los borra.

Código: `apps/backend/src/domains/store/accounting/bank-reconciliation/` (`statement-reconciliation.service.ts` es el flujo nuevo) y `apps/frontend/.../accounting/components/bank-reconciliation/`.

## Tasks

- [x] E0 · T0–T2: H1–H17 reproducidos; H1–H8, H12, H13 y H16 corregidos.
- [x] E1 · T5–T7: leer PDF y Excel (H14), con confirmación, prueba de saldos, original privado y lectura con IA.
- [ ] Probar con extractos reales los demás bancos y encender la aplicación de IA.
- [ ] Permiso de S3 para borrar todas las versiones de un extracto (`*/bank-statements/*`).
- [x] E2 · T8–T10: cruce con motivo, días vecinos, grupos y empates (H9, H10, H11), y pantalla en tres grupos.
- [x] E3 · T12–T13: causas, ajustes con aprobación y redondeo hasta $49.
- [x] E4 · T14–T15: cierre con nota y quién cerró, bloqueo, reapertura e informe en Excel.
- [ ] Encender la aplicación de IA `bank_reconciliation_causes` (nace apagada).
- [ ] Antes de encender el interruptor: recorrido en navegador, en computador y celular.

## Log

- 2026-12-23 · E0. Hallazgos extra con el interruptor apagado: el cruce automático guarda un tipo que la base no conoce; «Siguiente» de la carga nunca se enciende; los botones llevan a `/store/accounting/...`, que no existe.
- 2026-12-23 · Corrección 1: traslados entre bancos propios, uso simultáneo en dos bancos, reversiones de otro mes, asientos de la organización, aviso de cifras del extracto y opciones guardadas de la cuenta.
- 2026-12-23 · Corrección 2: un depósito ya no concilia dos ventas, periodos abiertos sin solaparse, lo cerrado no cambia si se activa o apaga la contabilidad, gastos devueltos, borrar con bloqueo y aviso de registros no sumados al completar y después.
- 2026-12-24 · Corrección 3: corregir saldos, asientos de un periodo ya conciliado a la vista, $0 sin exigir cruce, lo cerrado sin pendientes nuevos, eliminar movimientos y separador decimal según todo el archivo.
- 2026-12-24 · E1. Los extractos se leen con reglas; la IA es el último recurso. Un PDF con año corto en las fechas no se completa con el periodo: se rechaza con motivo.
- 2026-12-24 · E1, corrección 1: formato mensual de Davivienda (año del periodo, signo aparte, título centrado), cuenta que no se confunde con el año, retiros iguales sin signo, dos cargas a la vez, y cuenta y banco también con lectura de IA. Probado con datos inventados; sigue faltando un extracto real de Davivienda.
- 2026-12-24 · E2. El cruce automático ya no toma el primero cuando hay varios candidatos (antes sí). La comisión del datáfono queda para la etapa siguiente: a mano se puede cruzar la venta y el gasto de la comisión con el abono.
- 2026-12-24 · E3 y E4. Lo que no se cruza (reembolsos por transferencia, asientos anulados de otro mes) se resuelve con el cierre con nota. La comisión del datáfono va completa a una cuenta, sin separar IVA ni retenciones. La pantalla se revisó con capturas y datos inventados; falta el recorrido con servidor.
- 2026-12-24 · E3 y E4, corrección 1: cuentas sugeridas por significado; el descuento del datáfono se reparte (reemplaza la línea anterior: ya no va completo a una cuenta); menos descripciones tomadas como comisión; el redondeo no se anula después de cerrar; el informe muestra lo cruzado con registros posteriores; con sugerencia también se puede registrar un ajuste; y una conciliación con historia no se elimina con el interruptor apagado.
- 2026-12-24 · E3 y E4, corrección 2: no se propone un traslado si lo del otro banco ya tiene con qué cruzarse en los libros, y la tarjeta muestra los dos movimientos; en el otro banco el cruce de un traslado se puede deshacer; la anulación de un ajuste queda con la fecha del original si el mes contable está abierto; una conciliación nunca cerrada y con todos sus ajustes anulados se puede eliminar, con rastro en la auditoría; en un abono de tarjetas, desde el 0,5 % lo que falta es comisión y no redondeo; y lo que la persona dejó por fuera sigue por fuera.
- 2026-12-24 · E3 y E4, corrección 3: antes de proponer un ajuste se busca en todos los registros a la vista uno por el mismo valor, el total del concepto o el de todos los costos del banco; y un periodo de varios meses deja un ajuste en cada mes. Si el parecido es casual, el ajuste se registra a mano desde Por revisar.
- 2026-12-24 · E3 y E4, corrección 4: antes de proponer una comisión también se busca en Gastos, en asientos contra Caja, en lo registrado después del periodo y en lo de la organización; cada gasto se usa una sola vez. «LTDA» ya no parece un abono de tarjetas; el 4×1000 tiene que encabezar la descripción; «costo» y «servicio» solo cuentan con palabras del banco; y un ajuste admite hasta 5.000 movimientos.
- 2026-12-24 · E3 y E4, corrección 5: un gasto solo reemplaza la comisión si su nombre o su categoría dicen que es del banco y es de fechas cercanas; si solo coincide el valor, se propone la comisión con un aviso. La tarjeta muestra el movimiento del banco junto al gasto. Con un solo NIT, el dinero vuelve a la Caja de la tienda que pagó. «Permitir reabrir» lo decide la tienda dueña de la cuenta. «Cuota de manejo» e «intereses» seguidos de un nombre de persona ya no son costos del banco.
- 2026-12-24 · E3 y E4, corrección 6: el total de la comisión con su IVA se busca también sin el 4×1000, del mes y de cada cobro, en Gastos y en el banco; si el mismo total se repite, gana el de fecha más cercana. «Cuota de manejo + IVA», «Chequera», «Datáfono Redeban» y «Extracto bancario» cuentan como gastos del banco. Un gasto del banco que no coincide con nada se avisa en la tarjeta.
- 2026-12-24 · Antes de publicar: un cruce que sale por descarte de otro probable también es probable; en la cuenta compartida, la lista de movimientos no muestra el asiento de otra tienda; y se corrigen los cuatro puntos menores de la última revisión (comisión automática del datáfono, redondeo con un mes anterior abierto, tercero de las retenciones y nombres hacia la IA). De la revisión anterior: aviso de gastos por aprobar, pagos normales que ya están en Gastos y nombres de gastos con el mes abreviado o en plural.
