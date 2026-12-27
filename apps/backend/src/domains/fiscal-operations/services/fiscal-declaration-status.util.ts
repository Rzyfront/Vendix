import { tax_declaration_status_enum } from '@prisma/client';

/** Aprobada o presentada: sus valores ya no se recalculan. */
export const LOCKED_DECLARATION_STATUSES: tax_declaration_status_enum[] = [
  'approved',
  'submitted',
  'accepted',
  'paid',
];
