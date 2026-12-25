import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';

const PHOTO_FORMATS: readonly string[] = ['jpg', 'jpeg', 'png', 'webp'];

/** Texts of the importer inside the lists of each module (ODD §2.4, §14.2). */
export const IMPORT_ENTRY_COPY = {
  introTitle: 'Nuevo: importa cualquier archivo y Vendix lo ordena por ti',
  /** Names only what the importer reads in this phase (`IMPORT_ENABLED_SCOPE`, §16.1). */
  introDetail: (formats: readonly string[] = IMPORT_ENABLED_SCOPE.formats): string =>
    formats.includes('pdf') && formats.some((format) => PHOTO_FORMATS.includes(format))
      ? 'Pruébalo con un Excel, un PDF o una foto'
      : 'Pruébalo con un Excel o un CSV',
  introAction: 'Probar el importador',
  running: 'Hay una importación en curso: la Carga con plantilla estará disponible cuando termine',
  see: 'Ver',
  seeLabel: 'Ver la importación en curso',
} as const;
