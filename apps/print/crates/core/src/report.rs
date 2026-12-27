//! «Guardar reporte»: un texto que la persona puede leer antes de enviarlo.

use crate::job::{Opinion, Record};
use std::fmt::Write;

#[derive(Clone, Debug, Default)]
pub struct Machine {
    pub app: String,
    pub windows: String,
    pub webview: String,
    /// Suelta (`.exe`) o instalada como paquete.
    pub install: String,
    pub autostart: bool,
    pub date: String,
    /// Tienda vinculada y estado de la conexión.
    pub link: String,
    /// Una línea por impresora.
    pub printers: Vec<String>,
    /// Lo más reciente del registro.
    pub journal: Vec<String>,
}

pub fn render(m: &Machine, records: &[Record]) -> String {
    let mut s = String::new();
    write_all(&mut s, m, records).expect("escribir en memoria");
    // El Bloc de notas antiguo necesita la marca UTF-8 y los finales de línea de Windows.
    format!("\u{feff}{}", s.replace('\n', "\r\n"))
}

fn write_all(s: &mut String, m: &Machine, records: &[Record]) -> std::fmt::Result {
    writeln!(s, "REPORTE DE VENDIX PRINT")?;
    writeln!(s, "Fecha: {}", m.date)?;
    writeln!(s, "Versión: {} ({})", m.app, m.install)?;
    writeln!(s, "Windows: {}", m.windows)?;
    writeln!(s, "WebView2: {}", m.webview)?;
    writeln!(s, "Abre con Windows: {}", if m.autostart { "sí" } else { "no" })?;
    writeln!(s, "Vendix: {}", m.link)?;
    writeln!(s, "\nIMPRESORAS")?;
    if m.printers.is_empty() {
        writeln!(s, "- Ninguna")?;
    }
    for p in &m.printers {
        writeln!(s, "- {p}")?;
    }
    writeln!(s, "\nREGISTRO")?;
    if m.journal.is_empty() {
        writeln!(s, "- Vacío")?;
    }
    for l in &m.journal {
        writeln!(s, "- {l}")?;
    }
    writeln!(s, "\nPRUEBAS")?;
    if records.is_empty() {
        writeln!(s, "- Ninguna")?;
    }
    for r in records {
        writeln!(
            s,
            "\nPrueba {} · {} · {} · {} mm\n  Fecha: {}\n  Impresora: {}",
            r.number,
            r.doc.label(),
            r.via.label(),
            r.roll.paper_mm(),
            r.date,
            r.printer
        )?;
        match &r.error {
            Some(e) => writeln!(s, "  Resultado: FALLÓ. {e}")?,
            None => {
                let x = &r.measures;
                writeln!(s, "  Resultado: enviada")?;
                writeln!(s, "  Preparar: {} ms · Entregar: {} ms", x.prepare_ms, x.send_ms)?;
                if let Some(q) = x.queue_ms {
                    writeln!(s, "  Cola de Windows vacía a los: {q} ms")?;
                }
                if let Some(b) = x.bytes {
                    writeln!(s, "  Tamaño enviado: {} KB · Letras: {:?}", b.div_ceil(1024), r.charset)?;
                }
            }
        }
        for n in &r.measures.notes {
            writeln!(s, "  Nota: {n}")?;
        }
        let seen = match r.opinion {
            Opinion::Pendiente => "sin revisar",
            Opinion::Bien => "bien",
            Opinion::Mal => "con problemas",
        };
        writeln!(s, "  En el papel: {seen}")?;
        if !r.comment.is_empty() {
            writeln!(s, "  Comentario: {}", r.comment)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job::{DocKind, Job, Measures, Via, network};

    #[test]
    fn tells_what_happened_and_what_the_person_saw() {
        let job = Job {
            number: 7,
            doc: DocKind::Comanda,
            via: Via::Rapida,
            roll: Default::default(),
            charset: Default::default(),
            dpi: None,
            target: network("10.0.0.5", "9100").unwrap(),
            way: Default::default(),
            date: "hoy".into(),
        };
        let mut good = Record::new(
            &job,
            Ok(Measures {
                prepare_ms: 3,
                send_ms: 40,
                bytes: Some(1500),
                ..Default::default()
            }),
        );
        good.opinion = Opinion::Mal;
        good.comment = "La ñ salió cambiada".into();
        let mut bad = Record::new(&job, Err("Sin papel".into()));
        bad.measures.notes.push("Vía: con su controlador".into());
        let text = render(&Machine::default(), &[good, bad]);
        assert!(text.starts_with('\u{feff}'));
        assert!(text.contains("Prueba 7 · Comanda · Rápida · 80 mm\r\n"));
        assert!(text.contains("Entregar: 40 ms") && text.contains("Tamaño enviado: 2 KB"));
        assert!(text.contains("con problemas\r\n  Comentario: La ñ salió cambiada"));
        assert!(text.contains("FALLÓ. Sin papel\r\n  Nota: Vía: con su controlador\r\n"));
    }
}
