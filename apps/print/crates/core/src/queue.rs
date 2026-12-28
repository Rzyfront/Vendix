//! Cola en disco: un archivo por entrega (`claim_id`). Es lo que impide repetir o
//! perder una hoja cuando se va la luz, se cierra la app o se cae internet.
//!
//! `Recibido` → `Empezado` (Vendix dio permiso; desde aquí pudo salir papel) →
//! `Resuelto` (ya se sabe qué pasó, falta contarlo) → `Cerrado` (Vendix lo sabe).
//! Los cerrados se conservan un tiempo, sin el documento, para reconocer una
//! entrega repetida.

use crate::api::{Outcome, Sheet};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

const KEEP_CLOSED: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Recibido,
    Empezado,
    Resuelto,
    Cerrado,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Entry {
    agent_id: i64,
    /// Orden de llegada.
    order: u64,
    stage: Stage,
    outcome: Option<Outcome>,
    sheet: Sheet,
}

pub struct Queue {
    dir: PathBuf,
    entries: BTreeMap<String, Entry>,
}

/// El `claim_id` es el nombre del archivo: solo letras, números y guiones.
fn safe(claim: &str) -> bool {
    !claim.is_empty() && claim.len() <= 64 && claim.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Escribe aparte, baja al disco y reemplaza: un apagón deja lo de antes o lo
/// nuevo, nunca la mitad. Reintenta porque un antivirus puede tener el archivo
/// tomado un instante.
pub fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    let write = || {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    };
    let mut result = write();
    for _ in 0..4 {
        if result.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        result = write();
    }
    result.map_err(|e| format!("No se pudo escribir en el disco: {e}"))
}

