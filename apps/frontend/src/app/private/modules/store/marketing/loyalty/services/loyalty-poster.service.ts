import { Injectable, inject } from '@angular/core';

import { resolvePrintGeometry } from '../../../../../../core/lib/print-geometry';
import { DocumentPrintService } from '../../../../../../shared/services/print';
import type { LoyaltyDesign } from './loyalty.service';

export type LoyaltyPosterSize = 'a4' | 'half_letter';

export interface LoyaltyPoster {
  store_name: string;
  logo_url: string | null;
  design: LoyaltyDesign;
  stamps_required: number;
  reward: string;
  qr: { url: string; image: string };
}

/** Paper height and size of each piece, in mm and pt. */
const SHEETS = {
  a4: { height: 297, qr: 95, logo: 28, title: 32, text: 16, gap: 9 },
  half_letter: { height: 140, qr: 66, logo: 16, title: 22, text: 12, gap: 4 },
} as const;
/** Room for the rounding of the browser: without it a blank page may come out. */
const SLACK = 0.5;

const escape = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

/** The sheet for the counter. The QR goes in black on white: with colors some phones miss it. */
@Injectable({ providedIn: 'root' })
export class LoyaltyPosterService {
  private readonly printer = inject(DocumentPrintService);

  print(poster: LoyaltyPoster, size: LoyaltyPosterSize): Promise<void> {
    return this.printer.printHtmlDocument(this.html(poster, size));
  }

  html(poster: LoyaltyPoster, size: LoyaltyPosterSize): string {
    const { height, qr, logo, title, text, gap } = SHEETS[size];
    const { page_size, margins } = resolvePrintGeometry({ format: size });
    const wide = size === 'half_letter';
    const { bg_color, fg_color, card_title } = poster.design;
    const image = poster.logo_url
      ? `<img class="logo" src="${escape(poster.logo_url)}" alt="" />`
      : '';
    return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8" />
    <title>QR de fidelidad</title>
    <style>
      @page { size: ${page_size}; margin: ${margins.top}mm ${margins.right}mm ${margins.bottom}mm ${margins.left}mm; }
      * { box-sizing: border-box; }
      html, body { margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      body { font-family: Arial, Helvetica, sans-serif; }
      .sheet {
        display: flex; flex-direction: ${wide ? 'row' : 'column'}; align-items: center;
        justify-content: center; gap: ${gap * 2}mm; overflow: hidden; padding: ${gap}mm;
        height: ${height - margins.top - margins.bottom - SLACK}mm; border-radius: 6mm;
        background: ${escape(bg_color)}; color: ${escape(fg_color)}; text-align: center;
      }
      .words { display: flex; flex-direction: column; align-items: center; gap: ${gap}mm; min-width: 0; ${wide ? 'flex: 1;' : ''} }
      .logo { max-width: ${logo * 2}mm; height: ${logo}mm; object-fit: contain; background: #fff; border-radius: 3mm; padding: 1.5mm; }
      p, h1 { margin: 0; overflow-wrap: anywhere; }
      h1 { font-size: ${title}pt; line-height: 1.15; }
      p { font-size: ${text}pt; line-height: 1.3; }
      .qr { flex: none; padding: 5mm; border-radius: 4mm; background: #fff; color: #000; }
      .qr img { display: block; width: ${qr}mm; height: ${qr}mm; margin: 0 auto; }
      .qr p { margin-top: 2mm; max-width: ${qr}mm; font-size: 8pt; }
    </style>
  </head>
  <body>
    <main class="sheet">
      <div class="words">
        ${image}
        <p>${escape([poster.store_name, card_title].filter(Boolean).join(' · '))}</p>
        <h1>Completa ${poster.stamps_required} sellos y gana: ${escape(poster.reward)}</h1>
        <p>Escanea el código y pide tu tarjeta</p>
      </div>
      <div class="qr">
        <img src="${escape(poster.qr.image)}" alt="Código QR de fidelidad" />
        <p>${escape(poster.qr.url.replace(/^https?:\/\//, ''))}</p>
      </div>
    </main>
  </body>
</html>`;
  }
}
