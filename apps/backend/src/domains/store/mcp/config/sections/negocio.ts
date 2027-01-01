import { ajustes, filas, leido, op, Rechazo, type Mirar, type Seccion } from '../mcp-config.types';
import { escribir, esObjeto, leerRuta } from '../mcp-config.text';

/** Lo que el panel comprueba y confirma antes de cambiar la dirección web. */
async function revisarDireccionWeb(
  mirar: Mirar,
  { slug }: Record<string, unknown>,
  actual: unknown,
): Promise<string | undefined> {
  const nueva = typeof slug === 'string' ? slug.trim() : '';
  const anterior = leerRuta(actual, 'store_slug');
  if (nueva && nueva === anterior) throw new Rechazo('Ya está así: no hay nada que cambiar.');
  const respuesta = nueva
    ? await mirar('GET store/settings/slug-availability', { slug: nueva })
    : undefined;
  if (leerRuta(respuesta, 'reason') === 'taken') {
    throw new Rechazo('Esa dirección web ya la usa otra tienda de la empresa. Escoge otra.');
  }
  if (leerRuta(respuesta, 'available') !== true) {
    throw new Rechazo(
      'Esa dirección web no sirve: usa solo minúsculas, números y guiones, por ejemplo tienda-central.',
    );
  }
  return anterior
    ? `«${String(anterior)}» deja de servir y no hay redirección: los enlaces que ya compartiste y los QR impresos dejan de abrir la tienda, y quien instaló la app debe volver a entrar con la dirección nueva. Vuelve a imprimir lo que lleve la anterior.`
    : undefined;
}

/** La ruta usa `blocks` y deja por fuera las horas sueltas: dirían otra cosa. */
function horasQueNoCoinciden({ items }: Record<string, unknown>): string | undefined {
  for (const dia of Array.isArray(items) ? items : []) {
    const blocks = leerRuta(dia, 'blocks');
    if (!Array.isArray(blocks) || !blocks.length || leerRuta(dia, 'is_active') === false) continue;
    const jornadas = [...blocks].sort((a, b) =>
      String(leerRuta(a, 'start_time')).localeCompare(String(leerRuta(b, 'start_time'))),
    );
    const abre = leerRuta(jornadas[0], 'start_time');
    const cierra = leerRuta(jornadas[jornadas.length - 1], 'end_time');
    if (abre === leerRuta(dia, 'start_time') && cierra === leerRuta(dia, 'end_time')) continue;
    return `El ${escribir(leerRuta(dia, 'day_of_week'), 'day_of_week')} dice dos horarios distintos: \`start_time\` y \`end_time\` no son los de \`blocks\` (${String(abre)} a ${String(cierra)}), que son los que valen. Cambia las horas en los dos.`;
  }
  return undefined;
}

export const negocio: Seccion = {
  id: 'negocio',
  label: 'Negocio',
  ajustes: {
    datos: ajustes(
      'general',
      'Datos de la tienda',
      {
        name: 'Nombre de la tienda',
        store_type: 'Tipo de tienda',
        industries: 'Tipos de negocio',
        currency: 'Moneda',
        timezone: 'Zona horaria',
        language: 'Idioma',
        tax_included: 'Precios con impuestos incluidos',
      },
      {
        nota: 'La dirección web está en `direccion_web`. NIT, razón social, régimen y responsabilidades están en Facturación, ajuste `datos_fiscales`. Los tipos de negocio deciden qué módulos se ven.',
      },
    ),
    direccion_web: {
      label: 'Dirección web de la tienda',
      lee: 'GET store/settings',
      administra: true,
      cambios: {
        editar: op(
          'PATCH store/settings',
          'Cambiar la dirección web de la tienda',
          { slug: leido('Dirección web', 'store_slug') },
          {
            exige: ['slug'],
            // La sección se guarda entera, y la dirección no viene en ella.
            cuerpo: ({ slug }, _id, actual) => {
              const general = leerRuta(actual, 'general');
              return { general: { ...(esObjeto(general) ? general : {}), slug } };
            },
            revisa: {
              rutas: ['GET store/settings/slug-availability'],
              con: revisarDireccionWeb,
            },
          },
        ),
      },
      nota: 'Es el nombre corto con el que se entra a la tienda: minúsculas, números y guiones. Los dominios están en Legal, ajuste `dominios`.',
    },
    direccion: ajustes('services', 'Dirección del local y servicio a domicilio', {
      offer_home_service: 'Servicio a domicilio',
      'local_address.address_line1': 'Dirección',
      'local_address.address_line2': 'Complemento',
      'local_address.city': 'Ciudad',
      'local_address.state_province': 'Departamento',
      'local_address.country_code': 'País',
      'local_address.postal_code': 'Código postal',
    }),
    rnt: {
      label: 'RNT (Registro Nacional de Turismo)',
      lee: 'GET store/settings/rnt',
      cambios: {
        editar: op('PUT store/settings/rnt', 'Cambiar el RNT', {
          rnt_number: 'Número de RNT',
        }),
      },
    },
    horario: {
      label: 'Horario de atención',
      lee: 'GET store/business-hours',
      envuelve: 'items',
      cambios: {
        editar: op('PUT store/business-hours', 'Cambiar el horario de atención', {
          items: {
            label: 'Horario',
            por: 'day_of_week',
            leer: filas('items', 'day_of_week', 'start_time', 'end_time', 'is_active', 'blocks'),
          },
        }, { no_si: horasQueNoCoinciden }),
      },
      nota: 'Van solo los días que cambian, cada uno con todos sus datos. `day_of_week`: 0 es domingo y 6 es sábado. Si un día trae `blocks`, mandan ellos: al cambiar una hora, cámbiala ahí y en `start_time` o `end_time`. Un día con dos jornadas lleva dos `blocks`. Para cerrar un día, `is_active: false`.',
    },
    horario_ventas: ajustes('pos', 'Vender fuera del horario', {
      enable_schedule_validation: 'Aplicar el horario a las ventas',
    }, {
      nota: 'Las horas son las de `horario`. Para vender a toda hora, apaga este ajuste.',
    }),
    marca: ajustes('app', 'Nombre y colores del panel', {
      name: 'Nombre que muestra el panel',
      primary_color: 'Color principal',
      secondary_color: 'Color secundario',
      accent_color: 'Color de acento',
    }, {
      revisa: {
        rutas: [],
        con: async (_mirar, { name }) =>
          name === undefined ? undefined : 'También cambia el nombre de la tienda en todo Vendix.',
      },
    }),
    panel_principal: ajustes('home_panel', 'Panel principal', {
      default_panel: 'Panel con el que abre',
      enabled_panels: 'Paneles que se ven',
    }, { administra: true }),
  },
  en_el_panel: {
    'Tema del panel': 'Es de cada persona: lo escoge en su perfil.',
    'Logo e ícono': 'Son archivos: la persona los sube en Negocio › Marca.',
    'Festivos y fechas especiales':
      'El horario de la tienda es semanal; no hay un ajuste de festivos. Los cierres por fecha se ponen a cada persona o estación en Industria › Reservas.',
    'Teléfono y correo de la tienda':
      'Configuración no los pide. El correo que ve el cliente va en el pie de la tienda en línea: Comercio, ajuste `pie_de_pagina`.',
  },
};
