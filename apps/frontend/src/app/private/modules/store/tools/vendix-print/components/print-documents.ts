import {
  CERTIFICATE_FORMATS,
  PrintAgent,
  PrintPrinter,
  PrintRoute,
  RouteFormat,
  paperKindOf,
} from '../../../../../../shared/services/vendix-print/vendix-print.models';

/** De qué depende dónde sale: un área de cocina, una caja o nada (toda la tienda). */
export type ScopeField = 'kds_id' | 'cash_register_id';

/** Lo que una persona elige junto, con el nombre que le da. */
export interface PrintDocumentKind {
  label: string;
  formats: readonly RouteFormat[];
  scope?: ScopeField;
  hint?: string;
}

export interface PrintDocumentGroup {
  title: string;
  icon: string;
  documents: readonly PrintDocumentKind[];
}

export const PRINT_DOCUMENTS: readonly PrintDocumentGroup[] = [
  {
    title: 'Cocina y caja',
    icon: 'receipt',
    documents: [
      { label: 'Comandas de cocina', formats: ['kitchen_ticket'], scope: 'kds_id' },
      {
        label: 'Cuentas y precuentas',
        formats: ['bill'],
        scope: 'cash_register_id',
        hint: 'Si ningún equipo las elige ni imprime todo, salen con los tickets.',
      },
      {
        label: 'Tickets y facturas',
        formats: ['pos_sale_ticket', 'pos_electronic_invoice'],
        scope: 'cash_register_id',
      },
      { label: 'Cierres de caja', formats: ['cash_session_close'], scope: 'cash_register_id' },
      {
        label: 'Reservas y plan separé',
        formats: ['reservation'],
        hint: 'Si ningún equipo las elige ni imprime todo, salen con los tickets.',
      },
    ],
  },
  {
    title: 'Domicilios y despacho',
    icon: 'truck',
    documents: [
      { label: 'Tiquetes de despacho', formats: ['dispatch_ticket'] },
      { label: 'Remisiones', formats: ['dispatch_note'] },
      { label: 'Guías de ruta', formats: ['dispatch_route'] },
    ],
  },
  {
    title: 'Hojas carta',
    icon: 'file-text',
    documents: [
      { label: 'Cotizaciones', formats: ['quotation'] },
      { label: 'Órdenes de compra', formats: ['purchase_order'] },
      { label: 'Facturas electrónicas en carta', formats: ['fiscal_electronic_invoice'] },
      { label: 'Certificados de retención', formats: CERTIFICATE_FORMATS },
    ],
  },
];

/** Las impresoras de una regla: la principal y las que sacan copia. */
export const printersOfRoute = (route: PrintRoute): number[] => [
  route.printer_id,
  ...route.copy_printer_ids,
];

/** Las reglas que salen por alguna impresora de ese equipo. */
export const routesOfAgent = (agent: PrintAgent, routes: PrintRoute[]): PrintRoute[] => {
  const mine = new Set(agent.printers.map((p) => p.id));
  return routes.filter((route) => printersOfRoute(route).some((id) => mine.has(id)));
};

/** La impresora de «Todo» para ese papel: la elegida o la primera que sirva. Igual que en el servidor. */
export function generalPrinter(agent: PrintAgent, paper: 'roll' | 'sheet'): PrintPrinter | undefined {
  const fits = agent.printers.filter(
    (p) => p.is_active && paperKindOf(p.paper_width_mm) === paper,
  );
  const chosen = paper === 'sheet' ? agent.sheet_printer_id : agent.roll_printer_id;
  return fits.find((p) => p.id === chosen) ?? fits[0];
}
