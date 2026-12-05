import { Injectable } from '@angular/core';

@Injectable({
  providedIn: 'root',
})
export class ReportExportService {
  /**
   * Download a report blob (an XLSX or PDF buffer produced by the backend) as a file.
   * The store-local date suffix is already baked into `filename` upstream;
   * this only appends the extension and triggers the browser download.
   */
  downloadBlob(blob: Blob, filename: string, extension: 'xlsx' | 'pdf' = 'xlsx'): void {
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filename}.${extension}`;
    a.click();
    window.URL.revokeObjectURL(url);
  }
}
