//! Tamaño de página para la vía «Diseño de Vendix».

use crate::paper::Roll;
use serde::{Deserialize, Serialize};

/// Lo que el controlador de Windows dice de su papel.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct DriverPage {
    pub paper_width_mm: f64,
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
    let printable = f64::from(roll.printable_mm());
    let paper = f64::from(roll.paper_mm());
    if let Some(d) = driver {
        let looks_like_roll = d.paper_width_mm >= printable - 8.0 && d.paper_width_mm <= paper + 4.0;
        if looks_like_roll && d.printable_width_mm > 30.0 {
            let content = printable.min(d.printable_width_mm);
            return PageLayout {
                page_width_mm: d.paper_width_mm,
                content_width_mm: content,
                left_mm: d.left_offset_mm + (d.printable_width_mm - content) / 2.0,
            };
        }
    }
    PageLayout {
        page_width_mm: paper,
        content_width_mm: printable,
        left_mm: (paper - printable) / 2.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn driver(paper: f64, printable: f64, left: f64) -> Option<DriverPage> {
        Some(DriverPage {
            paper_width_mm: paper,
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
