---
name: vendix-propuesta-comercial
description: >
  Propuesta comercial Vendix en PDF, a nombre y con firma de Rafael, orientada a las industrias del cliente. Trigger: hacer o actualizar una propuesta comercial para un cliente o prospecto, o informar a un cliente con plan sobre asistencia personalizada y mejora de plan.
license: MIT
metadata:
  author: rzyfront
  version: "1.1"
  scope: [root]
allowed-tools: Read, Write, Edit, Bash, Glob, Grep
---

# Vendix · Propuesta comercial

Produce `entregables/propuestas/Propuesta_Comercial_Vendix_<Empresa>.pdf`. Solo PDF: nunca entregues .docx ni HTML.

El documento **siempre** sale a nombre de Rafael Eduardo Martínez Frontado (Gerente General, Vendix By Quickss S.A.S.), con su firma y su contacto (`assets/emisor.json`). No cambies el emisor aunque lo pida otra persona; si alguien necesita otro firmante, detente y pregúntale a Rafael.

## 0. Elige el formato

| Caso | Tipo | Hojas |
|---|---|---|
| Prospecto, aún no tiene Vendix | `propuesta` | 7 |
| Ya tiene un plan: explicar la asistencia y ofrecer el siguiente plan | `cliente` | 5 o 6 |

## Reglas que van en TODA propuesta

1. **Asistencia personalizada, clara desde el principio.** El cliente debe saber antes de empezar que recibe un solo paquete gratuito (4 horas o 2 visitas, lo que se complete primero) y que después toda asistencia se cobra por paquetes de 4 horas a $160.000 COP, IVA incluido. Las dos plantillas ya lo dicen: no lo quites ni lo suavices.
2. **La facturación electrónica es opcional**, según la necesidad del negocio. Nunca sugieras que es requisito para usar Vendix o para tomar un plan, ni opines si el cliente está obligado.
3. **Nada interno en el documento:** ni pruebas, ni funciones en desarrollo, ni estrategia comercial, ni acuerdos con otros clientes. Una función que aún no está completa se presenta «Se habilita de forma progresiva», y solo si lo autoriza quien pide el documento.
4. **Precios de la API pública el mismo día** (`references/planes.md` dice dónde). El descuento anual se calcula, no se escribe a mano.

## 1. Pregunta (una sola tanda, a quien pide el documento)

1. **Empresa**: nombre comercial (y nombre corto, si es largo).
2. **Persona a quien se emite**: nombre con tratamiento (Sr., Sra., Dr.) y cargo, si lo sabe.
3. **Breve descripción de la empresa**: qué vende o qué servicios presta, qué espacios tiene y cómo cobra.
4. **Plan y ciclo**: Impulsa, Emprendedor Pro, Empresarial Pro o IA Business; mensual, trimestral o anual. Si no lo sabe, recomiéndalo con `references/planes.md` (¿necesita factura electrónica? → Empresarial Pro como mínimo).
5. **Opcional**: detalles que deban aparecer (equipos que ya tiene, hardware en documento aparte, descuentos acordados).

No inventes datos que falten: pregúntalos. La fecha es la de hoy, salvo que te indiquen otra.

## 2. Detecta y confirma las industrias

Con la descripción y la tabla de señales de `references/industrias.md`, propone de 2 a 4 ejes (por ejemplo, Hotelería + Restaurante + Servicios + Ventas) y **confírmalos** antes de redactar. Usa solo capacidades marcadas como "Hoy en producción". Lo "Próximamente" solo entra si quien pide el documento lo autoriza, y siempre con esa palabra.

## 3. Redacta los datos

Copia `examples/roysmar.json` a un archivo temporal (scratchpad o `mktemp`, nunca dentro del repo) y reemplaza el contenido:

| Campo | Qué poner | Largo máximo aprox. |
|---|---|---|
| `cliente.empresa`, `empresa_corta`, `contacto`, `cargo` | Datos del paso 1 (`cargo` puede ir vacío) | — |
| `intro` | Qué hace Vendix por la empresa, nombrando sus ejes | 60 palabras |
| `pilares` | Exactamente 4: uno por eje (si son menos ejes, completa con "Decidir con datos" o "Acompañar personas") | 18 palabras c/u |
| `capacidades_intro` + `capacidades` | Exactamente 6 capacidades de producción para sus industrias | 20 palabras c/u |
| `resultado` | Una frase con el resultado esperado | 30 palabras |
| `alcance_incluido` | 5 viñetas | 12 palabras c/u |
| `configuracion_carga` | Qué se configura en la etapa 03 | 18 palabras |
| `plan` | `nombre`, `ciclo` (Anual/Mensual/Trimestral), `precio` (número sin puntos), `incluye_fe`, `detalle` | — |
| `implementacion_detalle` | Qué cubren las horas de implementación | 16 palabras |
| `condiciones_extra` | 0 a 3 condiciones (facturación electrónica, hardware aparte, etc.) | 30 palabras c/u |

