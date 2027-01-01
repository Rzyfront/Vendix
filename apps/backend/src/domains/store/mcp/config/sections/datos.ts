import { op, Rechazo, type Mirar, type Seccion } from '../mcp-config.types';
import { leerRuta } from '../mcp-config.text';

const PALABRA = 'ELIMINAR';

/** Es para siempre: la persona ve qué y cuánto se borra antes de aprobar. */
async function contarPapelera(mirar: Mirar): Promise<string> {
  const tipos = leerRuta(await mirar('GET store/trash'), 'types');
  if (!Array.isArray(tipos)) throw new Rechazo('No se pudo ver qué hay en la papelera.');
  const borrables = tipos.filter((tipo) => leerRuta(tipo, 'always_kept') !== true);
  if (!borrables.length) throw new Rechazo('En la papelera no hay nada que se pueda borrar.');
  return `Hoy hay: ${borrables
    .map((tipo) => `${String(leerRuta(tipo, 'label'))} (${String(leerRuta(tipo, 'count'))})`)
    .join(', ')}. Lo que otros registros estén usando se queda.`;
}

export const datos: Seccion = {
  id: 'datos',
  label: 'Datos',
  ajustes: {
    cargas: {
      label: 'Historial de cargas de archivos',
      lee: 'GET store/bulk-uploads',
      nombre: ['file_name'],
      ve: {
        upload_type: 'Qué se cargó',
        status: 'Estado',
        total_rows: 'Filas',
        successful_rows: 'Correctas',
        failed_rows: 'Con error',
        skipped_rows: 'Omitidas',
        user_name: 'Quién',
        created_at: 'Cuándo',
      },
      cambios: {
        reintentar: op(
          'POST store/bulk-uploads/jobs/:id/retry',
          'Reintentar la carga del archivo',
          undefined,
          {
            no_si: (_datos, actual) =>
              leerRuta(actual, 'status') === 'failed'
                ? undefined
                : 'Solo se reintenta una carga que falló.',
            aviso: 'Sigue con las filas que faltaron y cambia en la tienda lo que trae el archivo.',
          },
        ),
      },
      nota: 'Solo se reintenta una carga que se detuvo por una falla técnica. Si el archivo tiene errores, la persona lo corrige y lo sube otra vez.',
    },
    importaciones: {
      label: 'Importación inteligente',
      lee: 'GET store/imports/history',
      uno: 'GET store/imports/:public_id',
      clave: 'public_id',
      nombre: ['number'],
      ve: {
        number: 'Número',
        status: 'Estado',
        needs_input_reason: 'Qué falta',
        revision: 'Revisión',
        can_confirm: 'Lista para confirmar',
        counters: 'Resultado',
        modules: 'Qué trae',
        decisions_open: 'Preguntas por responder',
      },
      cambios: {
        confirmar: op(
          'POST store/imports/:public_id/confirm',
          'Confirmar la importación',
          {
            ai_review_ack: 'La persona revisó lo que leyó la inteligencia artificial',
            skip_invalid: 'Importar sin las filas que tienen errores',
          },
          {
            cuerpo: (valores, _id, actual) => ({
              ...valores,
              revision: leerRuta(actual, 'revision'),
            }),
            aviso: (actual) =>
              `Crea y cambia en la tienda todo lo que se ve en la importación, versión ${String(leerRuta(actual, 'revision') ?? '')}. Revísala en Vendix antes de aprobar.`,
          },
        ),
        cancelar: op('POST store/imports/:public_id/cancel', 'Cancelar la importación'),
      },
    },
    papelera: {
      label: 'Papelera de reciclaje',
      lee: 'GET store/trash',
      en: 'items',
      ve: {
        type: 'Tipo',
        type_label: 'Qué es',
        detail: 'Detalle',
        deleted_at: 'Cuándo se eliminó',
        blocked_reason: 'Por qué no se puede borrar',
      },
      cambios: {
        borrar: op(
          'DELETE store/trash/:type/:id',
          'Borrar para siempre',
          { type: 'Tipo' },
          {
            en_ruta: ['type'],
            fijo: { confirmation: PALABRA },
            palabra: PALABRA,
            aviso: 'No se puede recuperar.',
          },
        ),
        vaciar: op('POST store/trash/empty', 'Vaciar la papelera', undefined, {
          fijo: { confirmation: PALABRA },
          palabra: PALABRA,
          aviso: 'Borra para siempre lo que hay en la papelera. No se puede recuperar.',
          revisa: { rutas: ['GET store/trash'], con: contarPapelera },
          resultado: (respuesta) =>
            `Se borraron ${Number(leerRuta(respuesta, 'deleted') ?? 0)} elementos de la papelera.${
              leerRuta(respuesta, 'next') ? ' Quedan más: propón vaciarla otra vez.' : ''
            }`,
        }),
      },
    },
    impuestos_eliminados: {
      label: 'Impuestos en la papelera',
      lee: 'GET store/trash',
      consulta: { type: 'taxes' },
      en: 'items',
      ve: { deleted_at: 'Cuándo se eliminó' },
      cambios: {
        recuperar: op('POST store/taxes/:id/restore', 'Recuperar el impuesto', undefined, {
          fiscal_propio: true,
        }),
      },
    },
  },
  en_el_panel: {
    'Subir un archivo para importar':
      'La persona lo sube en Datos › Importación inteligente. Cuando está leído, por aquí se consulta y se propone confirmarlo.',
    'Recuperar algo de la papelera':
      'Hoy Vendix solo recupera impuestos. Lo demás se crea otra vez.',
    'Deshacer una importación': 'Se escoge qué se deshace viendo el resultado, en Datos › Importación inteligente.',
  },
};
