/** Historia del traslado, de lo más antiguo a lo más nuevo (QUI-1452). */
export const TRANSFER_HISTORY_INCLUDE = {
  dispatcher: { select: { id: true, first_name: true, last_name: true } },
  stock_transfer_events: {
    orderBy: { id: 'asc' as const },
    include: {
      created_by: { select: { id: true, first_name: true, last_name: true } },
      dispatch_note: { select: { id: true, dispatch_number: true } },
    },
  },
} as const;
