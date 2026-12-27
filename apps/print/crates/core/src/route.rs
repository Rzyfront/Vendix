//! Por dónde sale una hoja en una impresora instalada en Windows: por su
//! controlador o directo, en el idioma de las térmicas.
//!
//! WebView2 no avisa cuando el controlador cambia el papel pedido por el suyo:
//! contesta que imprimió y **centra** la hoja en ese papel. En un rollo de 80 × 297
//! son varios centímetros en blanco antes del logo. Por eso se pregunta antes de
//! imprimir qué papel aceptaría, y se decide una sola vez.

use crate::layout::{DriverPage, matches_paper};

/// Papel de más que se tolera al final. Por encima se busca otro camino.
const SPARE_MM: f64 = 5.0;
/// Diferencia que es solo redondeo del controlador.
const ROUNDING_MM: f64 = 1.0;

/// Lo que la persona eligió en «Cómo imprime».
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Way {
    #[default]
    Auto,
    Driver,
    Direct,
}

/// Alto de la hoja ya medida.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Height {
    /// Lo que ocupa el contenido.
    pub content_mm: f64,
    /// Lo que se le pide al controlador: nunca más baja que ancha.
    pub page_mm: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Route {
    /// Por el controlador, con la página a la medida.
    Fitted,
    /// Por el controlador, con su papel de siempre y una página de ese mismo alto:
    /// WebView2 no tiene nada que centrar y empieza arriba.
    DriverSheet(f64),
    /// Sin controlador.
    Direct,
}

/// `escpos`: la impresora entiende ese idioma y su controlador lo deja pasar.
/// `usual` es el papel que tiene puesto el controlador; `accepted`, el que devuelve al
/// pedirle esa página, que puede ser un tercero.
pub fn choose(
    way: Way,
    escpos: bool,
    height: Height,
    paper_mm: u32,
    usual: Option<DriverPage>,
    accepted: Option<DriverPage>,
) -> Route {
    if way == Way::Direct {
        return Route::Direct;
    }
    let may_go_direct = way == Way::Auto && escpos;
    let Some(a) = accepted else {
        // Sin respuesta puede usar su papel sin avisar: solo se confía en él si no hay otra vía.
        return if may_go_direct { Route::Direct } else { Route::Fitted };
    };
    // Algunos redondean la medida hacia arriba: alcanza y casi no sobra.
    let extra = a.paper_height_mm - height.page_mm;
    let fits = matches_paper(a, paper_mm) && (-ROUNDING_MM..=SPARE_MM).contains(&extra);
    if may_go_direct && !(fits && a.paper_height_mm - height.content_mm <= SPARE_MM) {
        return Route::Direct;
    }
    // Una láser con carta o A4 sigue igual que antes.
    match own_roll_mm(usual, paper_mm).filter(|_| !fits) {
        Some(sheet) => Route::DriverSheet(sheet),
        None => Route::Fitted,
    }
}

/// Alto del papel que tiene puesto el controlador, si es de ese rollo. Con una página de
/// ese alto WebView2 no centra la hoja.
pub fn own_roll_mm(usual: Option<DriverPage>, paper_mm: u32) -> Option<f64> {
    usual.filter(|u| matches_paper(*u, paper_mm)).map(|u| u.paper_height_mm)
}

/// Familias de impresoras de tickets que entienden ESC/POS con imágenes. Solo las
/// conocidas: a una láser o a una de etiquetas los puntos le saldrían como letras.
const ESCPOS: [&str; 13] = [
    "TM-T",
    "TM-M",
    "SRP-3",
    "CT-S",
    "RPT",
    "POS-80",
    "POS80",
    "POS-58",
    "POS58",
    "XP-80",
    "XP-58",
    "80MM SERIES",
    "58MM SERIES",
];

fn known(name: &str) -> bool {
    let name = name.to_uppercase();
    ESCPOS.iter().any(|family| {
        name.match_indices(family).any(|(at, _)| {
            let before = name[..at].chars().next_back();
            let after = name[at + family.len()..].chars().next();
            // «XP-800» es una Epson de tinta, no una «XP-80».
            let whole = !family.ends_with(['0', '8']) || !after.is_some_and(|c| c.is_ascii_digit());
            whole && !before.is_some_and(char::is_alphanumeric)
        })
    })
}

/// «Generic / Text Only» de Windows, también en español: no dice qué impresora es.
fn generic(driver: &str) -> bool {
    let maker = driver.split_once('/').map(|(maker, _)| maker.trim().to_uppercase());
    maker.is_some_and(|m| ["GENERIC", "GENÉRICO", "GENÉRICA"].contains(&m.as_str()))
}

