//! El trato con Vendix: reclamar, pedir permiso, imprimir una vez y contarlo.
//!
//! No imprime ni abre conexiones: `tick` hace lo que toca y, si hay algo para la
//! impresora, lo devuelve. Quien imprime avisa con `sent` y `finished`.

use crate::api::{Api, Configured, Http, Link, Me, Outcome, Reported, Sheet, Trouble};
use crate::queue::{Queue, Stage};
use std::collections::HashSet;
use std::time::{Duration, Instant};

/// Por si se perdió un aviso en vivo.
const CLAIM_EVERY: Duration = Duration::from_secs(60);
/// Pocas a la vez: la reserva de cada una dura 60 s y se imprimen en orden.
const CLAIM_LIMIT: usize = 3;
const RETRY_MAX: u64 = 30;

/// Algo que vale la pena dejar en el registro.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Note {
    pub bad: bool,
    pub text: String,
}

/// Cómo está el vínculo, para la ventana y el ícono.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct State {
    pub linked: bool,
    pub online: bool,
    pub store: String,
    pub name: String,
    /// Por qué no hay conexión.
    pub problem: String,
    pub open_sheets: usize,
    pub printers: Vec<Configured>,
}

pub struct Agent<H> {
    api: Api<H>,
    me: Me,
    link: Option<Link>,
    queue: Queue,
    /// La hoja que está en manos de la impresora.
    busy: Option<String>,
    /// Se pidió permiso y no llegó respuesta: Vendix puede creer que ya empezó.
    doubtful: HashSet<String>,
    claim_now: bool,
    next_claim: Instant,
    next_beat: Instant,
    retry_at: Option<Instant>,
    failures: u32,
    online: bool,
    problem: String,
    printers: Option<Vec<Reported>>,
    told_printers: Option<Vec<Reported>>,
    configured: Vec<Configured>,
    config_changed: bool,
    notes: Vec<Note>,
}

impl<H: Http> Agent<H> {
    pub fn new(http: H, me: Me, link: Option<Link>, queue: Queue, now: Instant) -> Self {
        Self {
            api: Api { http },
            me,
            link,
            // Antes de cerrarse pudo haber pedido permiso para estas.
            doubtful: queue.claims(Stage::Recibido).into_iter().collect(),
            queue,
            busy: None,
            claim_now: true,
            next_claim: now,
            next_beat: now,
            retry_at: None,
            failures: 0,
            online: false,
            problem: String::new(),
            printers: None,
            told_printers: None,
            configured: Vec::new(),
            config_changed: false,
            notes: Vec::new(),
        }
    }

    pub fn link(&self) -> Option<&Link> {
        self.link.as_ref()
    }

    pub fn state(&self) -> State {
        let Some(link) = &self.link else {
            return State::default();
        };
        State {
            linked: true,
            online: self.online,
            store: link.store_name.clone(),
            name: link.name.clone(),
            problem: self.problem.clone(),
            open_sheets: self.queue.open_count(),
            printers: self.configured.clone(),
        }
    }

    pub fn take_notes(&mut self) -> Vec<Note> {
        std::mem::take(&mut self.notes)
    }

    fn note(&mut self, bad: bool, text: impl Into<String>) {
        self.notes.push(Note { bad, text: text.into() });
    }

    // ------------------------------------------------------------- vinculación

    pub fn pair(&mut self, code: &str, now: Instant) -> Result<(), String> {
        let link = self.api.pair(code, &self.me).map_err(|t| match t {
            Trouble::Rejected(_) | Trouble::Unlinked => {
                "El código no sirve: venció, ya se usó o está mal escrito. Genera otro en Vendix.".to_owned()
            }
            Trouble::Offline(text) => text,
        })?;
        self.queue.relink(link.agent_id);
        self.note(false, format!("Equipo vinculado a {}", link.store_name));
        self.link = Some(link);
        self.doubtful.clear();
        self.told_printers = None;
        self.next_beat = now;
        self.online = true;
        self.wake();
        Ok(())
    }

    /// Lo decide la persona en este equipo. Vendix no se entera.
    pub fn unlink(&mut self) {
        self.forget_link();
        self.note(false, "Se quitó el vínculo en este equipo. Quítalo también en Vendix.");
    }

    fn forget_link(&mut self) {
        self.link = None;
        self.online = false;
        self.configured.clear();
        self.doubtful.clear();
        self.queue.drop_received();
    }

