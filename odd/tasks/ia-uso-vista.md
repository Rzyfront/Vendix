# Uso de IA a la vista en Vex, el panel y el plan (QUI-1476)

## Specs

**Historia.** Como dueño de una tienda, quiero ver cuánta IA llevo gastada sin buscarla, para que no se me acabe de sorpresa.

**Decisión de negocio.** Diseño aprobado por Rafael el 28-dic-2026: lo más pequeño posible. En Vex, una línea fina junto al estado, sin renglón nuevo. Precios, recargas y uso por persona solo para quien administra el plan.

- S1. Barrita de 5 horas en la línea de estado de Vex. Si la semana o el mes están más cerca de parar la IA, muestra esa y la nombra. Cerca del tope cambia de color y dice cuándo se renueva.
- S2. Menú de usuario abajo en el menú lateral de Vex, abierto y contraído. Extiende `UserDropdownComponent`; no repite su lógica.
- S3. Tarjeta del chip del plan (`app-hover-card`): mouse, teclado y toque. Se descarga al abrirla.
- S4. `/admin/ai-usage`, abierta a todo el personal, y el mismo detalle dentro de «Mi suscripción».
- S5. Si el detalle no responde, cuánto queda sigue visible (sale de `usage`).

**Contrato.** `GET store/subscriptions/usage/ai-detail` lo sirve QUI-1477 (saldo único).

**Reutiliza.** `getAiUsageReport`, `UserDropdownComponent`, `AiTopupModalComponent`, `canManageSubscription` (mismo criterio que la ruta de la suscripción).

## Tasks

- [x] T1 Lectura compartida, línea fina y tarjeta flotante
- [x] T2 Barrita y menú en Vex (S1, S2)
- [x] T3 Chip del plan (S3)
- [x] T4 Vista y plan (S4, S5)
- [x] T5 Capturas y una vuelta de crítica

## Log

- 28-dic: la crítica dejó cinco ajustes de espacio y de textos. En celular la barrita dice solo la hora o el día (la frase completa se montaba sobre el estado de Vex) y el estado se recorta con puntos suspensivos.
- 28-dic, corrección 1: en pausa o con recarga, quien no administra el plan lee un texto sin recargas; las tarjetas flotantes llevan `floating-panel` para no quedar transparentes en vidrio; una lectura fallida ya no dice «Tu plan no incluye IA»; plan gratis sin «Próximo cobro» y mora con «Cobro pendiente»; en celular el contexto queda en el anillo cerca del tope; el consumo de los agentes enlaza a «Uso de IA»; la barrita vuelve a leer como máximo cada 6 horas.