impl Queue {
    /// Lo que quedó empezado sin terminar es una duda: la app se cerró a mitad.
    /// `withdraw` la saca de la cola de Windows antes de preguntar, para que no salga
    /// además de la que se reintente; `false` si no se pudo comprobar.
    pub fn open(dir: &Path, withdraw: impl Fn(&Sheet) -> bool) -> Result<Self, String> {
        let problem = |e: std::io::Error| format!("No se pudo abrir la cola de impresión: {e}");
        std::fs::create_dir_all(dir).map_err(problem)?;
        let mut q = Self {
            dir: dir.to_owned(),
            entries: BTreeMap::new(),
        };
        for file in std::fs::read_dir(dir).map_err(problem)?.flatten() {
            let path = file.path();
            // Si no se deja leer, no se borra: puede ser algo pasajero.
            let Ok(bytes) = std::fs::read(&path) else { continue };
            let entry = path
                .extension()
                .filter(|e| *e == "json")
                .and_then(|_| serde_json::from_slice::<Entry>(&bytes).ok());
            match entry {
                Some(e) => {
                    q.entries.insert(e.sheet.claim_id.clone(), e);
                }
                // Restos de una escritura cortada.
                None => {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        let halfway: Vec<Sheet> = q.by_order(Stage::Empezado).iter().map(|e| e.sheet.clone()).collect();
        for sheet in halfway {
            let left = if withdraw(&sheet) {
                ""
            } else {
                " y, si sigue en la cola de Windows, bórrala"
            };
            let why = format!("Vendix Print se cerró mientras imprimía. Mira si salió{left} antes de repetir.");
            q.resolve(&sheet.claim_id, Outcome::Duda(why));
        }
        Ok(q)
    }

    fn path(&self, claim: &str) -> PathBuf {
        self.dir.join(format!("{claim}.json"))
    }

    fn save(&self, e: &Entry) -> Result<(), String> {
        let bytes = serde_json::to_vec(e).map_err(|e| e.to_string())?;
        write_file(&self.path(&e.sheet.claim_id), &bytes)
    }

    fn by_order(&self, stage: Stage) -> Vec<&Entry> {
        let mut list: Vec<&Entry> = self.entries.values().filter(|e| e.stage == stage).collect();
        list.sort_by_key(|e| e.order);
        list
    }

    pub fn claims(&self, stage: Stage) -> Vec<String> {
        self.by_order(stage).iter().map(|e| e.sheet.claim_id.clone()).collect()
    }

    /// Guarda una entrega nueva. `false`: ya se conocía y no se toca.
    pub fn receive(&mut self, agent_id: i64, sheet: Sheet) -> Result<bool, String> {
        if !safe(&sheet.claim_id) {
            return Err("Vendix envió una impresión con un identificador que no se entiende.".into());
        }
        if self.entries.contains_key(&sheet.claim_id) {
            return Ok(false);
        }
        let entry = Entry {
            agent_id,
            order: self.entries.values().map(|e| e.order).max().unwrap_or(0) + 1,
            stage: Stage::Recibido,
            outcome: None,
            sheet,
        };
        self.save(&entry)?;
        self.entries.insert(entry.sheet.claim_id.clone(), entry);
        Ok(true)
    }

    /// La siguiente por imprimir, en orden de llegada.
    pub fn front(&self) -> Option<Sheet> {
        self.by_order(Stage::Recibido).first().map(|e| e.sheet.clone())
    }

    /// Hay que dejarlo escrito ANTES de imprimir. Si falla, no se imprime.
    pub fn start(&mut self, claim: &str) -> Result<(), String> {
        let mut e = self
            .entries
            .get(claim)
            .cloned()
            .ok_or("La impresión ya no está en la cola.")?;
        e.stage = Stage::Empezado;
        self.save(&e)?;
        self.entries.insert(claim.to_owned(), e);
        Ok(())
    }

    /// Anota qué pasó y olvida el documento, que trae datos de clientes. Si el
    /// disco falla queda en memoria: en el peor caso, tras reiniciar será una duda.
    pub fn resolve(&mut self, claim: &str, outcome: Outcome) {
        self.change(claim, |e| {
            e.stage = Stage::Resuelto;
            e.outcome = Some(outcome);
        });
    }

    pub fn close(&mut self, claim: &str) {
        self.change(claim, |e| e.stage = Stage::Cerrado);
        let closed = self.claims(Stage::Cerrado);
        for old in closed.iter().take(closed.len().saturating_sub(KEEP_CLOSED)) {
            self.entries.remove(old);
            let _ = std::fs::remove_file(self.path(old));
        }
    }

    fn change(&mut self, claim: &str, f: impl FnOnce(&mut Entry)) {
        if let Some(mut e) = self.entries.remove(claim) {
            f(&mut e);
            e.sheet.html.clear();
            let _ = self.save(&e);
            self.entries.insert(claim.to_owned(), e);
        }
    }

    /// Lo que falta contarle a Vendix.
    pub fn resolved(&self) -> Vec<(Sheet, Outcome)> {
        self.by_order(Stage::Resuelto)
            .into_iter()
            .filter_map(|e| Some((e.sheet.clone(), e.outcome.clone()?)))
            .collect()
    }

    pub fn title(&self, claim: &str) -> Option<(&str, &str)> {
        let s = &self.entries.get(claim)?.sheet;
        Some((&s.title, &s.printer_key))
    }

    /// Hojas sin terminar o sin contar.
    pub fn open_count(&self) -> usize {
        self.entries.values().filter(|e| e.stage != Stage::Cerrado).count()
    }

    /// Sin vínculo, lo que no se imprimió ya no saldrá: se borra su documento.
    pub fn drop_received(&mut self) {
        for claim in self.claims(Stage::Recibido) {
            self.close(&claim);
        }
    }

    /// Tras vincular: lo recibido con el vínculo anterior ya no se imprime, y lo
    /// de otra tienda no se le cuenta a esta.
    pub fn relink(&mut self, agent_id: i64) {
        self.drop_received();
        let foreign: Vec<String> = self
            .by_order(Stage::Resuelto)
            .iter()
            .filter(|e| e.agent_id != agent_id)
            .map(|e| e.sheet.claim_id.clone())
            .collect();
        for claim in foreign {
            self.close(&claim);
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("vendix-print-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    pub fn sheet(id: i64, claim: &str) -> Sheet {
        Sheet {
            id,
            claim_id: claim.into(),
            printer_key: "Cocina".into(),
            title: format!("Comanda {id}"),
            html: "<p>cliente</p>".into(),
            copies: 1,
            paper_width_mm: 80,
            dpi: None,
            page: None,
        }
    }

    #[test]
    fn survives_a_restart_at_every_step() {
        let dir = folder("cola");
        let mut q = Queue::open(&dir, |_| true).unwrap();
        for (id, claim) in [(4, "d"), (1, "a"), (2, "b"), (3, "c")] {
            assert!(q.receive(7, sheet(id, claim)).unwrap());
        }
        assert!(!q.receive(7, sheet(1, "a")).unwrap());
        q.start("a").unwrap();
        q.start("b").unwrap();
        q.resolve("b", Outcome::Impreso);
        q.start("c").unwrap();
        q.resolve("c", Outcome::Impreso);
        q.close("c");
        std::fs::write(dir.join("roto.json"), b"{ a medias").unwrap();
        std::fs::write(dir.join("e.tmp"), b"{").unwrap();
        drop(q);

        let mut q = Queue::open(&dir, |_| true).unwrap();
        assert_eq!(q.front().unwrap().id, 4);
        let told = q.resolved();
        assert_eq!(told.len(), 2);
        assert!(told[0].0.id == 1 && matches!(told[0].1, Outcome::Duda(_)));
        assert!(told[1].0.id == 2 && told[1].1 == Outcome::Impreso);
        assert_eq!(q.open_count(), 3);
        // Una entrega ya impresa no vuelve a entrar.
        assert!(!q.receive(7, sheet(3, "c")).unwrap());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 4);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn withdraws_from_windows_only_what_was_halfway() {
        let dir = folder("retirar");
        let mut q = Queue::open(&dir, |_| true).unwrap();
        for (id, claim) in [(1, "a"), (2, "b"), (3, "c")] {
            q.receive(7, sheet(id, claim)).unwrap();
        }
        q.start("a").unwrap();
        q.start("b").unwrap();
        q.resolve("b", Outcome::Impreso);
        drop(q);

        let asked = std::cell::RefCell::new(Vec::new());
        let q = Queue::open(&dir, |s| {
            // Si la app se cierra otra vez aquí, en disco sigue a medias.
            assert!(
                std::fs::read_to_string(dir.join("a.json"))
                    .unwrap()
                    .contains("empezado")
            );
            asked.borrow_mut().push(s.document());
            false
        })
        .unwrap();
        assert_eq!(*asked.borrow(), ["Vendix Print 1-a"]);
        let told = q.resolved();
        assert!(matches!(&told[0].1, Outcome::Duda(why) if why.contains("cola de Windows")));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn forgets_the_document_once_printed() {
        let dir = folder("datos");
        let mut q = Queue::open(&dir, |_| true).unwrap();
        q.receive(7, sheet(1, "a")).unwrap();
        assert!(std::fs::read_to_string(dir.join("a.json")).unwrap().contains("cliente"));
        q.start("a").unwrap();
        q.resolve("a", Outcome::Impreso);
        assert!(!std::fs::read_to_string(dir.join("a.json")).unwrap().contains("cliente"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_claim_cannot_leave_the_folder() {
        let dir = folder("ruta");
        let mut q = Queue::open(&dir, |_| true).unwrap();
        for bad in ["", "../a", "a/b", "c:a"] {
            assert!(q.receive(7, sheet(1, bad)).is_err(), "{bad}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn another_store_never_hears_about_old_sheets() {
        let dir = folder("tienda");
        let mut q = Queue::open(&dir, |_| true).unwrap();
        for claim in ["a", "b"] {
            q.receive(7, sheet(1, claim)).unwrap();
        }
        q.start("a").unwrap();
        q.resolve("a", Outcome::Impreso);
        q.relink(7);
        assert!(q.front().is_none());
        assert_eq!(q.resolved().len(), 1);
        q.relink(8);
        assert_eq!(q.open_count(), 0);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