    // ------------------------------------------------------------------ avisos

    /// Un aviso en vivo, por su nombre. Los desconocidos son de un Vendix más
    /// nuevo y no afectan.
    pub fn signal(&mut self, kind: &str, now: Instant) {
        match kind {
            "jobs" => self.wake(),
            "config" => self.config_changed = true,
            // No se cree en el aviso solo: la siguiente petición lo confirma.
            "revoked" => {
                self.next_beat = now;
                self.retry_at = None;
            }
            _ => {}
        }
    }

    /// Hay conexión o trabajo: no esperar al siguiente intento.
    fn wake(&mut self) {
        self.claim_now = true;
        self.retry_at = None;
    }

    pub fn set_printers(&mut self, printers: Vec<Reported>) {
        self.printers = Some(printers);
    }

    /// La hoja ya se entregó a la impresora; se puede ir preparando otra.
    pub fn sent(&mut self, claim: &str) {
        if self.busy.as_deref() == Some(claim) {
            self.busy = None;
        }
    }

    pub fn finished(&mut self, claim: &str, outcome: Outcome) {
        self.sent(claim);
        if let Some((title, printer)) = self.queue.title(claim) {
            let (bad, text) = match &outcome {
                Outcome::Impreso => (false, format!("{title} · {printer} · Impreso")),
                Outcome::Fallo(why) => {
                    let why = why.trim_start_matches("No se envió: ");
                    (true, format!("{title} · {printer} · No salió: {why}"))
                }
                Outcome::Duda(why) => (true, format!("{title} · {printer} · Por verificar: {why}")),
            };
            self.note(bad, text);
        }
        self.queue.resolve(claim, outcome);
    }

    // ----------------------------------------------------------------- trabajo

    /// Cuánto se puede dormir si no llega ningún aviso.
    pub fn wait(&self, now: Instant) -> Duration {
        if self.link.is_none() {
            return Duration::from_secs(3600);
        }
        if let Some(at) = self.retry_at.filter(|at| *at > now) {
            return at - now;
        }
        let mut next = self.next_beat;
        if self.busy.is_none() {
            next = next.min(self.next_claim);
        }
        next.saturating_duration_since(now).max(Duration::from_millis(250))
    }

    /// Hace lo que toque ahora. `Some`: imprimir esta hoja ya, y volver a llamar.
    pub fn tick(&mut self, now: Instant) -> Option<Sheet> {
        let link = self.link.clone()?;
        if self.retry_at.is_some_and(|at| at > now) {
            return None;
        }
        match self.work(&link, now) {
            Ok(sheet) => sheet,
            Err(Trouble::Unlinked) => {
                self.forget_link();
                self.note(
                    true,
                    "Este equipo se desvinculó en Vendix. Pide un código nuevo para volver a imprimir.",
                );
                None
            }
            Err(Trouble::Offline(text) | Trouble::Rejected(text)) => {
                if self.failures == 0 {
                    self.note(true, format!("Sin conexión con Vendix: {text}"));
                }
                self.failures += 1;
                self.online = false;
                self.problem = text;
                let seconds = (1_u64 << self.failures.min(5)).min(RETRY_MAX);
                self.retry_at = Some(now + Duration::from_secs(seconds));
                None
            }
        }
    }

    /// Hubo respuesta de Vendix.
    fn reached(&mut self) {
        if self.failures > 0 {
            self.note(false, "Volvió la conexión con Vendix");
        }
        self.failures = 0;
        self.retry_at = None;
        self.online = true;
        self.problem.clear();
    }

    /// Primero imprimir y después lo demás: en cocina cada segundo cuenta.
    fn work(&mut self, link: &Link, now: Instant) -> Result<Option<Sheet>, Trouble> {
        if let Some(sheet) = self.next_sheet(link, now)? {
            return Ok(Some(sheet));
        }
        for (sheet, outcome) in self.queue.resolved() {
            match self.api.result(&link.token, sheet.id, &sheet.claim_id, &outcome) {
                // Si lo rechaza, una persona ya decidió otra cosa: se olvida.
                Ok(()) | Err(Trouble::Rejected(_)) => {
                    self.reached();
                    self.queue.close(&sheet.claim_id);
                }
                Err(e) => return Err(e),
            }
        }
        if now >= self.next_beat {
            let asked = self.api.heartbeat(&link.token, &self.me)?;
            self.reached();
            let seconds = if asked == 0 { 45 } else { asked.clamp(10, 300) };
            self.next_beat = now + Duration::from_secs(seconds);
        }
        if let Some(list) = self.printers.clone().filter(|p| self.told_printers.as_ref() != Some(p)) {
            self.configured = self.api.sync(&link.token, &list)?;
            self.reached();
            self.told_printers = Some(list);
            self.config_changed = false;
        } else if self.config_changed {
            self.configured = self.api.printers(&link.token)?;
            self.reached();
            self.config_changed = false;
        }
        Ok(None)
    }

