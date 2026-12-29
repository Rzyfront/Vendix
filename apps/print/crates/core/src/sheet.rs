//! Hojas: carta, media carta y A4. El tamaño, los márgenes y la orientación son los de
//! la plantilla en Vendix. El espacio para el contenido no cambia nunca, así que cada
//! página trae lo mismo que en la vista previa aunque la impresora tenga otro papel.

use crate::layout::DriverPage;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// Un papel de esta medida o menos es de rollo.
pub const MAX_ROLL_MM: u32 = 120;
/// Lo que casi ninguna impresora de hojas alcanza a imprimir en cada borde.
const EDGE_MM: f64 = 4.0;
/// Diferencia entre lo que pide la plantilla y lo que redondea un controlador.
const SAME_MM: f64 = 3.0;
/// Media carta, carta, oficio, A5 y A4, por el lado corto.
const STANDARD: [(f64, f64); 5] = [
    (139.7, 215.9),
    (215.9, 279.4),
    (215.9, 355.6),
    (148.0, 210.0),
    (210.0, 297.0),
];

/// Lo que puede tardar un documento con todas sus copias desde que Vendix da permiso.
/// Vendix espera diez minutos: pasados, preguntaría por algo que todavía está saliendo.
const TOTAL: Duration = Duration::from_secs(9 * 60);

/// Lo que le queda a un documento que empezó hace `elapsed`. `None`: ya no alcanza.
pub fn time_left(elapsed: Duration) -> Option<Duration> {
    TOTAL.checked_sub(elapsed).filter(|left| !left.is_zero())
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Margins {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

/// La página de la plantilla, ya orientada: acostada es más ancha que alta.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SheetPage {
    pub width_mm: f64,
    pub height_mm: f64,
    pub margins: Margins,
}

/// La página puesta en un papel.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placed {
    pub short_mm: f64,
    pub long_mm: f64,
    pub landscape: bool,
    pub margins: Margins,
    /// Usa el papel que la impresora ya tiene elegido en Windows, sin pedirle otro.
    pub own_paper: bool,
}