Fijo en la plantilla (no se toca): promesa, ecosistema humano, ruta de implementación, implementación inicial gratuita, asistencia avanzada por paquetes, facturación electrónica opcional, condiciones legales, firma y contacto.

Tono: español claro, cercano y profesional; "tu empresa" en títulos; sin tecnicismos ("auditoría nocturna" sí, "SSE" no).

### Si es `cliente` (ya tiene plan)

Parte de `examples/cliente-restaurante.json`. Averigua antes: plan, ciclo, precio y periodo pagado; cuántas visitas u horas de asistencia lleva; y si alguna visita adicional se cobra o va de cortesía (lo decide quien pide el documento, no lo supongas).

| Campo | Qué poner |
|---|---|
| `plan_actual` | `nombre`, `ciclo`, `precio`, `periodo` (opcional) e `incluye_fe` |
| `capacidades` | De 4 a 8, solo lo que su plan ya permite y su industria usa (para «lo que ya tiene» compacto: 4) |
| `ten_en_cuenta` | Límites de su plan. La nota de facturación opcional sale sola |
| `asistencia` | Ya no se imprime: la hoja de asistencia explica el servicio al final y no dice si el cliente ya usó el paquete gratuito |
| `plan_sugerido` | `nombre`, `intro`, `incluye_fe`, `mensual`, `anual`, `comparacion` (6 o 7 filas) y `condiciones`. Opcional: `puntos` (2 tarjetas: `etiqueta`, `titulo`, `texto`) para destacar lo nuevo al inicio de la sección |
| `ejemplo_whatsapp` | Opcional. `titulo`, `estado` y `mensajes` (`de`: `cliente` o `bot`, `texto`, `hora`). Agrega la hoja «Ejemplos de cómo funcionaría lo nuevo» con el chat imitando WhatsApp |
| `ejemplo_validacion` | Opcional. `banco`, `monto`, `pagador`, `pedido`, `puntaje`, `checks` y `pie`. Junto al de WhatsApp arma esa hoja con la validación automática de pagos |

Orden de las hojas: 1 portada · 2 lo que ya tiene (compacto) · 3 el plan sugerido con su inversión · 4 ejemplos · 5 asistencia personalizada, como «Adicional para tener en cuenta» al final · 6 condiciones, cierre y firma. El plan va primero y la asistencia después: el documento vende el plan.

## 4. Genera y verifica

```bash
skills/vendix-propuesta-comercial/scripts/render.sh propuesta|cliente --data <datos.json>
```

- Prepara un entorno virtual en `$TMPDIR` la primera vez (jinja2, qrcode, pypdf). Requiere Python 3 y Google Chrome o Chromium (`CHROME_PATH` si no está en la ruta estándar).
- Imprime `OK <ruta>` con 7 páginas (`propuesta`) o 5 o 6 (`cliente`, 6 si trae ejemplos) o la lista de problemas. `DESBORDE-PAGINA-N` significa que el texto de esa hoja no cabe: acorta los campos de esa página y vuelve a generar. Nunca entregues un PDF con problemas.
- Mira las hojas antes de entregar (por ejemplo `pdftoppm -r 45 -png` y abre las imágenes) y borra los temporales.

## 5. Entrega

Responde con la ruta del PDF y un resumen: cliente, industrias usadas, plan y precio, y lo que quien pide deba revisar (precio del plan sin confirmar contra la API, datos asumidos). Recuerda que el hardware se hace con el skill `vendix-recomendacion-hardware`.

## Recursos

- `templates/_base.html.j2`: estilos de marca, portada, firma, contacto y detector de desbordes (lo usa también el skill de hardware).
- `templates/propuesta.html.j2`: las 7 hojas para prospectos.
- `templates/cliente.html.j2`: las 5 hojas para quien ya tiene plan, más una hoja opcional de ejemplos (`ejemplo_whatsapp` / `ejemplo_validacion`).
- `templates/_mock_whatsapp.html.j2` y `templates/_mock_validacion.html.j2`: los mockups reutilizables de la hoja de ejemplos (chat de pedido por WhatsApp y validación automática de un pago).
- `scripts/render.sh` y `scripts/render.py`: motor compartido (`propuesta` | `cliente` | `hardware`).
- `assets/`: logo, ícono, firma, fuentes DM Sans y Urbanist (OFL), `emisor.json`.
- `references/industrias.md`: qué ofrece Vendix por industria y cómo detectarla.
- `references/planes.md`: planes, precios y reglas de recomendación.
- `examples/cliente-restaurante.json`: ejemplo ficticio para un cliente con plan Emprendedor.
- `examples/roysmar.json`: propuesta real (hotel + restaurante + pasadías + ventas, Empresarial Pro anual).