/// El controlador lo dice casi siempre. El nombre lo pone la persona, así que solo
/// cuenta si el controlador es genérico y el papel es de rollo: una Star puede
/// llamarse «POS-80».
pub fn speaks_escpos(driver: &str, name: &str, paper_mm: u32, page: Option<DriverPage>) -> bool {
    known(driver) || (generic(driver) && known(name) && page.is_some_and(|p| matches_paper(p, paper_mm)))
}

/// Para el reporte: qué vía se usó y por qué.
pub fn explain(route: Route, way: Way, width_mm: f64, height: Height, accepted: Option<DriverPage>) -> String {
    let via = match (route, way) {
        (Route::Direct, Way::Direct) => return "Vía: directo, sin controlador, elegido a mano".into(),
        (Route::Direct, _) => "directo, sin controlador, elegido por la app",
        (_, Way::Driver) => "con su controlador, elegido a mano",
        _ => "con su controlador",
    };
    let took = accepted.map_or("no informó qué papel usaría".into(), |a| {
        format!("aceptó {:.0} × {:.0} mm", a.paper_width_mm, a.paper_height_mm)
    });
    format!(
        "Vía: {via}. La hoja mide {width_mm:.0} × {:.0} mm; el controlador {took}",
        height.content_mm
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(width: f64, height: f64) -> Option<DriverPage> {
        Some(DriverPage {
            paper_width_mm: width,
            paper_height_mm: height,
            printable_width_mm: width.min(72.0),
            left_offset_mm: 0.0,
        })
    }

    /// Con el mismo papel puesto que devuelto.
    fn choose(way: Way, escpos: bool, height: Height, paper_mm: u32, sheet: Option<DriverPage>) -> Route {
        super::choose(way, escpos, height, paper_mm, sheet, sheet)
    }

    fn tall(mm: f64) -> Height {
        Height {
            content_mm: mm,
            page_mm: mm.max(81.0),
        }
    }

    #[test]
    fn a_driver_that_keeps_its_long_sheet_is_skipped_when_the_printer_speaks_escpos() {
        // La Epson TM-T88V de la foto: se piden 150 mm y se queda en 297.
        let kept = page(80.0, 297.0);
        assert_eq!(choose(Way::Auto, true, tall(150.0), 80, kept), Route::Direct);
        // Y con un tiquete más largo que su hoja, que saldría partido.
        assert_eq!(choose(Way::Auto, true, tall(400.0), 80, kept), Route::Direct);
        assert_eq!(
            choose(Way::Auto, true, tall(150.0), 58, page(58.0, 297.0)),
            Route::Direct
        );
    }

    #[test]
    fn a_driver_that_takes_the_size_stays() {
        for escpos in [true, false] {
            assert_eq!(
                choose(Way::Auto, escpos, tall(150.0), 80, page(80.0, 150.2)),
                Route::Fitted
            );
        }
    }

    #[test]
    fn a_driver_that_rounds_the_size_up_does_not_get_its_long_sheet() {
        let usual = page(80.0, 297.0);
        for (asked, took) in [(150.0, 152.0), (400.0, 402.0)] {
            for (way, escpos) in [(Way::Auto, true), (Way::Auto, false), (Way::Driver, true)] {
                let route = super::choose(way, escpos, tall(asked), 80, usual, page(80.0, took));
                assert_eq!(route, Route::Fitted, "{asked} {way:?} {escpos}");
            }
        }
        // Si sobra más o no alcanza, ya no es redondeo.
        for took in [156.0, 148.0] {
            let route = |escpos| super::choose(Way::Auto, escpos, tall(150.0), 80, usual, page(80.0, took));
            assert_eq!(route(false), Route::DriverSheet(297.0));
            assert_eq!(route(true), Route::Direct);
        }
        // Una carta de alto parecido no es el rollo pedido.
        let letter = page(215.9, 279.4);
        assert_eq!(
            super::choose(Way::Auto, true, tall(276.0), 80, usual, letter),
            Route::Direct
        );
    }

    #[test]
    fn a_silent_driver_is_skipped_when_the_printer_speaks_escpos() {
        assert_eq!(choose(Way::Auto, true, tall(150.0), 80, None), Route::Direct);
        assert_eq!(choose(Way::Driver, true, tall(150.0), 80, None), Route::Fitted);
    }

    #[test]
    fn only_a_roll_lends_its_height() {
        assert_eq!(own_roll_mm(page(80.0, 297.0), 80), Some(297.0));
        assert_eq!(own_roll_mm(page(215.9, 279.4), 80), None);
        assert_eq!(own_roll_mm(None, 80), None);
    }

    #[test]
    fn a_very_short_sheet_does_not_leave_paper_at_the_end() {
        assert_eq!(choose(Way::Auto, true, tall(40.0), 80, page(80.0, 81.0)), Route::Direct);
        assert_eq!(
            choose(Way::Auto, false, tall(40.0), 80, page(80.0, 81.0)),
            Route::Fitted
        );
    }

    #[test]
    fn what_the_person_chose_wins() {
        let kept = page(80.0, 297.0);
        assert_eq!(
            choose(Way::Driver, true, tall(150.0), 80, kept),
            Route::DriverSheet(297.0)
        );
        assert_eq!(
            choose(Way::Driver, true, tall(40.0), 80, page(80.0, 81.0)),
            Route::Fitted
        );
        assert_eq!(
            choose(Way::Direct, false, tall(150.0), 80, page(80.0, 150.0)),
            Route::Direct
        );
    }

    #[test]
    fn an_unknown_roll_printer_starts_at_the_top_through_its_driver() {
        assert_eq!(
            choose(Way::Auto, false, tall(150.0), 80, page(72.0, 3276.0)),
            Route::DriverSheet(3276.0)
        );
        // Al rechazar la medida, algunos vuelven a carta y no al rollo que tienen puesto.
        let (roll, letter) = (page(76.2, 127.0), page(215.9, 279.4));
        assert_eq!(
            super::choose(Way::Auto, false, tall(150.0), 80, roll, letter),
            Route::DriverSheet(127.0)
        );
    }

    #[test]
    fn letter_and_silent_drivers_do_not_change() {
        for sheet in [page(215.9, 279.4), page(210.0, 297.0), None] {
            assert_eq!(choose(Way::Auto, false, tall(150.0), 80, sheet), Route::Fitted);
            assert_eq!(choose(Way::Driver, false, tall(150.0), 80, sheet), Route::Fitted);
        }
    }

    #[test]
    fn only_known_receipt_printers_get_raw_dots() {
        let roll = page(80.0, 297.0);
        for driver in [
            "EPSON TM-T88V Receipt5",
            "EPSON TM-T20III Receipt",
            "EPSON TM-m30II Receipt",
            "BIXOLON SRP-350III",
            "CITIZEN CT-S310II",
            "POS-80C",
            "XP-80C",
            "POS58 Printer",
            "80mm Series Printer",
        ] {
            assert!(speaks_escpos(driver, "Caja", 80, None), "{driver}");
        }
        for driver in [
            "HP LaserJet Pro M404",
            "EPSON XP-800 Series",
            "EPSON L3250 Series",
            "EPSON TM-U220 Receipt",
            "EPSON TM-C3500",
            "Star TSP100 Cutter (TSP143)",
            "ZDesigner ZD220-203dpi ZPL",
            "Microsoft Print To PDF",
            "Generic / Text Only",
        ] {
            assert!(!speaks_escpos(driver, "Caja", 80, roll), "{driver}");
        }
        // El nombre solo cuenta con un controlador genérico y papel de rollo.
        for driver in ["Generic / Text Only", "Genérico / solo texto"] {
            assert!(speaks_escpos(driver, "POS-80", 80, roll), "{driver}");
        }
        for driver in ["Star TSP100 Cutter (TSP143)", "HP LaserJet", "HP Universal / Generic"] {
            assert!(!speaks_escpos(driver, "POS-80", 80, roll), "{driver}");
        }
        assert!(!speaks_escpos("Generic / Text Only", "POS-80", 80, page(215.9, 279.4)));
        assert!(!speaks_escpos("Generic / Text Only", "POS-80", 80, None));
    }

    #[test]
    fn the_report_tells_the_way_and_the_paper() {
        let text = |r, w| explain(r, w, 80.0, tall(150.0), page(80.0, 297.0));
        assert_eq!(
            text(Route::Direct, Way::Auto),
            "Vía: directo, sin controlador, elegido por la app. La hoja mide 80 × 150 mm; el controlador aceptó 80 × 297 mm"
        );
        assert!(text(Route::DriverSheet(297.0), Way::Driver).starts_with("Vía: con su controlador, elegido a mano."));
        assert!(explain(Route::Fitted, Way::Auto, 80.0, tall(150.0), None).ends_with("no informó qué papel usaría"));
    }
}