impl Placed {
    /// Para el reporte.
    pub fn label(&self) -> String {
        format!(
            "Hoja de {:.0} × {:.0} mm, {}, {}",
            self.short_mm,
            self.long_mm,
            if self.landscape { "horizontal" } else { "vertical" },
            if self.own_paper {
                "con el papel que tiene la impresora"
            } else {
                "pedida al controlador"
            }
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Plan {
    pub first: Placed,
    /// Solo si el controlador rechaza la medida: en ese caso no imprimió nada.
    pub fallback: Option<Placed>,
}

fn upright(a: f64, b: f64) -> (f64, f64) {
    (a.min(b), a.max(b))
}

fn same(a: (f64, f64), b: (f64, f64)) -> bool {
    (a.0 - b.0).abs() <= SAME_MM && (a.1 - b.1).abs() <= SAME_MM
}

fn paper_of(d: DriverPage) -> (f64, f64) {
    upright(d.paper_width_mm, d.paper_height_mm)
}

impl SheetPage {
    /// El papel que pide, por el lado corto y con la medida exacta de los conocidos.
    pub fn paper(&self) -> (f64, f64) {
        let asked = upright(self.width_mm, self.height_mm);
        STANDARD
            .into_iter()
            .find(|s| (s.0 - asked.0).abs() <= 1.0 && (s.1 - asked.1).abs() <= 1.0)
            .unwrap_or(asked)
    }

    fn landscape(&self) -> bool {
        self.width_mm > self.height_mm
    }

    fn placed(&self, own_paper: bool) -> Placed {
        let (short_mm, long_mm) = self.paper();
        Placed {
            short_mm,
            long_mm,
            landscape: self.landscape(),
            margins: self.margins,
            own_paper,
        }
    }

    /// La misma página en otro papel: el contenido mide lo mismo y solo cambian los
    /// bordes. `None`: no cabe.
    fn on(&self, paper: (f64, f64)) -> Option<Placed> {
        let m = self.margins;
        let (width, height) = (self.width_mm - m.left - m.right, self.height_mm - m.top - m.bottom);
        [false, true].into_iter().find_map(|landscape| {
            let (paper_w, paper_h) = if landscape { (paper.1, paper.0) } else { paper };
            let spare = paper_w - width;
            if spare < 2.0 * EDGE_MM {
                return None;
            }
            let sides = m.left + m.right;
            let share = if sides > 0.0 { m.left / sides } else { 0.5 };
            let left = (spare * share).clamp(EDGE_MM, spare - EDGE_MM);
            let rest = paper_h - m.top - height;
            // En un papel algo más corto cabe menos por página y salen los mismos renglones.
            let bottom = if rest >= EDGE_MM { rest } else { m.bottom.max(EDGE_MM) };
            (paper_h - m.top - bottom >= height * 0.75).then_some(Placed {
                short_mm: paper.0,
                long_mm: paper.1,
                landscape,
                margins: Margins {
                    top: m.top,
                    right: spare - left,
                    bottom,
                    left,
                },
                own_paper: true,
            })
        })
    }

    /// Cómo sale en esa impresora. `usual` es su papel de siempre; `accepted`, el que
    /// usaría si se le pide el de la plantilla (`None`: no contesta). Se decide antes
    /// de mandar nada.
    pub fn plan(&self, usual: Option<DriverPage>, accepted: Option<DriverPage>) -> Result<Plan, String> {
        let asked = self.paper();
        let only = |first| Plan { first, fallback: None };
        let usual = usual.map(paper_of);
        if usual.is_some_and(|u| same(u, asked)) {
            return Ok(only(self.placed(true)));
        }
        // Hay controladores de rollo que «aceptan» carta: lo que cuenta es lo que tienen puesto.
        if let Some(roll) = usual.filter(|u| u.0 <= f64::from(MAX_ROLL_MM)) {
            return Err(self.no_paper(roll));
        }
        let own = usual.and_then(|u| self.on(u));
        match accepted.map(paper_of) {
            Some(a) if same(a, asked) => Ok(only(self.placed(false))),
            Some(a) => own.map(only).ok_or_else(|| self.no_paper(usual.unwrap_or(a))),
            None => Ok(Plan {
                first: self.placed(false),
                fallback: own,
            }),
        }
    }

    pub fn no_paper(&self, has: (f64, f64)) -> String {
        let (short, long) = self.paper();
        format!(
            "La plantilla pide papel de {short:.0} × {long:.0} mm y la impresora tiene de {:.0} × {:.0} mm. Cambia el papel en las preferencias de la impresora en Windows, o el tamaño en Vendix, en Plantillas.",
            has.0, has.1
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(width_mm: f64, height_mm: f64, margin: f64) -> SheetPage {
        SheetPage {
            width_mm,
            height_mm,
            margins: Margins {
                top: margin,
                right: margin,
                bottom: margin,
                left: margin,
            },
        }
    }

    fn driver(width: f64, height: f64) -> Option<DriverPage> {
        Some(DriverPage {
            paper_width_mm: width,
            paper_height_mm: height,
            printable_width_mm: width - 8.0,
            left_offset_mm: 4.0,
        })
    }

    /// Lo que queda para el contenido, ya orientado.
    fn room(p: Placed) -> (f64, f64) {
        let (w, h) = if p.landscape {
            (p.long_mm, p.short_mm)
        } else {
            (p.short_mm, p.long_mm)
        };
        let m = p.margins;
        (w - m.left - m.right, h - m.top - m.bottom)
    }

    fn close(a: (f64, f64), b: (f64, f64)) -> bool {
        (a.0 - b.0).abs() < 0.2 && (a.1 - b.1).abs() < 0.2
    }

    #[test]
    fn the_usual_paper_is_used_as_it_is() {
        let letter = page(215.9, 279.4, 18.0);
        let plan = letter.plan(driver(215.9, 279.4), None).unwrap();
        assert!(plan.first.own_paper && !plan.first.landscape && plan.fallback.is_none());
        assert_eq!(plan.first.margins, letter.margins);
        // La orientación que la impresora tenga puesta no cuenta.
        let plan = page(279.4, 215.9, 10.0).plan(driver(279.4, 216.0), None).unwrap();
        assert!(plan.first.own_paper && plan.first.landscape);
        assert_eq!((plan.first.short_mm, plan.first.long_mm), (215.9, 279.4));
    }

    #[test]
    fn another_size_is_asked_for_if_the_driver_has_it() {
        // 216 × 140 es media carta aunque venga redondeada.
        let half = page(216.0, 140.0, 8.0);
        let plan = half.plan(driver(215.9, 279.4), driver(139.7, 215.9)).unwrap();
        assert_eq!((plan.first.short_mm, plan.first.long_mm), (139.7, 215.9));
        assert!(!plan.first.own_paper && plan.first.landscape && plan.fallback.is_none());
    }

    #[test]
    fn otherwise_the_same_content_goes_on_the_paper_it_has() {
        // El controlador «acepta» y responde con su carta: media carta sale arriba de la hoja.
        let half = page(215.9, 139.7, 8.0);
        let plan = half.plan(driver(215.9, 279.4), driver(215.9, 279.4)).unwrap();
        assert!(plan.first.own_paper && !plan.first.landscape && plan.first.margins.top == 8.0);
        assert!(close(room(plan.first), (199.9, 123.7)), "{plan:?}");
        // Carta en A4 y horizontal.
        for sheet in [page(215.9, 279.4, 12.0), page(279.4, 215.9, 12.0)] {
            let p = sheet.plan(driver(210.0, 297.0), driver(210.0, 297.0)).unwrap().first;
            assert_eq!(p.landscape, sheet.width_mm > sheet.height_mm);
            assert!(close(room(p), (sheet.width_mm - 24.0, sheet.height_mm - 24.0)), "{p:?}");
        }
        // A4 en carta: el mismo ancho, algo menos por página y con su borde de abajo.
        let p = page(210.0, 297.0, 15.0)
            .plan(driver(215.9, 279.4), driver(215.9, 279.4))
            .unwrap()
            .first;
        assert!(close(room(p), (180.0, 249.4)) && p.margins.bottom == 15.0, "{p:?}");
    }

    #[test]
    fn all_the_copies_share_one_limit_below_the_server_wait() {
        let secs = Duration::from_secs;
        assert_eq!(time_left(secs(0)), Some(secs(540)));
        // Dos copias de dos minutos: a la cola de Windows le quedan cinco, no ocho.
        assert_eq!(time_left(secs(240)), Some(secs(300)));
        assert_eq!(time_left(secs(540)), None);
        assert_eq!(time_left(secs(900)), None);
    }

    #[test]
    fn a_silent_driver_is_asked_and_has_a_way_back() {
        let plan = page(210.0, 297.0, 15.0).plan(driver(215.9, 279.4), None).unwrap();
        assert!(!plan.first.own_paper && plan.fallback.is_some_and(|p| p.own_paper));
        let blind = page(210.0, 297.0, 15.0).plan(None, None).unwrap();
        assert!(!blind.first.own_paper && blind.fallback.is_none());
    }

    #[test]
    fn what_does_not_fit_is_said_before_printing() {
        let letter = page(215.9, 279.4, 18.0);
        // Rollo, papel de foto y un margen que en A4 quedaría cortado.
        for has in [driver(80.0, 297.0), driver(127.0, 178.0)] {
            let text = letter.plan(has, has).unwrap_err();
            assert!(text.contains("216 × 279") && text.contains("Plantillas"), "{text}");
        }
        // Uno de rollo que dice que sí a la carta, o que no contesta.
        for says in [driver(215.9, 279.4), None] {
            assert!(letter.plan(driver(80.0, 297.0), says).is_err());
        }
        assert!(
            page(215.9, 279.4, 3.0)
                .plan(driver(210.0, 297.0), driver(210.0, 297.0))
                .is_err()
        );
    }
}
