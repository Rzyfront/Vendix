//! Vía «Diseño de Vendix»: HTML con la misma hoja de estilos y las mismas clases
//! que arma el servidor.
//!
//! `assets/*.css` sale de las salidas congeladas del compositor
//! (`apps/backend/src/domains/store/print-formats/services/__tests__/__fixtures__/print-output-parity`):
//! `factory-pos_sale_ticket`, `custom-roll-logo-10mm-small` y `factory-kitchen_ticket`.
//! En la entrega final el HTML llega ya hecho desde el servidor.

use crate::document::{Document, Item};
use crate::layout::PageLayout;
use crate::mono::Mono;
use crate::paper::Roll;
use crate::sheet::Margins;
use std::fmt::Write;

const TICKET_80: &str = include_str!("../../../assets/ticket-80.css");
const TICKET_58: &str = include_str!("../../../assets/ticket-58.css");
/// La letra sale de la plantilla, no del ancho: en 58 mm la comanda usa la misma.
const KITCHEN: &str = include_str!("../../../assets/comanda-80.css");

/// Devuelve el alto del contenido en píxeles CSS (96 por pulgada).
pub const MEASURE_JS: &str = "document.querySelector('.print-container').getBoundingClientRect().height";

/// Ajusta en el WebView una hoja que llega armada desde Vendix al papel real y
/// devuelve su alto, como `MEASURE_JS`. Si es más ancha que el cabezal la reduce
/// completa; nunca la agranda. Todo queda dentro del ancho del cabezal, también los
/// rótulos que van fuera del contenedor («Copia informativa»). `name` es el nombre del trabajo en Windows.
pub fn fit_js(layout: PageLayout, name: &str) -> String {
    let px = |mm: f64| mm / 25.4 * 96.0;
    let name = serde_json::Value::from(name);
    format!(
        r#"(() => {{
  document.title = {name};
  const room = {room:.3}, left = {left:.3};
  const css = document.createElement('style');
  css.textContent = '@page{{size:auto !important;margin:0 !important}}'
    + 'html,body{{display:block !important;margin:0 !important;border:0 !important;max-width:none !important;height:auto !important;min-height:0 !important}}'
    + 'html{{width:auto !important;padding:0 !important}}'
    + 'body{{box-sizing:content-box !important;width:' + room + 'px !important;padding:1.5mm 0 1.5mm ' + left + 'px !important}}';
  document.head.append(css);
  let box = document.querySelector('.print-container');
  if (!box) {{
    box = document.createElement('div');
    box.append(...document.body.childNodes);
    box.style.width = room + 'px';
    document.body.append(box);
  }}
  box.style.setProperty('margin', '0', 'important');
  box.style.setProperty('padding', '0', 'important');
  const need = Math.max(box.offsetWidth, box.scrollWidth);
  const zoom = need > room + 1 ? room / need : 1;
  if (zoom < 1) box.style.zoom = zoom;
  const side = Math.max(0, room - need * zoom) / 2 / zoom;
  box.style.setProperty('margin-left', side + 'px', 'important');
  return document.body.getBoundingClientRect().height;
}})()"#,
        room = px(layout.content_width_mm),
        left = px(layout.left_mm),
    )
}

/// Prepara una hoja carta, media carta o A4: el diseño queda como en la vista previa y
/// solo cambian los bordes, que dependen del papel. El tamaño va en los ajustes de
/// impresión. `name` es el nombre del trabajo en Windows.
pub fn sheet_js(m: Margins, name: &str) -> String {
    let name = serde_json::Value::from(name);
    format!(
        r#"(() => {{
  document.title = {name};
  const css = document.createElement('style');
  css.textContent = '@page{{size:auto !important;margin:{:.2}mm {:.2}mm {:.2}mm {:.2}mm !important}}';
  document.head.append(css);
  return 1;
}})()"#,
        m.top, m.right, m.bottom, m.left,
    )
}

/// Dirección de un archivo del equipo. La carpeta del usuario puede traer espacios
/// y tildes.
pub fn file_url(path: &str) -> String {
    let mut url = String::from("file:///");
    for b in path.replace('\\', "/").bytes() {
        if b.is_ascii_alphanumeric() || b"/:-_.~".contains(&b) {
            url.push(b as char);
        } else {
            write!(url, "%{b:02X}").expect("escribir en memoria");
        }
    }
    url
}

