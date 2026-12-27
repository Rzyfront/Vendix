//! Tamaño de página para la vía «Diseño de Vendix».

use crate::paper::{Dpi, Head, Roll, printable_mm};
use serde::{Deserialize, Serialize};

/// Lo que el controlador de Windows dice de su papel.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct DriverPage {
    pub paper_width_mm: f64,
    pub paper_height_mm: f64,
    pub printable_width_mm: f64,
    pub left_offset_mm: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PageLayout {
    pub page_width_mm: f64,
    pub content_width_mm: f64,
    pub left_mm: f64,
}

/// Muchos controladores llaman «80 mm» a un papel que en realidad declaran de
/// 72 mm. Si se les manda una página de 80, cortan la derecha. Por eso manda el
/// papel del controlador cuando parece un rollo; si dice carta o A4 (sin
/// configurar), se usa la medida del rollo elegido en la app.
pub fn page_layout(roll: Roll, driver: Option<DriverPage>) -> PageLayout {
    paper_layout(roll.paper_mm(), driver)
}

/// Lo mismo para el papel en milímetros que manda Vendix.
pub fn paper_layout(paper_mm: u32, driver: Option<DriverPage>) -> PageLayout {
    let printable = f64::from(printable_mm(paper_mm));
    let paper = f64::from(paper_mm);
    if let Some(d) = driver.filter(|d| matches_paper(*d, paper_mm)) {
        let content = printable.min(d.printable_width_mm);
        return PageLayout {
            page_width_mm: d.paper_width_mm,
            content_width_mm: content,
            left_mm: d.left_offset_mm + (d.printable_width_mm - content) / 2.0,
        };
    }
    PageLayout {
        page_width_mm: paper,
        content_width_mm: printable,
        left_mm: (paper - printable) / 2.0,
    }
}

/// El cabezal de la impresora. `chosen` es lo que eligió la persona y manda siempre;
/// si no eligió, cuenta lo que diga el controlador (`dpi` es su `LOGPIXELSX`) y, si no
/// dice nada útil, 203. El ancho del controlador solo sirve si es de ese mismo rollo.
pub fn head(paper_mm: u32, chosen: Option<Dpi>, dpi: u32, driver: Option<DriverPage>) -> Head {
    let told = Dpi::of(dpi);
    let head = Head::full(paper_mm, chosen.or(told).unwrap_or_default());
    match driver.filter(|d| told == Some(head.dpi) && matches_paper(*d, paper_mm)) {
        Some(d) => head.at_most((d.printable_width_mm / 25.4 * f64::from(dpi)).round()),
        None => head,
    }
}

/// Página para mandar directo: el papel completo, con el contenido dentro del cabezal.
pub fn direct_layout(paper_mm: u32, head: Head) -> PageLayout {
    let paper = f64::from(paper_mm);
    let content = f64::from(printable_mm(paper_mm)).min(head.width_mm());
    PageLayout {
        page_width_mm: paper,
        content_width_mm: content,
        left_mm: (paper - content) / 2.0,
    }
}

pub(crate) fn matches_paper(d: DriverPage, paper_mm: u32) -> bool {
    let printable = f64::from(printable_mm(paper_mm));
    d.paper_width_mm >= printable - 8.0 && d.paper_width_mm <= f64::from(paper_mm) + 4.0 && d.printable_width_mm > 30.0
}

/// El controlador puede aceptar el pedido y usar otro papel sin decirlo: sale
/// papel de más o el contenido corrido. Se avisa cuando no parece el rollo.
pub fn paper_warning(driver: DriverPage, paper_mm: u32) -> Option<String> {
    (!matches_paper(driver, paper_mm)).then(|| {
        format!(
            "El controlador tiene papel de {:.0} mm y aquí es de {paper_mm} mm: cámbialo en Windows, en las preferencias de la impresora.",
            driver.paper_width_mm
        )
    })
}

