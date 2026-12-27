/**
 * Fits a sheet composed for letter/A4 (`.container`, `.vx-cards`, `.vx-flex-row`)
 * on a ticket roll. No media query: Vendix Print measures the sheet on a screen
 * before printing it. Black on white, because a thermal head has no greys.
 */
export const ROLL_SHEET_STYLES = `
    .container { font-size: 11px; }
    .container * { color: #000 !important; }
    .container h1 { font-size: 15px !important; }
    .container h2 { font-size: 13px !important; }
    .container [style*="padding: 16px"], .container [style*="padding: 14px"] { padding: 6px !important; }
    .container [style*="margin-bottom: 24px"] { margin-bottom: 10px !important; }
    .container th, .container td { padding: 3px 2px !important; font-size: 10px !important; }
    .container [style*="Courier"] { font-size: 10px !important; }
    .container .vx-flex-row { gap: 2px 6px; }
    .container .vx-flex-row > * { flex-basis: 100%; text-align: left !important; }
    .container .vx-cards { gap: 6px; }
    .container .vx-cards > * { flex-basis: 100%; }
    .container .vx-totals { max-width: 100%; }
`;