    fn next_sheet(&mut self, link: &Link, now: Instant) -> Result<Option<Sheet>, Trouble> {
        while self.busy.is_none() {
            let Some(sheet) = self.queue.front() else {
                if !(self.claim_now || now >= self.next_claim) || self.claim(link, now)? == 0 {
                    return Ok(None);
                }
                continue;
            };
            let claim = sheet.claim_id.clone();
            match self.api.start(&link.token, sheet.id, &claim) {
                Ok(true) => {
                    self.reached();
                    self.doubtful.remove(&claim);
                    match self.queue.start(&claim) {
                        Ok(()) => {
                            self.busy = Some(claim);
                            return Ok(Some(sheet));
                        }
                        // Sin poder anotarlo no se imprime: podría repetirse.
                        Err(why) => self.finished(&claim, Outcome::Fallo(why)),
                    }
                }
                Ok(false) if self.doubtful.contains(&claim) => {
                    // Reclamar pone al día las reservas vencidas. Si el permiso
                    // nunca llegó, Vendix ya la puso otra vez en la cola y olvida
                    // este resultado; si llegó, la muestra como falla.
                    self.claim(link, now)?;
                    self.doubtful.remove(&claim);
                    let why = "Se cortó internet antes de imprimir.";
                    self.finished(&claim, Outcome::Fallo(why.into()));
                }
                // Venció, la movieron o la cancelaron. Si vuelve, trae otro `claim_id`.
                Ok(false) | Err(Trouble::Rejected(_)) => {
                    self.reached();
                    self.queue.close(&claim);
                    self.claim_now = true;
                }
                Err(e) => {
                    if matches!(e, Trouble::Offline(_)) {
                        self.doubtful.insert(claim);
                    }
                    return Err(e);
                }
            }
        }
        Ok(None)
    }

