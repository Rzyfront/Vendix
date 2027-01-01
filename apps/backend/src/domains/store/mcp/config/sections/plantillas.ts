import {
  leido,
  lista,
  op,
  Rechazo,
  type Campos,
  type Mirar,
  type Operacion,
  type Seccion,
} from '../mcp-config.types';
import { MCP_MAX_CONFIG_SUMMARY } from '../../mcp.constants';
import { leerRuta } from '../mcp-config.text';
import { isTicketLogo } from '../../../print-formats/lib/print-logo-size';

/** De qué tamaño sale hoy el logo en cada ticket: el cambio es para todos. */
async function logoDeHoy(mirar: Mirar): Promise<string | undefined> {
  const formatos = (await mirar('GET store/print-formats')) as
    | { format_type: string; name: string; availability?: string }[]
    | undefined;
  const hoy: string[] = [];
  for (const { format_type, name, availability } of formatos ?? []) {
    if (availability !== 'editable') continue;
    const detalle = await mirar(
      'GET store/print-formats/:formatType',
      {},
      { formatType: format_type },
    );
    const papel = leerRuta(detalle, 'definition.paper') as Parameters<typeof isTicketLogo>[1];
    if (!detalle || !isTicketLogo(format_type, papel)) continue;
    // Una plantilla de texto libre tiene su propio logo: esto no la cambia.
    if (String(leerRuta(detalle, 'definition.custom_template') ?? '').trim()) continue;
    const mm = leerRuta(detalle, 'definition.logo.size_mm');
    const medida =
      leerRuta(detalle, 'definition.logo.position') === 'full'
        ? 'todo el ancho'
        : typeof mm === 'number'
          ? `${mm} mm`
          : 'sin tamaño escogido';
    hoy.push(`${name} (${medida})`);
  }
  return hoy.length ? `Hoy: ${hoy.join(', ')}.` : undefined;
}

/** Hay un respaldo por tienda: escoger otro reemplaza al de hoy. */
async function respaldoDeHoy(
  mirar: Mirar,
  { is_backup }: Record<string, unknown>,
  actual: unknown,
): Promise<string | undefined> {
  if (is_backup !== true) return undefined;
  const equipos = (await mirar('GET store/vendix-print/agents')) as unknown[] | undefined;
  const otro = equipos?.find(
    (equipo) =>
      leerRuta(equipo, 'is_backup') === true && leerRuta(equipo, 'id') !== leerRuta(actual, 'id'),
  );
  return otro ? `Deja de ser de respaldo: ${String(leerRuta(otro, 'name'))}.` : undefined;
}

/** Dónde sale hoy ese documento: es lo que la ruta nueva reemplaza. */
async function rutaDeHoy(
  mirar: Mirar,
  { format_type, cash_register_id = null, kds_id = null }: Record<string, unknown>,
): Promise<string | undefined> {
  const rutas = (await mirar('GET store/vendix-print/routes')) as unknown[] | undefined;
  const actual = rutas?.find(
    (ruta) =>
      leerRuta(ruta, 'format_type') === format_type &&
      (leerRuta(ruta, 'cash_register_id') ?? null) === cash_register_id &&
      (leerRuta(ruta, 'kds_id') ?? null) === kds_id,
  );
  const impresora = leerRuta(actual, 'printer.name');
  if (!impresora) return undefined;
  const otras = leerRuta(actual, 'copy_printer_ids');
  const mas = Array.isArray(otras) && otras.length ? ` y en ${otras.length} más` : '';
  return `Hoy sale en ${String(impresora)}${mas}.`;
}

const nombres = (respuesta: unknown, lista_de: string): string[] =>
  ((leerRuta(respuesta, lista_de) ?? []) as { name: string }[]).map(({ name }) => name);

const RUTA: Campos = {
  format_type: 'Qué se imprime',
  printer_id: lista('Impresora', 'impresoras'),
  cash_register_id: lista('Solo de la caja', 'cajas'),
  kds_id: lista('Solo de la estación de cocina', 'pantallas'),
  copies: 'Copias',
  copy: 'Agregarla sin quitar la que ya está',
  replaces_printer_id: lista('Reemplaza a', 'impresoras'),
};

