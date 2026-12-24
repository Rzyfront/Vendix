import { RegisteredTool } from '../interfaces/tool.interface';

/**
 * Client-side UI commands.
 *
 * These are *declarations only* — no handler, because there is no router and
 * no cart in this process. The browser intercepts them by the `ui_` prefix and
 * dispatches them against the live application; `AIToolRegistry.executeTool()`
 * refuses them so a mis-wired client fails loudly instead of silently
 * reporting success for something that never happened.
 *
 * `access: 'public'` (T13) instead of `requiredPermissions`: Vexi is already restricted to owner and admin, and
 * what a given user may actually reach is decided by the browser dispatcher
 * against the real visibility chain — the same one that paints the sidebar.
 * Duplicating that decision here would be a second source of truth that drifts.
 *
 * The agent loop now WAITS for each of these and receives the browser's real
 * answer inside the same turn (`vexi-ui-channel.service.ts`), which is what makes
 * the generic commands below usable at all: filling a form blind, with no way to
 * learn whether the field existed, is a shot in the dark that the model would then
 * narrate as a success.
 */
export const uiTools: RegisteredTool[] = [
  {
    name: 'ui_list_modules',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Lista los módulos del panel de esta tienda y dice cuáles ve la persona. Úsala para «¿qué puedo hacer aquí?» o cuando no sepas la clave de módulo que piden las otras herramientas de pantalla. No la uses para saber qué hay en la pantalla actual (ui_explain_screen) ni para datos del negocio (las herramientas de consulta). No tiene requisitos. Devuelve por módulo su clave, nombre, ruta, para qué sirve, si se ve y qué lo bloquea. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        only_visible: {
          type: 'boolean',
          description:
            'Si es true devuelve solo los módulos que el usuario ve. Por defecto false: incluye los ocultos, que es lo que necesitas para explicar por qué no aparece alguno.',
        },
      },
      required: [],
    },
  },
  {
    name: 'ui_explain_module',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Explica un módulo concreto y dice si la persona puede verlo. Úsala para «¿para qué sirve Inventario?» y antes de ofrecer llevar a alguien a un sitio, para no prometer un módulo que no existe en esta tienda. No la uses para llevar a la persona (ui_navigate) ni para explicar la pantalla actual (ui_explain_screen). Requiere la clave del módulo, que da ui_list_modules. Devuelve nombre, ruta, para qué sirve, si se ve y qué lo bloquea. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        module_key: {
          type: 'string',
          description:
            'Clave del módulo, tal como la devuelve ui_list_modules (por ejemplo "inventory_pop", "pos", "products").',
        },
      },
      required: ['module_key'],
    },
  },
  {
    name: 'ui_why_hidden',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Explica por qué la persona no ve un módulo. Úsala siempre que diga «no encuentro tal cosa que debería estar». No la uses para saber para qué sirve un módulo (ui_explain_module) ni para abrirlo (ui_navigate). Requiere la clave del módulo que espera ver, que da ui_list_modules. Devuelve el primer motivo que lo bloquea (permiso, apagado en la tienda o para ese usuario, industria, activación fiscal, alcance de operación o plan) y cómo resolverlo, si se puede. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        module_key: {
          type: 'string',
          description: 'Clave del módulo que el usuario espera ver.',
        },
      },
      required: ['module_key'],
    },
  },
  {
    name: 'ui_navigate',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Lleva a la persona a un módulo del panel. Úsala para «llévame a Gastos», pero ofrécelo ANTES y espera un sí explícito, porque navegar sin avisar interrumpe lo que hacía. No la uses para explicar un módulo (ui_explain_module) ni para abrir un formulario en la pantalla actual (ui_open_modal). Requiere la clave del módulo y que la persona pueda verlo. Devuelve dónde quedó realmente, que puede no ser el destino pedido si la aplicación lo desvió. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        module_key: {
          type: 'string',
          description:
            'Clave del módulo destino, de ui_list_modules. No inventes rutas: pasa la clave y el navegador la resuelve.',
        },
      },
      required: ['module_key'],
    },
  },
  {
    name: 'ui_pos_add_item',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Busca un producto por nombre y lo agrega al carrito del Punto de Venta. Úsala para «agrega dos cafés» en una venta abierta. No la uses para crear productos (create_product) ni para quitar una línea (ui_pos_remove_item). Requiere que la persona ya esté en el Punto de Venta, y si no está, ofrécele ir con ui_navigate. Si el producto tiene variantes, pide peso o es un preparado que puede salir de stock o producirse, no decide solo y tú le pides que elija. Devuelve si lo agregó o si falta que la persona elija. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Nombre del producto tal como lo dijo el usuario, por ejemplo "café americano".',
        },
        quantity: {
          type: 'number',
          description: 'Cantidad a agregar. Por defecto 1.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'ui_pos_remove_item',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Quita una línea del carrito del Punto de Venta buscándola por el nombre del producto. Úsala para «quita la gaseosa de la venta». No la uses para agregar (ui_pos_add_item) ni para anular una venta ya cobrada (la pantalla de Órdenes). Requiere estar en el Punto de Venta con ese producto en el carrito. Devuelve si la quitó o si la pantalla espera una confirmación de la persona. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Nombre del producto que hay que quitar del carrito.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'ui_pos_set_customer',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Asigna un cliente que ya existe a la venta abierta en el Punto de Venta. Úsala para «pon esta venta a nombre de Ana», buscando por nombre, documento o teléfono. No la uses para crear un cliente (upsert_customer) ni para consultar su historial (get_customer_history). Requiere estar en el Punto de Venta y que el cliente exista. Devuelve si quedó asignado o si la persona debe elegir en pantalla. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Nombre, documento o teléfono del cliente.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'ui_pos_read_cart',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Muestra el detalle línea por línea del carrito del Punto de Venta. Úsala solo cuando la persona pida ver el desglose, por ejemplo «¿qué llevo en la venta?». No la uses para saber cuántas líneas hay, el total o el cliente (ya llegan en el contexto de pantalla de cada turno) ni para resumir la venta antes de cobrar (habla desde ese contexto). Requiere estar en el Punto de Venta. Devuelve las líneas y los totales del carrito. Solo en el panel web (web_only).',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'ui_pos_checkout',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Cobra la venta abierta en el Punto de Venta. Úsala para «cóbrala», SOLO después de resumirle a la persona líneas, cantidades, total y cliente y de que confirme que quiere cobrar, aunque ya haya dicho el medio de pago. No la uses para agregar productos (ui_pos_add_item) ni para elegir cliente (ui_pos_set_customer). Requiere estar en el Punto de Venta con la venta abierta. Abre el cobro con el medio de pago que la persona elija. Devuelve si quedó cobrada y su número de orden. Nunca contestes que el cobro lo tiene que hacer ella. Solo en el panel web (web_only).',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'ui_refresh',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Recarga los datos del módulo en pantalla para que se vea un cambio recién hecho. Úsala inmediatamente después de una escritura confirmada. No la uses para leer lo que hay en pantalla (ui_read_screen) ni para esperar una carga (ui_wait_for). Requiere indicar qué datos cambiaron. Devuelve si la pantalla ya muestra el cambio, y si ese módulo no corresponde o no sabe recargarse, avísale a la persona que actualice la vista. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          description:
            'Dominio de datos que cambió: "products", "inventory", "customers", "orders", "dispatch".',
        },
      },
      required: ['domain'],
    },
  },

  // ── Comandos genéricos ──────────────────────────────────────────────────
  //
  // Resueltos contra el host que el módulo en pantalla registró en
  // `VexiUiHostRegistry`. Un módulo entra al alcance operativo de Vexi
  // registrándose a sí mismo y declarando qué acciones expone; el agente no
  // conoce componentes por nombre ni toca servicios internos, que es lo que
  // impide armar estados que la propia pantalla rechazaría después.
  {
    name: 'ui_read_screen',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Lee lo que la persona tiene en pantalla ahora mismo. Úsala cuando diga «esto», «este» o «lo que estoy viendo», o antes de tocar la vista. No la uses para consultar datos del negocio (las herramientas de consulta) ni para saber qué botones hay (ui_list_actions). No tiene requisitos, aunque algunas pantallas no exponen su estado. Devuelve el módulo, los filtros aplicados, cuántos registros se ven y lo seleccionado. Solo en el panel web (web_only).',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'ui_list_actions',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Lista las acciones que ofrece el módulo en pantalla y que puedes disparar. Úsala antes de intentar una acción que no hayas usado en esta conversación, porque cada módulo declara las suyas y adivinar el nombre falla. No la uses para dispararlas (ui_click_action) ni para leer los datos en pantalla (ui_read_screen). No tiene requisitos, aunque algunas pantallas no declaran acciones. Devuelve cada acción con su identificador y si cambia datos. Solo en el panel web (web_only).',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'ui_fill_form',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Llena campos del formulario abierto en pantalla, SIN guardarlo, para que la persona lo revise y confirme. Úsala para «déjame el gasto listo» o cuando falta una decisión que solo ella puede tomar. No la uses para abrir el formulario (ui_open_modal) ni para filtrar una lista (ui_set_filter). Requiere un formulario abierto y los nombres de campo que da ui_read_screen. Devuelve qué pasó con los campos. Nunca digas que guardaste, porque llenar no es guardar. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        values: {
          type: 'object',
          description:
            'Pares campo-valor a poner en el formulario, por ejemplo {"description":"Luz de agosto","amount":180000}.',
        },
      },
      required: ['values'],
    },
  },
  {
    name: 'ui_set_filter',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Aplica filtros a la lista en pantalla (fechas, estado, búsqueda, categoría). Úsala para «muéstrame solo los de agosto sin aprobar». También pagina, ordena y abre un registro con `selection` («Orden 1046»). No la uses para llenar formularios (ui_fill_form) ni para descargar la lista (ui_export). Requiere una lista en pantalla y los nombres de filtro que da ui_read_screen. Cambiar un filtro vuelve a la página 1. Devuelve qué aplicó, y el conteo se lee después con ui_read_screen porque la lista tarda en recargar. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        values: {
          type: 'object',
          description:
            'Pares filtro-valor, con los nombres que devolvió ui_read_screen, más las claves reservadas `page` (número de página, desde 1), `limit` (filas por página), `sort` ("campo:asc|desc") y `selection` (nombre del registro a seleccionar y abrir, p.ej. "Orden 1046"). Las claves que la lista no entienda se reportan, no se inventan.',
        },
      },
      required: ['values'],
    },
  },
  {
    name: 'ui_export',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Descarga en el navegador el archivo de lo que la persona está viendo, en XLSX. Úsala para «descárgame esto». No la uses para generar un reporte sin estar en su pantalla (export_report) ni para filtrar antes la lista (ui_set_filter). Requiere un reporte abierto o una pantalla con acción de exportar. Devuelve el nombre del archivo descargado, o que sigue en curso. Nunca inventa un archivo y si no hay qué exportar lo dice con `no_export`. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        report_id: {
          type: 'string',
          description:
            'Identificador del reporte que la persona tiene abierto. Omítelo para exportar lo que tiene en pantalla.',
        },
        format: {
          type: 'string',
          description: 'Formato pedido. Solo se soporta "xlsx".',
        },
        date_from: {
          type: 'string',
          description:
            'Inicio del rango (YYYY-MM-DD) cuando el reporte lo admite. Omítelo para usar el rango de la pantalla.',
        },
        date_to: {
          type: 'string',
          description:
            'Fin del rango (YYYY-MM-DD) cuando el reporte lo admite. Omítelo para usar el rango de la pantalla.',
        },
      },
      required: [],
    },
  },
  {
    name: 'ui_click_action',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Dispara una acción del módulo en pantalla. Úsala cuando la acción solo existe en la interfaz o la persona pidió manejar la pantalla. No la uses para abrir un formulario (ui_open_modal) ni para descargar (ui_export). Requiere el identificador que da ui_list_actions. Si la acción modifica datos, la pantalla pide su propia confirmación y no la des por hecha. Devuelve en qué quedó y si falta algo de la persona. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        action_id: {
          type: 'string',
          description: 'Identificador de la acción, tal como lo devolvió ui_list_actions.',
        },
        args: {
          type: 'object',
          description: 'Argumentos que la acción declare necesitar.',
        },
      },
      required: ['action_id'],
    },
  },
  {
    name: 'ui_open_modal',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Abre un formulario o diálogo del módulo en pantalla (crear, editar, filtrar) sin llenarlo ni guardarlo. Úsala para «ábreme el formulario de nuevo gasto», y combínala con ui_fill_form para dejarlo preparado. No la uses para cerrarlo (ui_close_modal) ni para ir a otro módulo (ui_navigate). Requiere el nombre del diálogo que da ui_list_actions. Devuelve si quedó abierto. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        modal_id: {
          type: 'string',
          description: 'Identificador del diálogo, de ui_list_actions.',
        },
        args: {
          type: 'object',
          description: 'Contexto que el diálogo necesite, por ejemplo el registro a editar.',
        },
      },
      required: ['modal_id'],
    },
  },
  {
    name: 'ui_wait_for',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Espera a que la pantalla termine de cargar antes de seguir. Úsala solo después de navegar o de disparar una acción que recarga datos, cuando el siguiente paso depende de lo que aparezca. No la uses por si acaso (cada espera le cuesta tiempo a la persona) ni para recargar datos (ui_refresh). No tiene requisitos. Devuelve si la pantalla ya está lista, sigue cargando o no está montada. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        module_key: {
          type: 'string',
          description:
            'Módulo que se espera tener en pantalla. Omítelo para esperar el que ya está.',
        },
        timeout_ms: {
          type: 'number',
          description: 'Tope de espera en milisegundos. Por defecto 5000, máximo 15000.',
        },
      },
      required: [],
    },
  },

  // ── Modales, diálogos, selección y descubrimiento (U-5..U-8) ──────────────
  //
  // Mismo contrato que los comandos genéricos: declaración clientSide sin
  // handler, resuelta en el navegador contra el host registrado o
  // el `DialogService`. Cada una responde un estado honesto (`no_open_modal`,
  // `no_pending_confirm`, `no_selection`) con `next_step` en español en vez de
  // fingir.
  {
    name: 'ui_close_modal',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Cierra el formulario o ventana que la persona tiene abierto. Úsala para «cierra eso», después de ver con ui_read_screen (`open_modal`) qué hay abierto. No la uses para responder diálogos de confirmación pendientes (ui_confirm_dialog) ni para salir del módulo (ui_navigate). Requiere una ventana abierta. Devuelve si la cerró, o `no_open_modal` si no había ninguna. Solo en el panel web (web_only).',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'ui_confirm_dialog',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Acepta o cancela el diálogo de confirmación pendiente en pantalla. Úsala SOLO cuando la persona ya dijo explícitamente en el chat «acepta» o «cancela», porque ningún diálogo se aprueba solo. No la uses para cerrar formularios (ui_close_modal) ni para disparar acciones (ui_click_action). Requiere un diálogo pendiente y, si es peligroso (danger), que la persona escriba con sus palabras la consecuencia antes de aceptar. Devuelve si quedó aceptado o cancelado, o `no_pending_confirm`. Solo en el panel web (web_only).',
    parameters: {
      type: 'object',
      properties: {
        accept: {
          type: 'boolean',
          description:
            'true para aceptar el diálogo, false para cancelarlo, según lo que la persona dijo en el chat.',
        },
        consequence: {
          type: 'string',
          description:
            'La consecuencia escrita por la persona con sus palabras. Obligatoria cuando el diálogo es peligroso (danger): sin ella no se acepta.',
        },
      },
      required: ['accept'],
    },
  },
  {
    name: 'ui_read_selection',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Lee qué registro tiene seleccionado o abierto la persona, nombrado como ella lo diría («Orden 1046 de Acme»). Úsala antes de actuar «sobre esto», en cadena ui_read_screen → ui_read_selection → acción. No la uses para ver toda la pantalla (ui_read_screen) ni para seleccionar un registro (ui_set_filter con `selection`). No tiene requisitos. Devuelve el registro seleccionado, o `no_selection` si no hay ninguno. Solo en el panel web (web_only).',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'ui_explain_screen',
    access: 'public',
    accessReason:
      'Browser command: the client dispatcher decides what the user may reach against the panel visibility chain (the sidebar), and the server never executes it.',
    version: '1',
    domain: 'ui',
    clientSide: true,
    description:
      'Explica la pantalla actual: qué es, qué se puede hacer aquí y qué está oculto. Úsala para «¿qué puedo hacer aquí?». No la uses para un módulo que no está en pantalla (ui_explain_module) ni para saber por qué falta uno concreto (ui_why_hidden). No tiene requisitos. Devuelve el módulo, sus acciones y hasta 10 módulos ocultos con su causa, dónde desbloquearlo y el total de ocultos. Explica lo oculto y nunca invites a clicar lo invisible. Solo en el panel web (web_only).',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];
