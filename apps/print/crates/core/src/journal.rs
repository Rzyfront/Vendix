//! Registro: qué se imprimió, qué falló y cuándo se cayó la conexión. Es un texto
//! que la persona puede abrir con el Bloc de notas. No guarda el contenido de las
//! hojas.

use crate::agent::Note;
use std::collections::VecDeque;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Líneas que se muestran en la ventana y van en el reporte.
const KEEP: usize = 100;
const MAX_BYTES: u64 = 512 * 1024;
const BAD: &str = "ERROR";
const GOOD: &str = "OK";

pub struct Journal {
    path: PathBuf,
    lines: VecDeque<(String, Note)>,
}

impl Journal {
    pub fn open(path: &Path) -> Self {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        let mut lines: VecDeque<_> = text.lines().rev().take(KEEP).filter_map(read).collect();
        lines.make_contiguous().reverse();
        Self {
            path: path.to_owned(),
            lines,
        }
    }

    pub fn add(&mut self, date: &str, note: Note) {
        let text = note.text.replace(['\r', '\n', '\t'], " ");
        // Un registro que no se puede escribir no impide imprimir.
        let _ = self.append(&format!("{date}\t{}\t{text}\r\n", if note.bad { BAD } else { GOOD }));
        self.lines.push_back((date.to_owned(), Note { text, ..note }));
        if self.lines.len() > KEEP {
            self.lines.pop_front();
        }
    }

    fn append(&self, line: &str) -> std::io::Result<()> {
        if std::fs::metadata(&self.path).is_ok_and(|m| m.len() > MAX_BYTES) {
            std::fs::rename(&self.path, self.path.with_extension("anterior.txt"))?;
        }
        let mut f = OpenOptions::new().create(true).append(true).open(&self.path)?;
        f.write_all(line.as_bytes())
    }

    /// De lo más reciente a lo más viejo.
    pub fn recent(&self) -> impl Iterator<Item = &(String, Note)> {
        self.lines.iter().rev()
    }
}

fn read(line: &str) -> Option<(String, Note)> {
    let mut parts = line.splitn(3, '\t');
    let (date, kind, text) = (parts.next()?, parts.next()?, parts.next()?);
    let note = Note {
        bad: kind == BAD,
        text: text.to_owned(),
    };
    Some((date.to_owned(), note))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_after_reopening_and_does_not_grow_forever() {
        let path = std::env::temp_dir().join(format!("vendix-print-registro-{}.txt", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let mut j = Journal::open(&path);
        for i in 0..150 {
            j.add(
                "hoy",
                Note {
                    bad: i % 2 == 1,
                    text: format!("línea\n{i}"),
                },
            );
        }
        let again = Journal::open(&path);
        assert_eq!(again.recent().count(), KEEP);
        let (date, last) = again.recent().next().unwrap();
        assert_eq!(
            (date.as_str(), last.text.as_str(), last.bad),
            ("hoy", "línea 149", true)
        );

        std::fs::write(&path, vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        j.add(
            "hoy",
            Note {
                bad: false,
                text: "nueva".into(),
            },
        );
        assert!(std::fs::metadata(&path).unwrap().len() < 100);
        std::fs::remove_file(path.with_extension("anterior.txt")).unwrap();
        std::fs::remove_file(path).unwrap();
    }
}