    /// Trae hojas y las guarda en disco. Devuelve cuántas son nuevas.
    fn claim(&mut self, link: &Link, now: Instant) -> Result<usize, Trouble> {
        let (count, sheets) = self.api.claim(&link.token, CLAIM_LIMIT)?;
        self.reached();
        self.claim_now = false;
        // Si vino lleno puede haber más; si no, basta el siguiente repaso.
        self.next_claim = now
            + if count >= CLAIM_LIMIT {
                Duration::ZERO
            } else {
                CLAIM_EVERY
            };
        if sheets.len() < count {
            self.note(
                true,
                "Vendix envió una impresión que esta versión no entiende. Actualiza Vendix Print.",
            );
        }
        let mut new = 0;
        for sheet in sheets {
            match self.queue.receive(link.agent_id, sheet) {
                Ok(true) => new += 1,
                Ok(false) => {}
                Err(why) => self.note(true, why),
            }
        }
        Ok(new)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{Request, Response};
    use crate::queue::tests::folder;
    use serde_json::{Value, json};
    use std::cell::RefCell;
    use std::path::Path;
    use std::rc::Rc;

    #[derive(Clone, Debug)]
    struct Job {
        id: i64,
        claim: Option<String>,
        started: bool,
        status: &'static str,
    }

    /// Un Vendix en miniatura con las mismas reglas de entrega del servidor.
    #[derive(Default)]
    struct Server {
        jobs: Vec<Job>,
        claims: usize,
        /// Sin red: la petición no llega.
        down: bool,
        /// La petición llega y la respuesta se pierde.
        deaf: Option<&'static str>,
        revoked: bool,
        beats: usize,
        lists: Vec<Value>,
    }

    impl Server {
        fn add(&mut self, id: i64) {
            self.jobs.push(Job {
                id,
                claim: None,
                started: false,
                status: "pending",
            });
        }

        fn job(&mut self, id: i64) -> &mut Job {
            self.jobs.iter_mut().find(|j| j.id == id).unwrap()
        }

        /// Vencen las reservas, como `settleOverdue`.
        fn expire(&mut self) {
            for j in self.jobs.iter_mut().filter(|j| j.status == "sent") {
                if j.started {
                    j.status = "needs_review";
                } else {
                    j.status = "pending";
                    j.claim = None;
                }
            }
        }

        fn answer(&mut self, path: &str, body: &Value) -> (u16, Value) {
            let ok = |data: Value| (200, json!({ "success": true, "data": data }));
            if self.revoked {
                return (
                    401,
                    json!({ "success": false, "error_code": "VENDIX_PRINT_AGENT_UNAUTHORIZED_001" }),
                );
            }
            if path.ends_with("/pair") {
                return ok(json!({ "token": "t", "agent_id": 7, "name": "PC", "store_name": "Tienda" }));
            }
            if path.ends_with("/heartbeat") {
                self.beats += 1;
                return ok(json!({ "heartbeat_seconds": 45 }));
            }
            if path.ends_with("/printers") {
                self.lists.push(body.clone());
                return ok(json!([]));
            }
            if path.ends_with("/claim") {
                let mut out = Vec::new();
                for j in self.jobs.iter_mut().filter(|j| j.status == "pending").take(3) {
                    self.claims += 1;
                    let claim = format!("claim-{}", self.claims);
                    out.push(json!({ "id": j.id, "claim_id": claim, "printer_key": "Cocina", "title": "Comanda", "html": "x" }));
                    (j.status, j.started, j.claim) = ("sent", false, Some(claim));
                }
                return ok(json!(out));
            }
            let id: i64 = path.split('/').nth(4).unwrap().parse().unwrap();
            let claim = body["claim_id"].as_str().map(str::to_owned);
            let j = self.job(id);
            let mine = j.claim == claim;
            if path.ends_with("/start") {
                let can = mine && j.status == "sent";
                j.started |= can;
                return ok(json!({ "can_print": can }));
            }
            let accepted = mine && ["sent", "needs_review"].contains(&j.status);
            if accepted {
                j.status = match body["result"].as_str().unwrap() {
                    "printed" => "printed",
                    "failed" => "failed",
                    _ => "needs_review",
                };
            }
            ok(json!({ "accepted": accepted, "status": j.status }))
        }
    }

    #[derive(Clone, Default)]
    struct Net(Rc<RefCell<Server>>);

    impl Http for Net {
        fn send(&self, r: &Request) -> Result<Response, String> {
            let mut s = self.0.borrow_mut();
            if s.down {
                return Err("sin red".into());
            }
            let body = r
                .body
                .as_deref()
                .map_or(Value::Null, |b| serde_json::from_str(b).unwrap());
            let (status, answer) = s.answer(r.path, &body);
            if s.deaf.is_some_and(|end| r.path.ends_with(end)) {
                return Err("se perdió la respuesta".into());
            }
            Ok(Response {
                status,
                body: answer.to_string().into_bytes(),
            })
        }
    }

    struct Pc {
        net: Net,
        dir: std::path::PathBuf,
        agent: Agent<Net>,
        now: Instant,
        paper: Vec<i64>,
    }

    fn agent(net: &Net, dir: &Path, now: Instant) -> Agent<Net> {
        let link = Link {
            token: "t".into(),
            agent_id: 7,
            name: "PC".into(),
            store_name: "Tienda".into(),
            heartbeat_seconds: 45,
        };
        Agent::new(
            net.clone(),
            Me::default(),
            Some(link),
            Queue::open(dir, |_| true).unwrap(),
            now,
        )
    }

    impl Pc {
        fn new(name: &str) -> Self {
            let (net, dir, now) = (Net::default(), folder(name), Instant::now());
            let agent = agent(&net, &dir, now);
            Self {
                net,
                dir,
                agent,
                now,
                paper: Vec::new(),
            }
        }

        fn server(&self) -> std::cell::RefMut<'_, Server> {
            self.net.0.borrow_mut()
        }

        /// La app se cierra y se vuelve a abrir.
        fn restart(&mut self) {
            self.agent = agent(&self.net, &self.dir, self.now);
        }

        fn later(&mut self, seconds: u64) {
            self.now += Duration::from_secs(seconds);
        }

        /// Trabaja hasta que no quede nada por hacer, con la impresora en orden.
        fn run(&mut self) {
            while let Some(sheet) = self.agent.tick(self.now) {
                self.paper.push(sheet.id);
                self.agent.finished(&sheet.claim_id, Outcome::Impreso);
            }
        }
    }