/// Rollo que declara el controlador, para proponerlo al vincular.
pub fn roll_of(driver: Option<DriverPage>) -> Roll {
    match driver {
        Some(d) if (40.0..66.0).contains(&d.paper_width_mm) => Roll::Mm58,
        _ => Roll::Mm80,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn driver(paper: f64, printable: f64, left: f64) -> Option<DriverPage> {
        Some(DriverPage {
            paper_width_mm: paper,
            paper_height_mm: 297.0,
            printable_width_mm: printable,
            left_offset_mm: left,
        })
    }

    #[test]
    fn without_driver_the_roll_is_centered() {
        let l = page_layout(Roll::Mm80, None);
        assert_eq!((l.page_width_mm, l.content_width_mm, l.left_mm), (80.0, 72.0, 4.0));
        let l = page_layout(Roll::Mm58, None);
        assert_eq!((l.page_width_mm, l.content_width_mm, l.left_mm), (58.0, 48.0, 5.0));
    }

    #[test]
    fn driver_that_calls_72_mm_an_80_mm_roll_is_not_cut() {
        let l = page_layout(Roll::Mm80, driver(72.0, 72.0, 0.0));
        assert_eq!((l.page_width_mm, l.content_width_mm, l.left_mm), (72.0, 72.0, 0.0));
    }

    #[test]
    fn narrow_print_head_shrinks_the_content() {
        let l = page_layout(Roll::Mm80, driver(80.0, 64.0, 8.0));
        assert_eq!((l.content_width_mm, l.left_mm), (64.0, 8.0));
    }

    #[test]
    fn the_head_comes_from_the_driver_unless_someone_chose() {
        // La TM-T88V: 512 puntos a 180 dpi son 72,2 mm.
        let epson = driver(80.0, 72.2, 3.9);
        assert_eq!(head(80, None, 180, epson), Head::full(80, Dpi::D180));
        assert_eq!(head(58, None, 180, driver(58.0, 50.8, 3.6)).dots, 360);
        // Sin tocar nada, las de 203 siguen igual.
        assert_eq!(head(80, None, 203, driver(80.0, 72.0, 4.0)), Head::full(80, Dpi::D203));
        // De red, o con un controlador que no dice nada útil.
        for (dpi, page) in [
            (0, None),
            (600, driver(80.0, 72.0, 4.0)),
            (96, driver(215.9, 203.0, 6.0)),
        ] {
            assert_eq!(head(80, None, dpi, page), Head::full(80, Dpi::D203));
            assert_eq!(head(80, Some(Dpi::D180), dpi, page), Head::full(80, Dpi::D180));
        }
        // Lo elegido a mano gana, y el ancho del controlador ya no aplica.
        assert_eq!(
            head(80, Some(Dpi::D180), 203, driver(80.0, 64.0, 8.0)),
            Head::full(80, Dpi::D180)
        );
        // Un cabezal angosto de 203, y el mismo con el papel en carta.
        assert_eq!(head(80, None, 203, driver(80.0, 64.1, 8.0)).dots, 512);
        assert_eq!(head(80, None, 203, driver(215.9, 203.0, 6.0)).dots, 576);
    }

    #[test]
    fn what_goes_direct_fits_the_head_and_measures_the_same() {
        for paper in [80, 58] {
            for dpi in [Dpi::D203, Dpi::D180] {
                let h = Head::full(paper, dpi);
                let l = direct_layout(paper, h);
                // La misma hoja que sin controlador: lo que cambia son los puntos.
                assert_eq!(l, paper_layout(paper, None));
                // El recorte a los puntos del cabezal no toca el contenido.
                let cut = f64::from((h.paper_dots() - h.dots) / 2);
                assert!(l.left_mm * dpi.per_mm() >= cut);
                assert!((l.left_mm + l.content_width_mm) * dpi.per_mm() <= cut + f64::from(h.dots));
            }
        }
        let narrow = direct_layout(80, Head::full(80, Dpi::D203).at_most(512.0));
        assert_eq!((narrow.content_width_mm, narrow.left_mm), (64.0, 8.0));
    }

    #[test]
    fn warns_when_the_driver_is_not_set_to_the_roll() {
        let warn = |paper, printable, mm| paper_warning(driver(paper, printable, 0.0).unwrap(), mm);
        assert!(
            warn(215.9, 203.0, 80)
                .unwrap()
                .contains("papel de 216 mm y aquí es de 80 mm")
        );
        assert!(warn(80.0, 72.0, 58).is_some());
        assert!(warn(72.0, 72.0, 80).is_none() && warn(58.0, 48.0, 58).is_none());
        assert_eq!(roll_of(driver(58.0, 48.0, 5.0)), Roll::Mm58);
        assert_eq!(roll_of(driver(215.9, 203.0, 6.0)), Roll::Mm80);
        assert_eq!(roll_of(None), Roll::Mm80);
    }

    #[test]
    fn driver_left_on_letter_or_on_another_roll_is_ignored() {
        assert_eq!(
            page_layout(Roll::Mm80, driver(215.9, 203.0, 6.0)),
            page_layout(Roll::Mm80, None)
        );
        assert_eq!(
            page_layout(Roll::Mm58, driver(80.0, 72.0, 4.0)),
            page_layout(Roll::Mm58, None)
        );
    }
}
