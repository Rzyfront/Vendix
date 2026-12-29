//! El único que imprime: un hilo que hace una hoja a la vez.
//!
//! La hoja recorre lo mismo que en Windows cuando va sin controlador: el HTML de
//! Vendix se ajusta al rollo, se vuelve PDF, el PDF se dibuja a los puntos del
//! cabezal y sale como imagen ESC/POS.

use crate::settings::Printer;
use crate::{Android, Shared, cable, lock};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use vendix_print_core::api::{Outcome, Sheet};
use vendix_print_core::document::sample_ticket;
use vendix_print_core::job::Fault;
use vendix_print_core::layout::{PageLayout, direct_layout, head};
use vendix_print_core::link::Msg;
use vendix_print_core::mono::Mono;
use vendix_print_core::paper::{Dpi, Head};
use vendix_print_core::{escpos, html, net};

const LOGO: &[u8] = include_bytes!("../../../print/assets/logo-prueba.png");
/// Si pasó más desde que Vendix dio permiso, el equipo estuvo suspendido y la hoja ya
/// no se espera: avisa en vez de salir por sorpresa.
const STALE: Duration = Duration::from_secs(150);
const MAX_COPIES: u32 = 20;
/// Cómo termina `core` cada hoja.
const CUT: [u8; 4] = [0x1D, b'V', 66, 0];

pub enum Order {
    Sheet(Sheet, SystemTime),
    /// Tiquete de ejemplo en esa impresora.
    Test(String),
}

pub fn run(rx: &Receiver<Order>, shared: &Arc<Mutex<Shared>>, android: &Arc<dyn Android>, link: &Sender<Msg>) {
    for order in rx {
        match order {
            Order::Sheet(sheet, allowed_at) => {
                let printer = lock(shared).settings.printer(&sheet.printer_key).cloned();
                let outcome = put(&**android, shared, &sheet, allowed_at, printer.as_ref())
                    .map_or_else(Outcome::from, |()| Outcome::Impreso);
                if let Outcome::Fallo(why) | Outcome::Duda(why) = &outcome {
                    let name = printer.map_or(sheet.printer_key, |p| p.name);
                    let _ = android.alert(format!("{} · {name}", sheet.title), why.clone());
                }
                let _ = link.send(Msg::Done(sheet.claim_id, outcome));
            }
            Order::Test(key) => {
                let result = test(&**android, shared, &key);
                let mut s = lock(shared);
                s.testing = false;
                match result {
                    Ok(()) => s.say(false, "Prueba enviada. Mira el papel."),
                    Err(fault) => s.say(true, fault.text),
                }
                drop(s);
                let _ = android.changed();
            }
        }
    }
}

fn put(
    android: &dyn Android,
    shared: &Mutex<Shared>,
    s: &Sheet,
    allowed_at: SystemTime,
    printer: Option<&Printer>,
) -> Result<(), Fault> {
    // Un reloj que retrocede no cuenta como espera.
    if allowed_at.elapsed().is_ok_and(|t| t > STALE) {
        return Err("El equipo estuvo suspendido antes de imprimir.".into());
    }
    if s.page.is_some() {
        return Err("Vendix Print para Android solo imprime en rollo. Las hojas necesitan Windows.".into());
    }
    let printer = printer.ok_or("Esa impresora ya no está agregada en este equipo.")?;
    let head = head(
        s.paper_width_mm,
        printer.dpi.or_else(|| s.dpi.and_then(Dpi::of)),
        0,
        None,
    );
    let layout = direct_layout(s.paper_width_mm, head);
    let image = draw(
        android,
        s.html.clone(),
        html::fit_js(layout, &s.document()),
        layout,
        head,
    )?;
    let copies = s.copies.clamp(1, MAX_COPIES) as usize;
    deliver(
        android,
        shared,
        printer,
        sheet(&image, head, s.paper_width_mm).repeat(copies),
    )
}

