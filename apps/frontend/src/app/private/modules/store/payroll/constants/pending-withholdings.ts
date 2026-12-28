/**
 * QUI-1417: paying is the last attempt to record the withholding. Asked in the
 * store and in the organization panel while it is still pending.
 */
export const PENDING_WITHHOLDINGS_CONFIRM = {
  title: 'La retención sigue pendiente',
  message:
    'Al marcarla como pagada se intenta registrar la retención por última vez y quedará en la declaración de este mes. Si ya corregiste el concepto «Salarios y pagos laborales», continúa. Si no, vuelve y corrígelo primero: después tendría que sumarla tu contador a la declaración.',
  confirmText: 'Marcar pagada',
  cancelText: 'Volver',
};
