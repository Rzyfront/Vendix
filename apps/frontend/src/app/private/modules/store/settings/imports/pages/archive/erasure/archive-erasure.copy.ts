import { importThousands } from '../../../constants/copy/common';

const plural = (n: number, one: string, many: string): string => `${importThousands(n)} ${n === 1 ? one : many}`;

/** Attachments and deletions of «Datos del sistema anterior» (ODD §18.2, u6-14). */
export const IMPORT_ERASURE_COPY = {
  word: 'ELIMINAR',
  typeWord: 'Escribe ELIMINAR para confirmar',
  mismatch: 'Escribe ELIMINAR tal como aparece',
  back: 'Cancelar',
  close: 'Cerrar',

  // PDFs and images
  attachments: 'Documentos adjuntos',
  attachmentsHelp: 'Sube un ZIP con los PDF o las imágenes. Cada uno se une a su registro si su nombre trae el número, por ejemplo FV-10482.pdf.',
  add: 'Subir documentos (ZIP)',
  addOf: (name: string): string => `Subir documentos de ${name}`,
  notZip: 'Sube los documentos en un solo archivo ZIP',
  uploading: (percent: number): string => `Subiendo el ZIP: ${percent} %`,
  saving: 'Revisando y guardando los documentos',
  uploadError: 'No pudimos guardar los documentos; intenta de nuevo',
  attachmentsError: 'No pudimos cargar los documentos; intenta de nuevo',
  saved: (linked: number, unlinked: number, repeated: number): string =>
    [
      `${plural(linked, 'documento quedó unido', 'documentos quedaron unidos')} a su registro.`,
      unlinked > 0 ? `${plural(unlinked, 'quedó', 'quedaron')} sin vincular.` : '',
      repeated > 0 ? `${plural(repeated, 'ya estaba guardado', 'ya estaban guardados')}.` : '',
    ].filter(Boolean).join(' '),
  skipped: (names: readonly string[]): string => {
    const shown = names.slice(0, 5).join(', ');
    const more = names.length > 5 ? ` y ${importThousands(names.length - 5)} más` : '';
    return `No se guardaron, porque no son un PDF o una imagen, están vacíos o pesan demasiado: ${shown}${more}.`;
  },
  count: (n: number): string => plural(n, 'documento guardado', 'documentos guardados'),
  unlinked: 'Documentos sin vincular',
  unlinkedHelp: 'Su nombre no trae el número de un registro, o ese número es de varios.',
  more: 'Ver más',
  retry: 'Reintentar',
  downloadOf: (name: string): string => `Descargar ${name}`,
  downloadError: 'No pudimos descargar el documento; intenta de nuevo',

  // A whole set
  setAction: 'Eliminar estos datos',
  setActionOf: (name: string): string => `Eliminar los datos de ${name}`,
  setTitle: '¿Eliminar todos estos datos?',
  setText: (rows: number): string =>
    `Se borran para siempre ${plural(rows, 'fila', 'filas')}, sus documentos adjuntos y sus Excel. Lo que ya cargaste en Vendix no cambia.`,
  setOriginal: 'Eliminar también el archivo original',
  setOriginalHelp: 'Si trae otras hojas, tampoco podrás volver a descargarlas.',
  setConfirm: 'Eliminar datos',
  setDone: 'Eliminamos esos datos',
  setError: 'No pudimos eliminar estos datos; intenta de nuevo',

  // A person
  personAction: 'Borrar datos de una persona',
  personTitle: 'Borrar datos de una persona',
  personHelp: 'Cuando alguien te pida borrar sus datos, escribe su documento. Primero te mostramos qué hay de esa persona; nada se borra todavía.',
  personDocument: 'Documento de la persona',
  personDocumentHelp: 'Completo, con o sin puntos',
  personSearch: 'Buscar sus datos',
  personSearching: 'Buscando en todos los datos guardados',
  personErasing: 'Borrando sus datos. No cierres esta ventana.',
  personNone: 'No encontramos datos con ese documento.',
  personFound: 'Esto se va a borrar',
  personRows: (n: number): string => `${plural(n, 'fila', 'filas')} de esta persona`,
  personWays: (index: number, content: number, invoice: number, name: number): string =>
    [
      `${importThousands(index)} por su documento`,
      `${importThousands(content)} más dentro del contenido`,
      ...(invoice > 0 ? [`${importThousands(invoice)} por ser de sus mismas facturas`] : []),
      ...(name > 0 ? [`${importThousands(name)} por el nombre que confirmaste`] : []),
    ].join(', '),
  personCalled: (names: readonly string[]): string => `Esas filas son de: ${names.join(', ')}. Si no es la persona que lo pide, no sigas.`,
  personMentions: (n: number): string => `Solo sus datos en ${plural(n, 'fila', 'filas')} que ${n === 1 ? 'es de otro o no dice de quién es' : 'son de otros o no dicen de quién son'}; el resto queda`,
  personAttachments: (n: number): string => plural(n, 'documento adjunto', 'documentos adjuntos'),
  personOriginals: (n: number): string =>
    n === 1 ? '1 archivo original completo, porque no se puede editar' : `${importThousands(n)} archivos originales completos, porque no se pueden editar`,
  personUnreadOriginal: 'Alguno no se pudo leer completo: lo que solo está en ese archivo, también de otras personas, se pierde. Descárgalo antes si lo necesitas.',
  personWhere: 'Dónde están',
  personSet: (label: string, number: number | null, rows: number, mentions: number): string =>
    [
      `${label}${number === null ? '' : ` (importación #${number})`}`,
      [rows > 0 ? plural(rows, 'fila', 'filas') : '', mentions > 0 ? `${importThousands(mentions)} donde solo se quitan sus datos` : ''].filter(Boolean).join(' y '),
    ].filter(Boolean).join(': '),
  personMoreSets: (n: number): string => `y ${importThousands(n)} más`,
  personExcels: 'Los Excel ya armados de estos datos: se pueden pedir de nuevo',
  personStays: 'Las filas de las demás personas siguen guardadas. Los clientes, ventas y productos que ya cargaste en Vendix no cambian.',
  personSame: (n: number): string => `Borrar también ${plural(n, 'fila', 'filas')} con el mismo nombre y sin documento`,
  personSameHelp: (names: readonly string[]): string => `${names.join(', ')}. Puede ser otra persona que se llama igual.`,
  personDoubts: '¿Alguno de estos nombres es de esta persona?',
  personDoubtsHelp: 'Están en filas que no dicen con claridad de quién son. Si marcas al cliente, se borran completas las filas con ese nombre que no traigan el documento de otra persona. Si marcas a quien solo atendió, se quitan su nombre y sus datos, y la venta queda. Al marcar te decimos cuánto se borra.',
  personUnnamed: (set: string, n: number, rows: readonly number[]): string =>
    `${set}: ${plural(n, 'fila tiene', 'filas tienen')} ese mismo número y ningún nombre (${rows.length === 1 ? 'fila' : 'filas'} ${rows.map(importThousands).join(', ')}${n > rows.length ? '…' : ''}). ${n === 1 ? 'Es' : 'Son'} de esta persona`,
  personUnnamedHelp: 'Revísalas en ese grupo de datos antes de marcar: se borran completas.',
  personLooking: 'Contando lo que se borraría',
  personDoubtful: (n: number, sets: string): string =>
    `No sabemos si ${plural(n, 'fila es', 'filas son')} de esta persona, en: ${sets}. No se ${n === 1 ? 'borra completa' : 'borran completas'} sin que lo confirmes. Revísa${n === 1 ? 'la' : 'las'}.`,
  personOnlyDoubts: 'No encontramos filas que sean con seguridad de esta persona.',
  personCodes: (codes: string): string => `El sistema anterior identificaba a esta persona con el código ${codes}. Las filas que solo traen ese código no se borran: búscalas y revísalas.`,
  personAbout: (sets: string): string => `Su documento también está en el título de: ${sets}. Si todo ese archivo es de esa persona, elimínalo completo en «Descargar».`,
  personBlocked: (n: number): string =>
    `${plural(n, 'grupo de datos', 'grupos de datos')} con información de esta persona todavía no se ${n === 1 ? 'puede' : 'pueden'} tocar: su importación no quedó guardada completa. Repite la solicitud más tarde; si sigue igual, escríbenos a soporte.`,
  personUnfinished: 'Un borrado anterior se cortó y quedaron restos guardados. Confirma para terminarlo.',
  personSameFigure: (n: number, sets: string): string =>
    `Ese mismo número también aparece como código o número de comprobante en ${plural(n, 'fila', 'filas')} de: ${sets}. No ${n === 1 ? 'la tocamos' : 'las tocamos'} sin que lo confirmes, porque puede ser de otra persona. Revísa${n === 1 ? 'la' : 'las'}.`,
  personSameNumber: (sets: string): string => `Sus facturas también tienen filas en: ${sets}. No dicen de quién son y no se borran. Revísalas.`,
  personCalledElsewhere: (n: number, sets: string): string =>
    `Su nombre también aparece, sin su documento, en ${plural(n, 'fila', 'filas')} de: ${sets}. No se ${n === 1 ? 'toca' : 'tocan'}, porque ${n === 1 ? 'es' : 'son'} de alguien más o puede ser otra persona que se llama igual. Revísa${n === 1 ? 'la' : 'las'}.`,
  personKept: (n: number, files: string): string =>
    `${plural(n, 'documento adjunto', 'documentos adjuntos')} no se ${n === 1 ? 'borra' : 'borran'}, porque ${n === 1 ? 'puede' : 'pueden'} ser también de otra persona: ${files}. Revísa${n === 1 ? 'lo' : 'los'}: un documento no se puede borrar solo, hay que eliminar el conjunto donde está.`,
  personTemporary: 'Si importaste un archivo con esta persona hace menos de 7 días, su copia temporal de revisión se borra sola al cumplirlos. Si confirmas esa importación después, sus datos vuelven a quedar guardados.',
  personReviewing: (n: number): string =>
    `${plural(n, 'importación', 'importaciones')} sin confirmar ${n === 1 ? 'puede' : 'pueden'} traer a esta persona, y aquí no buscamos en ${n === 1 ? 'ella' : 'ellas'}. Cancéla${n === 1 ? 'la' : 'las'} si la trae${n === 1 ? '' : 'n'}, o repite esta solicitud después de confirmar${n === 1 ? 'la' : 'las'}.`,
  personOpen: (n: number): string =>
    `${plural(n, 'importación', 'importaciones')} todavía se ${n === 1 ? 'está' : 'están'} guardando. Repite la búsqueda cuando ${n === 1 ? 'termine' : 'terminen'}.`,
  personFailed: (n: number): string => `${plural(n, 'importación no se guardó', 'importaciones no se guardaron')} bien y no pudimos revisarla${n === 1 ? '' : 's'} toda${n === 1 ? '' : 's'}. Escríbenos a soporte.`,
  personUnread: (n: number): string => `${plural(n, 'archivo original tiene', 'archivos originales tienen')} datos que no podemos revisar, porque no se ${n === 1 ? 'leyó completo' : 'leyeron completos'} o ya eliminaste sus filas. Descárga${n === 1 ? 'lo' : 'los'}, revísa${n === 1 ? 'lo' : 'los'} y elimína${n === 1 ? 'lo' : 'los'} si trae${n === 1 ? '' : 'n'} datos de esta persona.`,
  personUnlinked: (n: number): string => `No leemos por dentro los documentos adjuntos. Revisa ${n === 1 ? 'el que está' : `los ${importThousands(n)} que están`} en «Documentos sin vincular». Para borrar uno hay que eliminar el conjunto donde está.`,
  personConfirm: 'Borrar sus datos',
  personAgain: 'Buscar otro documento',
  personDone: (rows: number): string => (rows === 0 ? 'Borramos sus datos' : `Borramos ${plural(rows, 'fila', 'filas')} de esta persona`),
  personDoneHelp: 'En su lugar queda «Dato eliminado a solicitud». En la auditoría queda quién lo hizo y cuándo, sin el documento.',
  personLeft: 'Todavía quedan datos por borrar',
  personError: 'No pudimos terminar; intenta de nuevo',
} as const;