fn test(android: &dyn Android, shared: &Arc<Mutex<Shared>>, key: &str) -> Result<(), Fault> {
    let (printer, number, dpi) = {
        let mut s = lock(shared);
        s.settings.last_number += 1;
        s.save();
        let printer = s.settings.printer(key).cloned().ok_or("Esa impresora ya no está.")?;
        (printer, s.settings.last_number, s.dpi(key))
    };
    let paper = printer.roll.paper_mm();
    let head = head(paper, dpi, 0, None);
    let layout = direct_layout(paper, head);
    let mark = format!("Prueba {number} · {paper} mm · {} dpi", head.dpi.number());
    let date = android.now().map_err(String::from)?;
    let page = html::render(&sample_ticket(mark, date), printer.roll, layout, LOGO)?;
    let image = draw(android, page, html::MEASURE_JS.into(), layout, head)?;
    deliver(android, shared, &printer, sheet(&image, head, paper))
}

/// El HTML ya en puntos, a todo el ancho del papel.
fn draw(android: &dyn Android, html: String, script: String, layout: PageLayout, head: Head) -> Result<Mono, String> {
    let px = android.load(html, script)?;
    // Las mismas holguras que en Windows: que el redondeo no abra otra página ni quede
    // más baja que ancha.
    let width_mm = layout.page_width_mm;
    let height_mm = (html::height_mm(px) + 2.0).max(width_mm + 1.0);
    let mils = |mm: f64| (mm / 25.4 * 1000.0).round() as u32;
    let dots = |mm: f64| (mm * head.dpi.per_mm()).round() as u32;
    let pages = android.draw(mils(width_mm), mils(height_mm), head.paper_dots(), dots(height_mm))?;
    let mut all: Option<Mono> = None;
    for png in pages {
        let page = Mono::from_png(&png)?;
        match &mut all {
            Some(a) => a.append(&page),
            None => all = Some(page),
        }
    }
    all.map(Mono::trim_bottom)
        .ok_or_else(|| "El documento quedó vacío".into())
}

/// Las de 58 mm casi nunca cortan, y sin cortador se saltan también el avance que trae el
/// corte: el final quedaría dentro de la impresora.
fn sheet(image: &Mono, head: Head, paper_mm: u32) -> Vec<u8> {
    let mut out = escpos::render_image(image, head);
    if paper_mm <= 58 {
        let cut = out.split_off(out.len() - CUT.len());
        debug_assert_eq!(cut, CUT);
        out.extend([0x1B, b'd', 3]);
        out.extend(cut);
    }
    out
}

/// Si el envío anterior se cortó (se acabó el papel, se cerró la app), la impresora sigue
/// esperando el resto de una franja de imagen y tomaría por imagen el comienzo de esta hoja
/// y por letras lo demás. Una franja entera en blanco la completa; lo que sobre son ceros,
/// que no imprimen nada.
pub fn deliver(
    android: &dyn Android,
    shared: &Mutex<Shared>,
    printer: &Printer,
    mut bytes: Vec<u8>,
) -> Result<(), Fault> {
    // Se anota antes de enviar, por si la app se cierra a mitad.
    let before = lock(shared).set_halfway(&printer.key, true);
    if before {
        let widest = Head::full(80, Dpi::D203).dots / 8;
        bytes.splice(..0, vec![0; (widest * escpos::BAND) as usize]);
    }
    let result = match printer.address() {
        Some(a) => net::send(*a.ip(), a.port(), &bytes).map(|_| false),
        None => cable::send(android, &printer.key, &bytes),
    };
    let after = match &result {
        Ok(stuck) => *stuck,
        // Si no se alcanzó a enviar nada, sigue como estaba.
        Err(fault) => fault.doubtful || before,
    };
    lock(shared).set_halfway(&printer.key, after);
    result.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn narrow_paper_comes_out_before_the_cut() {
        let feed = [0x1B, b'd', 3];
        let end = |paper| sheet(&Mono::blank(8, 8), head(paper, None, 0, None), paper);
        assert!(end(58).ends_with(&[&feed[..], &CUT[..]].concat()));
        let wide = end(80);
        assert!(wide.ends_with(&CUT) && !wide.ends_with(&[&feed[..], &CUT[..]].concat()));
    }
}