pub fn height_mm(css_px: f64) -> f64 {
    css_px / 96.0 * 25.4
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = u32::from(c[0]) << 16 | u32::from(*c.get(1).unwrap_or(&0)) << 8 | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            let bits = (n >> (18 - 6 * i) & 63) as usize;
            out.push(if i <= c.len() { ABC[bits] as char } else { '=' });
        }
    }
    out
}

fn qr_block(data: &str, caption: &str) -> Result<String, String> {
    let png = base64(&Mono::qr(data, 288)?.to_png()?);
    let mut s = format!(
        r#"<div class="print-section section-qr-fiscal" style="text-align: center; margin-top: 10px;"><img src="data:image/png;base64,{png}" alt="QR" style="width: min(150px, 100%); height: auto; aspect-ratio: 1 / 1; image-rendering: pixelated;" />"#
    );
    if !caption.is_empty() {
        write!(s, r#"<div class="qr-caption">{}</div>"#, esc(caption)).expect("escribir en memoria");
    }
    s.push_str("</div>");
    Ok(s)
}

fn item_cell(i: &Item, note_class: &str) -> String {
    let mut s = esc(i.name);
    if let Some(d) = i.detail {
        write!(s, r#"<br><small class="item-sub item-variants">{}</small>"#, esc(d)).expect("escribir en memoria");
    }
    if let Some(n) = i.note {
        write!(s, r#"<br><small class="{note_class}">Nota: {}</small>"#, esc(n)).expect("escribir en memoria");
    }
    s
}

pub fn render(doc: &Document, roll: Roll, layout: PageLayout, logo_png: &[u8]) -> Result<String, String> {
    let logo = format!(
        r#"<div class="store-logo" style="text-align: center;"><img src="data:image/png;base64,{}" alt="Logo" style="max-height: 53px; max-width: 80px; object-fit: contain;" /></div>"#,
        base64(logo_png)
    );
    let (css, body) = match doc {
        Document::Ticket(t) => {
            let mut s = format!(
                r#"<div class="print-section section-header">{logo}<h1 class="store-name">{}</h1>"#,
                esc(t.store)
            );
            for l in &t.header {
                write!(s, "<div>{}</div>", esc(l)).expect("escribir en memoria");
            }
            write!(
                s,
                r#"</div><div class="print-section section-doc-info"><div class="doc-title-box"><div class="doc-number">{}</div><div class="doc-date">{}</div></div><div class="doc-terminal">{}</div></div><div class="print-section section-customer"><div class="section-label">CLIENTE</div>"#,
                esc(t.number),
                esc(&t.date),
                esc(&t.mark)
            )
            .expect("escribir en memoria");
            for l in &t.customer {
                write!(s, "<div>{}</div>", esc(l)).expect("escribir en memoria");
            }
            s.push_str(r#"</div><div class="print-section section-items"><table class="print-table"><thead><tr><th style="width: 50%; text-align: left;">Descripción</th><th style="width: 15%; text-align: center;">Cant.</th><th style="width: 35%; text-align: right;">Total</th></tr></thead><tbody>"#);
            for i in &t.items {
                write!(
                    s,
                    r#"<tr><td style="text-align: left;">{}</td><td style="text-align: center;">{}</td><td style="text-align: right;">{}</td></tr>"#,
                    item_cell(i, "item-note"),
                    i.qty,
                    esc(i.total)
                )
                .expect("escribir en memoria");
            }
            s.push_str(
                r#"</tbody></table></div><div class="print-section section-totals"><table class="totals-table">"#,
            );
            for (label, value, strong) in &t.totals {
                let extra = if *strong { " grand-total" } else { "" };
                write!(
                    s,
                    r#"<tr><td class="total-label{extra}">{}</td><td class="total-val{extra}">{}</td></tr>"#,
                    esc(label),
                    esc(value)
                )
                .expect("escribir en memoria");
            }
            s.push_str("</table></div>");
            s.push_str(&qr_block(t.qr, t.qr_caption)?);
            s.push_str(r#"<div class="print-section section-footer">"#);
            for l in &t.footer {
                write!(s, "<div>{}</div>", esc(l)).expect("escribir en memoria");
            }
            s.push_str("</div>");
            let css = match roll {
                Roll::Mm80 => TICKET_80,
                Roll::Mm58 => TICKET_58,
            };
            (css, s)
        }
        Document::Kitchen(k) => {
            let mut s = format!(
                r#"<div class="print-section section-header">{logo}<h1 class="store-name">{}</h1><div>{}</div></div><div class="print-section section-table-info">"#,
                esc(k.station),
                esc(&k.mark)
            );
            for (name, value) in &k.fields {
                write!(
                    s,
                    r#"<div class="field-row"><span class="field-label">{}:</span> <span class="field-val">{}</span></div>"#,
                    esc(name),
                    esc(value)
                )
                .expect("escribir en memoria");
            }
            s.push_str(r#"</div><div class="print-section section-items"><table class="print-table"><thead><tr><th style="width: 25%; text-align: center;">Cant.</th><th style="width: 75%; text-align: left;">Plato / Preparación</th></tr></thead><tbody>"#);
            for i in &k.items {
                write!(
                    s,
                    r#"<tr><td style="text-align: center;">{}</td><td style="text-align: left;">{}</td></tr>"#,
                    i.qty,
                    item_cell(i, "item-note item-note--kitchen")
                )
                .expect("escribir en memoria");
            }
            write!(
                s,
                r#"</tbody></table></div><div class="print-section section-notes"><div class="notes-block"><div class="notes-label">Notas</div><div class="notes-body">{}</div></div></div>"#,
                esc(k.notes)
            )
            .expect("escribir en memoria");
            s.push_str(&qr_block(k.qr, "")?);
            (KITCHEN, s)
        }
    };
    // Lo último gana: la página la define la app con el papel real del equipo.
    Ok(format!(
        r#"<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Vendix Print</title><style>{css}
@page {{ margin: 0 !important; }}
html, body {{ margin: 0 !important; padding: 0 !important; }}
.print-container {{ width: {w}mm; max-width: {w}mm; margin: 0 0 0 {l}mm !important; padding: 1.5mm 0 !important; }}
</style></head><body class="print-roll"><div class="print-container is-roll">{body}</div></body></html>"#,
        w = layout.content_width_mm,
        l = layout.left_mm
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{sample_kitchen, sample_ticket};
    use crate::layout::page_layout;

    #[test]
    fn base64_matches_the_standard() {
        assert_eq!(base64(b"M"), "TQ==");
        assert_eq!(base64(b"Ma"), "TWE=");
        assert_eq!(base64(b"Man"), "TWFu");
    }

    #[test]
    fn uses_the_real_paper_and_keeps_accents() {
        let html = render(
            &sample_ticket("Prueba <1>".into(), "hoy".into()),
            Roll::Mm58,
            page_layout(Roll::Mm58, None),
            b"png",
        )
        .unwrap();
        assert!(html.contains("width: 48mm; max-width: 48mm; margin: 0 0 0 5mm"));
        assert!(html.contains("El Ñandú") && html.contains("Prueba &lt;1&gt;"));
        assert!(html.contains("data:image/png;base64,"));
    }

    #[test]
    fn kitchen_ticket_has_station_and_notes() {
        let html = render(
            &sample_kitchen("m".into(), "hoy".into()),
            Roll::Mm80,
            page_layout(Roll::Mm80, None),
            b"png",
        )
        .unwrap();
        assert!(html.contains("COCINA CALIENTE") && html.contains("item-note--kitchen"));
    }

    #[test]
    fn narrow_kitchen_ticket_keeps_the_big_letters() {
        let html = render(
            &sample_kitchen("m".into(), "hoy".into()),
            Roll::Mm58,
            page_layout(Roll::Mm58, None),
            b"png",
        )
        .unwrap();
        assert!(html.contains("font-size: 11pt;") && html.contains("width: 48mm; max-width: 48mm;"));
    }

    #[test]
    fn a_name_cannot_break_the_script() {
        let js = fit_js(page_layout(Roll::Mm80, None), "Mesa \"4\" \\");
        assert!(js.contains(r#"document.title = "Mesa \"4\" \\";"#));
        assert!(js.contains("room = 272.126, left = 15.118;"));
        // El cuerpo mide lo que imprime el cabezal, no lo que mide el papel.
        assert!(js.contains("width:' + room + 'px !important;padding:1.5mm 0 1.5mm ' + left + 'px"));
        assert!(js.contains("'@page{size:auto !important;margin:0 !important}'"));
    }

    #[test]
    fn user_folders_with_spaces_and_accents_open() {
        assert_eq!(
            file_url(r"C:\Users\Peña #1\hoja.html"),
            "file:///C:/Users/Pe%C3%B1a%20%231/hoja.html"
        );
    }

    #[test]
    fn css_pixels_to_paper() {
        assert!((height_mm(96.0) - 25.4).abs() < f64::EPSILON);
    }
}