    impl Drop for Pc {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn prints_everything_once_and_in_order() {
        let mut pc = Pc::new("orden");
        for id in 1..=7 {
            pc.server().add(id);
        }
        pc.run();
        assert_eq!(pc.paper, [1, 2, 3, 4, 5, 6, 7]);
        assert!(pc.server().jobs.iter().all(|j| j.status == "printed"));
        assert_eq!(pc.agent.state().open_sheets, 0);
        assert!(pc.agent.state().online);
        // Sin avisos nuevos no vuelve a preguntar hasta el repaso.
        pc.server().add(8);
        pc.run();
        assert_eq!(pc.paper.len(), 7);
        pc.agent.signal("jobs", pc.now);
        pc.run();
        assert_eq!(pc.paper.last(), Some(&8));
        pc.server().add(9);
        pc.later(61);
        pc.run();
        assert_eq!(pc.paper.last(), Some(&9));
    }

    #[test]
    fn internet_falls_while_printing_and_the_result_arrives_later() {
        let mut pc = Pc::new("corte");
        pc.server().add(1);
        let sheet = pc.agent.tick(pc.now).unwrap();
        pc.server().down = true;
        pc.agent.finished(&sheet.claim_id, Outcome::Impreso);
        assert!(pc.agent.tick(pc.now).is_none());
        assert!(!pc.agent.state().online);
        // Mientras tanto vence la reserva y además se reinicia el equipo.
        pc.server().expire();
        assert_eq!(pc.server().job(1).status, "needs_review");
        pc.restart();
        pc.server().down = false;
        pc.later(60);
        pc.run();
        assert_eq!(pc.server().job(1).status, "printed");
        assert!(pc.paper.is_empty(), "no se imprime otra vez");
    }

    #[test]
    fn closed_while_printing_asks_and_never_repeats() {
        let mut pc = Pc::new("cierre");
        pc.server().add(1);
        assert!(pc.agent.tick(pc.now).is_some());
        pc.restart();
        pc.run();
        assert!(pc.paper.is_empty());
        assert_eq!(pc.server().job(1).status, "needs_review");
        // «Reintentar» trae el mismo trabajo con otra entrega: esa sí se imprime.
        pc.server().job(1).status = "pending";
        pc.agent.signal("jobs", pc.now);
        pc.run();
        assert_eq!(pc.paper, [1]);
    }

    #[test]
    fn closed_before_starting_prints_once_after_reopening() {
        let mut pc = Pc::new("antes");
        pc.server().add(1);
        pc.server().deaf = Some("/start");
        assert!(pc.agent.tick(pc.now).is_none());
        pc.server().deaf = None;
        pc.restart();
        pc.run();
        assert_eq!(pc.paper, [1]);
        assert_eq!(pc.server().job(1).status, "printed");
    }

    #[test]
    fn long_outage_after_asking_permission() {
        // El permiso llegó a Vendix: queda como falla, con seguridad de que no salió.
        let mut pc = Pc::new("permiso");
        pc.server().add(1);
        pc.server().deaf = Some("/start");
        pc.run();
        pc.server().deaf = None;
        pc.server().expire();
        pc.later(300);
        pc.run();
        assert!(pc.paper.is_empty());
        assert_eq!(pc.server().job(1).status, "failed");

        // El permiso no alcanzó a llegar: vuelve sola a la cola y sale una vez.
        pc.server().add(2);
        pc.agent.signal("jobs", pc.now);
        pc.agent.claim(&pc.agent.link().unwrap().clone(), pc.now).unwrap();
        pc.server().down = true;
        pc.run();
        pc.server().down = false;
        pc.server().expire();
        pc.later(300);
        pc.run();
        assert_eq!(pc.paper, [2]);
        assert_eq!(pc.server().job(2).status, "printed");
    }

    #[test]
    fn a_failure_is_told_and_not_retried_alone() {
        let mut pc = Pc::new("falla");
        pc.server().add(1);
        let sheet = pc.agent.tick(pc.now).unwrap();
        pc.agent.finished(&sheet.claim_id, Outcome::Fallo("Sin papel".into()));
        pc.later(600);
        pc.run();
        assert_eq!(pc.server().job(1).status, "failed");
        assert!(pc.paper.is_empty());
        assert!(
            pc.agent
                .take_notes()
                .iter()
                .any(|n| n.bad && n.text.contains("Sin papel"))
        );
    }

