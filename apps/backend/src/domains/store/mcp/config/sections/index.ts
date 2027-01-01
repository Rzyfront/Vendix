import type { Seccion } from '../mcp-config.types';
import { caja } from './caja';
import { comercio } from './comercio';
import { conectores } from './conectores';
import { datos } from './datos';
import { equipo } from './equipo';
import { facturacion } from './facturacion';
import { ia } from './ia';
import { industria } from './industria';
import { inventario } from './inventario';
import { legal } from './legal';
import { negocio } from './negocio';
import { notificaciones } from './notificaciones';
import { pagos } from './pagos';
import { plantillas } from './plantillas';
import { seguridad } from './seguridad';
import { ventas } from './ventas';

/** Las 16 de Configuración, en el orden del panel (`settings-catalog.ts`). */
export const SECCIONES: readonly Seccion[] = [
  negocio,
  equipo,
  seguridad,
  notificaciones,
  ventas,
  caja,
  pagos,
  facturacion,
  inventario,
  comercio,
  industria,
  conectores,
  plantillas,
  ia,
  datos,
  legal,
];
