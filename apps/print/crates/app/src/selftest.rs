//! `vendix-print.exe --autoprueba <carpeta> <destino>...`
//!
//! Imprime todas las hojas por las dos vías, sin ventana, y deja un reporte.
//! Lo usa GitHub Actions con impresoras de mentira. Un destino es `ip:puerto` o
//! el nombre de una impresora de Windows. Con `diseno=` o `rapida=` adelante,
//! solo se prueba esa vía.

use crate::worker::Worker;
use crate::{spooler, system};
use std::path::Path;
use vendix_print_core::job::{DocKind, Job, Target, Via, network};
use vendix_print_core::paper::Roll;
use vendix_print_core::report::{self, Machine};

pub fn run(args: &[String]) -> i32 {
    let [folder, targets @ ..] = args else { return 2 };
    let folder = Path::new(folder);
    let mut worker = Worker::new(folder.to_path_buf());
    let printers = match spooler::list() {
        Ok(all) => all
            .iter()
            .map(|p| {
                format!(
                    "{} | {} | {} | {} | {:?} | {} dpi",
                    p.name, p.driver, p.port, p.status, p.page, p.dpi
                )
            })
            .collect(),
        Err(e) => vec![e],
    };
    let mut records = Vec::new();
    for t in targets {
        let (vias, t): (&[Via], &str) = if let Some(rest) = t.strip_prefix("diseno=") {
            (&[Via::Diseno], rest)
        } else if let Some(rest) = t.strip_prefix("rapida=") {
            (&[Via::Rapida], rest)
        } else {
            (&[Via::Diseno, Via::Rapida], t)
        };
        let target = t
            .split_once(':')
            .and_then(|(ip, port)| network(ip, port).ok())
            .unwrap_or_else(|| Target::Windows(t.to_owned()));
        for (doc, roll) in [
            (DocKind::Ticket, Roll::Mm80),
            (DocKind::Ticket, Roll::Mm58),
            (DocKind::Comanda, Roll::Mm80),
            (DocKind::Comanda, Roll::Mm58),
        ] {
            for &via in vias {
                records.push(worker.print(&Job {
                    number: records.len() as u32 + 1,
                    doc,
                    via,
                    roll,
                    charset: Default::default(),
                    dpi: None,
                    target: target.clone(),
                    way: Default::default(),
                    date: system::now(),
                }));
            }
        }
    }
    let machine = Machine {
        app: env!("CARGO_PKG_VERSION").into(),
        windows: system::windows_version(),
        webview: wry::webview_version().unwrap_or_else(|e| e.to_string()),
        install: "autoprueba".into(),
        date: system::now(),
        printers,
        ..Default::default()
    };
    if std::fs::write(folder.join("reporte.txt"), report::render(&machine, &records)).is_err() {
        return 3;
    }
    i32::from(records.iter().any(|r| r.error.is_some()))
}