    #[test]
    fn a_slow_printer_lets_the_next_sheet_start() {
        let mut pc = Pc::new("lenta");
        pc.server().add(1);
        pc.server().add(2);
        let first = pc.agent.tick(pc.now).unwrap();
        assert!(pc.agent.tick(pc.now).is_none(), "de a una");
        pc.agent.sent(&first.claim_id);
        let second = pc.agent.tick(pc.now).unwrap();
        assert_eq!((first.id, second.id), (1, 2));
        pc.agent.finished(&first.claim_id, Outcome::Impreso);
        assert!(pc.agent.tick(pc.now).is_none());
        assert_eq!(pc.server().job(1).status, "printed");
        assert_eq!(pc.server().job(2).status, "sent");
    }

    #[test]
    fn unlinked_in_vendix_stops_and_can_link_again() {
        let mut pc = Pc::new("revocado");
        pc.run();
        pc.server().revoked = true;
        pc.server().add(1);
        pc.agent.signal("revoked", pc.now);
        pc.run();
        assert!(pc.agent.link().is_none());
        assert!(!pc.agent.state().linked);
        pc.server().revoked = false;
        pc.run();
        assert!(pc.paper.is_empty());
        pc.agent.pair("ABCD-2345", pc.now).unwrap();
        pc.run();
        assert_eq!(pc.paper, [1]);
    }

    #[test]
    fn without_a_link_no_customer_document_stays_on_disk() {
        for in_vendix in [true, false] {
            let mut pc = Pc::new("sin-vinculo");
            for id in 1..=3 {
                pc.server().add(id);
            }
            let printing = pc.agent.tick(pc.now).unwrap();
            pc.agent.sent(&printing.claim_id);
            if in_vendix {
                pc.server().revoked = true;
                pc.agent.signal("revoked", pc.now);
                assert!(pc.agent.tick(pc.now).is_none());
            } else {
                pc.agent.unlink();
                assert!(pc.agent.take_notes()[0].text.contains("también en Vendix"));
            }
            assert!(pc.agent.link().is_none());
            // La que ya estaba en la impresora termina normal.
            pc.agent.finished(&printing.claim_id, Outcome::Impreso);
            let files: Vec<_> = std::fs::read_dir(&pc.dir).unwrap().flatten().collect();
            assert_eq!(files.len(), 3);
            for file in files {
                let text = std::fs::read_to_string(file.path()).unwrap();
                assert!(!text.contains(r#""html":"x"#), "{text}");
            }
        }
    }

    #[test]
    fn reports_printers_only_when_they_change() {
        let mut pc = Pc::new("lista");
        let mut printer = Reported {
            key: "Cocina".into(),
            name: "Cocina".into(),
            connection: "windows",
            paper_width_mm: 80,
            is_available: true,
            status_message: None,
        };
        for _ in 0..3 {
            pc.agent.set_printers(vec![printer.clone()]);
            pc.run();
        }
        assert_eq!(pc.server().lists.len(), 1);
        printer.is_available = false;
        pc.agent.set_printers(vec![printer]);
        pc.run();
        assert_eq!(pc.server().lists.len(), 2);
        // Un aviso que esta versión no conoce no hace nada.
        pc.agent.signal("algo-nuevo", pc.now);
        pc.agent.signal("config", pc.now);
        pc.run();
        assert_eq!(pc.server().lists.len(), 3);
    }

    #[test]
    fn retries_slower_each_time_and_wakes_up_with_a_signal() {
        let mut pc = Pc::new("espera");
        pc.server().down = true;
        let mut waits = Vec::new();
        for _ in 0..6 {
            pc.run();
            let wait = pc.agent.wait(pc.now);
            waits.push(wait.as_secs());
            pc.now += wait;
        }
        assert_eq!(waits, [2, 4, 8, 16, 30, 30]);
        let notes = pc.agent.take_notes();
        assert_eq!(notes.len(), 1, "una caída se anota una vez");
        pc.run();
        pc.server().down = false;
        pc.server().add(1);
        pc.agent.signal("jobs", pc.now);
        pc.run();
        assert_eq!(pc.paper, [1]);
    }
}
