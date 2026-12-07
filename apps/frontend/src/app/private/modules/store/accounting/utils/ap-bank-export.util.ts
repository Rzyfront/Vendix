import { ApBankExportResult } from '../interfaces/cartera.interface';

/** QUI-1113 — descarga el CSV del archivo bancario generado por el backend. */
export function downloadBankExport(result: ApBankExportResult): void {
  // BOM para que Excel abra bien tildes y eñes.
  const blob = new Blob(['﻿' + result.content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = result.filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** Resumen para el usuario: cuántos pagos, por cuánto y cómo cruzarlos. */
export function bankExportSummary(result: ApBankExportResult, format: (value: number) => string): string {
  return (
    `Archivo con ${result.count} pago(s) por ${format(result.total_amount)} (lote ${result.batch_reference}). ` +
    'Al registrar cada pago, copia la referencia de su fila en «Referencia bancaria».'
  );
}
