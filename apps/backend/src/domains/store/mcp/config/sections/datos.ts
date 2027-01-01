import { op, type Seccion } from '../mcp-config.types';
import { leerRuta } from '../mcp-config.text';

const PALABRA = 'ELIMINAR';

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
        recuperar: op('POST store/taxes/:id/restore', 'Recuperar el impuesto'),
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