const CORREO: Campos = {
  name: 'Nombre',
  subject: 'Asunto',
  preheader: 'Texto de vista previa',
  body_html: {
    label: 'Contenido',
    // La firma de cada imagen cambia en cada lectura y no es parte del correo.
    leer: (actual) => {
      const html = leerRuta(actual, 'body_html');
      return typeof html === 'string' ? html.replace(/\?[^"'\s<>]*X-Amz-[^"'\s<>]*/g, '') : html;
    },
  },
  body_text: 'Contenido sin formato',
};

/** La persona aprueba el correo completo, pero como código. */
const COMO_CODIGO: Pick<Operacion, 'revisa'> = {
  revisa: {
    rutas: [],
    con: async (_mirar, { body_html }) =>
      body_html
        ? 'El contenido se muestra como código. Después de aprobar, mira cómo queda en Plantillas › Correo.'
        : undefined,
  },
};

const WHATSAPP: Campos = {
  design: 'Mensaje',
  variable_bindings: 'De dónde sale cada variable',
};

export const plantillas: Seccion = {
  id: 'plantillas',
  label: 'Plantillas e impresión',
  ajustes: {
    formatos_impresion: {
      label: 'Formatos de impresión en uso',
      lee: 'GET store/print-formats',
      clave: 'format_type',
      nombre: ['format_type'],
      ve: { gateway_enabled: 'Usa su plantilla', is_active: 'Activo', template_id: 'Plantilla' },
      cambios: {
        activar: op('POST store/print-formats/:formatType/activate', 'Usar la plantilla del formato'),
        desactivar: op(
          'POST store/print-formats/:formatType/deactivate',
          'Dejar de usar la plantilla del formato',
        ),
      },
    },
    plantillas_impresion: {
      label: 'Plantillas de tickets, facturas y comandas',
      lee: 'GET store/print-formats/library',
      uno: 'GET store/print-formats/library/:id',
      ve: { format_type: 'Formato', is_system: 'De Vendix' },
      fijo_si: (plantilla) =>
        leerRuta(plantilla, 'is_system') === true
          ? 'Es una plantilla de Vendix y no se cambia. Duplícala y cambia la copia.'
          : undefined,
      cambios: {
        editar: op('PATCH store/print-formats/library/:id', 'Cambiar la plantilla de impresión', {
          name: 'Nombre',
          description: 'Descripción',
        }),
        duplicar: op(
          'POST store/print-formats/library/:id/duplicate',
          'Duplicar la plantilla de impresión',
        ),
        eliminar: op(
          'DELETE store/print-formats/library/:id',
          'Eliminar la plantilla de impresión',
        ),
      },
    },
    logo_impreso: {
      label: 'Tamaño del logo en los tickets',
      lee: 'GET store/print-formats',
      uno: 'GET store/print-formats/:formatType',
      clave: 'format_type',
      nombre: ['format_type'],
      ve: { logo_mm: leido('Tamaño actual (mm)', 'definition.logo.size_mm') },
      cambios: {
        editar: op(
          'POST store/print-formats/tickets/logo-size',
          'Cambiar el tamaño del logo en los tickets',
          { preset: 'Tamaño', size_mm: 'Tamaño (mm)' },
          {
            aviso: 'Queda el mismo tamaño en todos los tickets de la tienda.',
            revisa: {
              rutas: ['GET store/print-formats', 'GET store/print-formats/:formatType'],
              con: logoDeHoy,
            },
            // La ruta responde bien aunque algún ticket no se guarde.
            resultado: (respuesta) => {
              const mal = nombres(respuesta, 'failed');
              const bien = nombres(respuesta, 'updated');
              if (!bien.length) throw new Rechazo('No cambió el logo de ningún ticket.');
              return `El logo cambió en: ${bien.join(', ')}.${
                mal.length ? ` No se pudo en: ${mal.join(', ')}.` : ''
              }`;
            },
          },
        ),
      },
    },
    equipos_impresion: {
      label: 'Equipos que imprimen',
      lee: 'GET store/vendix-print/agents',
      ve: { is_online: 'Conectado', last_seen_at: 'Última vez', prints_all: 'Imprime todo' },
      cambios: {
        editar: op('PATCH store/vendix-print/agents/:id', 'Cambiar el equipo que imprime', {
          name: 'Nombre',
          is_backup: 'Es de respaldo',
          roll_printer_id: lista('Impresora de tickets', 'impresoras'),
          sheet_printer_id: lista('Impresora de hojas', 'impresoras'),
          only_cash_register_ids: lista('Solo estas cajas', 'cajas'),
          only_kds_ids: lista('Solo estas estaciones', 'pantallas'),
          only_user_ids: lista('Solo estas personas', 'usuarios'),
        }, {
          revisa: { rutas: ['GET store/vendix-print/agents'], con: respaldoDeHoy },
        }),
        cambiar_que_imprime: op(
          'PUT store/vendix-print/agents/:id/coverage',
          'Cambiar qué imprime el equipo',
          {
            mode: 'Imprime',
            other_all: 'Con los equipos que imprimen todo',
            other_rules: 'Con las rutas de otros equipos',
          },
        ),
        quitar: op('DELETE store/vendix-print/agents/:id', 'Quitar el equipo que imprime', undefined, {
          aviso: 'Para volver a usarlo hay que emparejarlo otra vez.',
        }),
      },
    },
    impresoras: {
      label: 'Impresoras',
      lee: 'GET store/vendix-print/agents',
      dentro: 'printers',
      ve: {
        connection: 'Conexión',
        is_available: 'Disponible',
        status_message: 'Mensaje',
      },
      cambios: {
        editar: op('PATCH store/vendix-print/printers/:id', 'Cambiar la impresora', {
          name: 'Nombre',
          paper_width_mm: 'Ancho del papel (mm)',
          dpi: 'Puntos por pulgada',
          is_active: 'Activa',
        }),
      },
      nota: 'Vendix Print encuentra solo las impresoras del computador: una nueva aparece aquí al conectarla. Las de red se agregan por su IP dentro de Vendix Print.',
    },
    rutas_impresion: {
      label: 'Rutas de impresión: qué sale en cada impresora',
      lee: 'GET store/vendix-print/routes',
      nombre: ['format_type', 'cash_register_name|kds_name'],
      ve: {
        copy_printer_ids: lista('También en', 'impresoras'),
        'printer.name': 'Impresora',
      },
      cambios: {
        crear: op('PUT store/vendix-print/routes', 'Poner una ruta de impresión', RUTA, {
          aviso:
            'Si ya había una impresora para eso, la nueva la reemplaza, salvo que se agregue sin quitarla.',
          revisa: { rutas: ['GET store/vendix-print/routes'], con: rutaDeHoy },
        }),
        eliminar: op('DELETE store/vendix-print/routes/:id', 'Eliminar la ruta de impresión'),
      },
      nota: 'Para cambiar una ruta, vuelve a ponerla con los datos nuevos.',
    },
    plantillas_correo: {
      label: 'Plantillas de correo',
      lee: 'GET store/email-template-library',
      uno: 'GET store/email-template-library/:id',
      ve: { has_design: 'Hecha en el diseñador' },
      cambios: {
        crear: op(
          'POST store/email-template-library',
          'Crear una plantilla de correo',
          CORREO,
          COMO_CODIGO,
        ),
        editar: op(
          'PATCH store/email-template-library/:id',
          'Cambiar la plantilla de correo',
          { ...CORREO, is_active: 'Activa' },
          {
            ...COMO_CODIGO,
            // El diseñador guarda su propia copia: al abrirla volvería lo anterior.
            no_si: (datos, actual) =>
              'body_html' in datos && leerRuta(actual, 'has_design') === true
                ? 'Esta plantilla se hizo en el diseñador: su contenido se cambia en Plantillas › Correo, o se perdería al volver a abrirla allá. Por aquí puedes cambiar el resto, o crear otra plantilla con el contenido nuevo.'
                : undefined,
          },
        ),
        duplicar: op(
          'POST store/email-template-library/:id/duplicate',
          'Duplicar la plantilla de correo',
        ),
        eliminar: op(
          'DELETE store/email-template-library/:id',
          'Eliminar la plantilla de correo',
        ),
      },
      nota: `El contenido es HTML y va completo en un solo cambio: caben ${MCP_MAX_CONFIG_SUMMARY.toLocaleString('es-CO')} caracteres, contando el de antes y el de después; una más larga se cambia en Plantillas › Correo. El contenido de una con \`has_design: true\` solo se cambia allá.`,
    },
    plantillas_whatsapp: {
      label: 'Plantillas de WhatsApp',
      lee: 'GET store/customers/crm/whatsapp-templates',
      uno: 'GET store/customers/crm/whatsapp-templates/:id',
      ve: { status: 'Estado en Meta' },
      cambios: {
        crear: op(
          'POST store/customers/crm/whatsapp-templates',
          'Crear una plantilla de WhatsApp',
          WHATSAPP,
        ),
        editar: op(
          'PATCH store/customers/crm/whatsapp-templates/:id',
          'Cambiar la plantilla de WhatsApp',
          WHATSAPP,
        ),
        enviar_a_meta: op(
          'POST store/customers/crm/whatsapp-templates/:id/submit',
          'Enviar a Meta para aprobación la plantilla de WhatsApp',
        ),
        duplicar: op(
          'POST store/customers/crm/whatsapp-templates/:id/duplicate',
          'Duplicar la plantilla de WhatsApp',
        ),
        eliminar: op(
          'DELETE store/customers/crm/whatsapp-templates/:id',
          'Eliminar la plantilla de WhatsApp',
        ),
      },
      nota: 'Un cambio solo se usa cuando Meta lo aprueba.',
    },
  },
  en_el_panel: {
    'Crear una impresora a mano':
      'No hace falta: Vendix Print la encuentra al conectarla al computador. Una de red se agrega por su IP, dentro de Vendix Print en ese computador. Aquí se le cambia el nombre, el papel y qué imprime.',
    'Instalar Vendix Print o emparejar un computador':
      'Se hace en ese computador, con un código que vence: Plantillas › Impresoras.',
    'Diseño de un ticket o factura':
      'Se arma viendo la muestra, en Plantillas › Formatos de impresión. Por aquí se activa, se duplica y se le cambia el nombre.',
    'Contenido de un correo hecho en el diseñador':
      'El diseñador guarda su propia copia: se cambia en Plantillas › Correo. Por aquí se cambian su nombre, su asunto y si está activa.',
    'Imágenes de una plantilla': 'Son archivos: se suben en Plantillas.',
  },
};
