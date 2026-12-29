# Elegir qué imprime cada equipo (QUI-1494)

## Specs

- **S1.** Como dueño en Configuración → Impresoras, quiero decidir si un equipo imprime todo, solo lo que elija o nada, para
  centralizar las impresiones donde me sirva. Veo una tarjeta por equipo y una tabla «Qué sale y dónde» que avisa lo que
  nadie imprime.
- **S2.** Como mesero en mi celular, quiero tocar «Imprimir» y que la cuenta, el ticket o la comanda salga en la caja, sin
  ventana: «Enviado a «Caja principal»» y luego «Impreso».
- **S3.** Como dueño, quiero un equipo de respaldo para que una hoja no se pierda si el principal está apagado, sin que
  salga dos veces.
- **S4.** Una tienda con las reglas de hoy imprime exactamente igual después de actualizar.

Decisiones:

- Precedencia: regla de estación o caja → lo que eligió el equipo → «Todo» → (tickets de la caja, solo comanda automática) →
  respaldo → navegador. Está en `decidePrint` y es el único lugar que decide.
- Cuentas y reservas sin regla propia salen en el equipo en «Todo»; siguen a los tickets solo si ninguno las recibe.
- `print_routes` sigue siendo la fuente de las reglas. `print_sheet_routes` guarda solo cuentas y reservas, que antes no se
  podían elegir. «Nada» no se guarda: es no tener «Todo» ni reglas.
- El equipo marcado para comandas pasa a ser un equipo con navegador, uno más de la vista.
- El respaldo solo toma lo que es seguro que no salió; lo dudoso queda «por verificar».
- Los límites van por equipo. La preferencia «punto de impresión / aquí / preguntar» va por dispositivo.

## Tasks

- [x] T1. Migración aditiva, decisión única y comparación antes/después.
- [x] T2. Cola: copias, respaldo y equipo con navegador.
- [x] T3. Vista por equipo y «Qué sale y dónde».
- [x] T4. «Enviado a…», «Impreso» y preferencia del dispositivo.
- [x] T5. Capturas, PR y CI en verde.

## Log

- La comparación (`vendix-print.parity.spec.ts`) guarda el resultado del código anterior (8768d78301). No se regenera.
- El navegador como equipo entra en `apps/frontend/scripts/print-buttons.permitidos.json`: es la impresora, no un botón que se la salta.
