//! Puente entre Android y el núcleo de Vendix Print (`apps/print/crates/core`).
//!
//! De este lado: vínculo, cola, entrega y todo lo que se le manda a la impresora. Del
//! lado de Kotlin (`Android`), solo lo que Android no deja hacer desde aquí.

mod cable;
mod http;
mod settings;
mod worker;

use settings::Settings;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};
use vendix_print_core::agent::{Note, State};
use vendix_print_core::api::{Configured, Me, Reported, Sheet};
use vendix_print_core::job::network;
use vendix_print_core::journal::Journal;
use vendix_print_core::link::{Host, Msg, Setup, link_file, spawn};
use vendix_print_core::net;
use vendix_print_core::paper::{Dpi, Roll};
use vendix_print_core::server::Server;
use worker::Order;

uniffi::setup_scaffolding!();

/// Cada cuánto se mira cómo están las impresoras, con el equipo vinculado.
const SURVEY: Duration = Duration::from_secs(60);

#[derive(Debug, uniffi::Error)]
pub enum Trouble {
    /// `text` se le muestra a la persona.
    Failed { text: String },
}

impl std::fmt::Display for Trouble {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let Self::Failed { text } = self;
        f.write_str(text)
    }
}

impl std::error::Error for Trouble {}

/// Una falla de Android que nadie previó.
impl From<uniffi::UnexpectedUniFFICallbackError> for Trouble {
    fn from(e: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Self::Failed {
            text: format!("Android no pudo hacerlo: {}", e.reason),
        }
    }
}

impl From<String> for Trouble {
    fn from(text: String) -> Self {
        Self::Failed { text }
    }
}

impl From<Trouble> for String {
    fn from(Trouble::Failed { text }: Trouble) -> Self {
        text
    }
}

/// Lo que solo se puede pedir desde Kotlin.
#[uniffi::export(foreign)]
pub trait Android: Send + Sync {
    /// Carga una hoja sin mostrarla, corre `script` y devuelve su alto en píxeles CSS.
    fn load(&self, html: String, script: String) -> Result<f64, Trouble>;
    /// Dibuja la hoja cargada en papel de esa medida (milésimas de pulgada): un PNG por
    /// página, de ese tamaño en puntos.
    fn draw(&self, width_mils: u32, height_mils: u32, width: u32, height: u32) -> Result<Vec<Vec<u8>>, Trouble>;

    /// Si una impresora Bluetooth o USB está a la mano, sin conectarse a ella. El error
    /// dice qué le falta.
    fn check(&self, key: String) -> Result<(), Trouble>;
    fn connect(&self, key: String) -> Result<(), Trouble>;
    /// Envía todo o falla.
    fn send(&self, bytes: Vec<u8>) -> Result<(), Trouble>;
    fn receive(&self, wait_ms: u32) -> Result<Option<u8>, Trouble>;
    fn disconnect(&self) -> Result<(), Trouble>;

    /// Cifra con una llave que no sale de este equipo.
    fn protect(&self, bytes: Vec<u8>) -> Result<Vec<u8>, Trouble>;
    fn unprotect(&self, bytes: Vec<u8>) -> Result<Vec<u8>, Trouble>;

    /// Fecha y hora local, `2026-12-29 14:25:00`.
    fn now(&self) -> Result<String, Trouble>;
    /// Hay algo nuevo en `Bridge::view`.
    fn changed(&self) -> Result<(), Trouble>;
    /// Una hoja no salió o hay que verificarla.
    fn alert(&self, title: String, text: String) -> Result<(), Trouble>;
}

struct System(Arc<dyn Android>);

impl Host for System {
    type Client = http::Client;

    fn client(&self, server: Server) -> Result<http::Client, String> {
        Ok(http::Client::new(server))
    }

    fn protect(&self, bytes: &[u8]) -> Result<Vec<u8>, String> {
        Ok(self.0.protect(bytes.to_vec())?)
    }

    fn unprotect(&self, bytes: &[u8]) -> Option<Vec<u8>> {
        self.0.unprotect(bytes.to_vec()).ok()
    }

    /// Android no tiene cola de impresión: nada puede salir después por su cuenta.
    fn withdraw(&self, _: &Sheet) -> bool {
        true
    }
}

/// Quién es este equipo.
#[derive(uniffi::Record)]
pub struct Device {
    pub name: String,
    pub system: String,
    /// Al azar. Solo se usa la primera vez: después manda el guardado.
    pub fresh_id: String,
}

#[derive(uniffi::Record)]
pub struct PrinterView {
    pub key: String,
    pub name: String,
    /// «Lista», «Emparejada», «Conectada» o qué le pasa.
    pub state: String,
    pub ready: bool,
    pub paper_mm: u32,
    /// La elegida aquí; sin ella, la de Vendix o 203.
    pub dpi: Option<u32>,
    /// «Cocina · 80 mm», como la tienda la ve, y si ese papel no es el de aquí.
    pub in_vendix: Option<String>,
}

#[derive(uniffi::Record)]
pub struct Line {
    pub date: String,
    pub text: String,
    pub bad: bool,
}

/// Todo lo que muestra la pantalla.
#[derive(uniffi::Record)]
pub struct View {
    pub version: String,
    pub linked: bool,
    pub online: bool,
    pub store: String,
    pub name: String,
    /// Por qué no hay conexión.
    pub problem: String,
    pub open_sheets: u32,
    pub pairing: bool,
    pub testing: bool,
    pub notice: String,
    pub failed: bool,
    pub printers: Vec<PrinterView>,
    /// De lo más reciente a lo más viejo.
    pub journal: Vec<Line>,
}

struct Shared {
    file: PathBuf,
    settings: Settings,
    journal: Journal,
    link: State,
    /// Por impresora: si está lista y cómo está.
    health: BTreeMap<String, (bool, String)>,
    pairing: bool,
    testing: bool,
    notice: String,
    failed: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
    fn say(&mut self, failed: bool, text: impl Into<String>) {
        self.failed = failed;
        self.notice = text.into();
    }

    fn save(&mut self) {
        if let Err(e) = self.settings.save(&self.file) {
            self.say(true, e);
        }
    }

    /// Anota si a esa impresora le puede faltar el final de una hoja. Devuelve lo que decía.
    fn set_halfway(&mut self, key: &str, on: bool) -> bool {
        let before = self.settings.halfway.contains(key);
        if on != before {
            if on {
                self.settings.halfway.insert(key.to_owned());
            } else {
                self.settings.halfway.remove(key);
            }
            self.save();
        }
        before
    }

    fn configured(&self, key: &str) -> Option<&Configured> {
        self.link.printers.iter().find(|c| c.printer_key == key)
    }

    /// La resolución elegida aquí o, si no, en Vendix. `None`: automática.
    fn dpi(&self, key: &str) -> Option<Dpi> {
        let in_vendix = || self.configured(key)?.dpi.and_then(Dpi::of);
        self.settings.printer(key)?.dpi.or_else(in_vendix)
    }

    fn on_link(&mut self, date: &str, state: State, notes: Vec<Note>) {
        self.pairing = false;
        self.link = state;
        for mut note in notes {
            // La persona conoce la impresora por su nombre.
            for p in &self.settings.printers {
                note.text = note.text.replace(&p.key, &p.name);
            }
            self.say(note.bad, note.text.clone());
            self.journal.add(date, note);
        }
    }

    /// Las impresoras de este equipo, como se le informan a Vendix. `None` mientras
    /// falte revisar alguna: una lista a medias la marcaría como perdida.
    fn reported(&self) -> Option<Vec<Reported>> {
        let one = |p: &settings::Printer| {
            let (ready, text) = self.health.get(&p.key)?;
            Some(Reported {
                key: p.key.clone(),
                name: p.name.clone(),
                connection: p.connection(),
                paper_width_mm: p.roll.paper_mm(),
                is_available: *ready,
                status_message: Some(text.clone()),
            })
        };
        self.settings.printers.iter().map(one).collect()
    }

    fn printer_view(&self, p: &settings::Printer) -> PrinterView {
        let (ready, state) = self
            .health
            .get(&p.key)
            .cloned()
            .unwrap_or_else(|| (true, "Revisando…".into()));
        PrinterView {
            key: p.key.clone(),
            name: p.name.clone(),
            state,
            ready,
            paper_mm: p.roll.paper_mm(),
            dpi: p.dpi.map(Dpi::number),
            in_vendix: self.configured(&p.key).map(|c| {
                let off = if c.is_active { "" } else { " · apagada" };
                // El papel de aquí solo vale para la prueba y para proponerlo la primera vez.
                let other = if c.paper_width_mm == p.roll.paper_mm() {
                    ""
                } else {
                    ". No es el mismo papel de aquí: las comandas salen con el de Vendix."
                };
                format!("{} · {} mm{off}{other}", c.name, c.paper_width_mm)
            }),
        }
    }
}

#[derive(uniffi::Object)]
pub struct Bridge {
    shared: Arc<Mutex<Shared>>,
    android: Arc<dyn Android>,
    link: Sender<Msg>,
    orders: Sender<Order>,
    survey: Sender<()>,
}

#[uniffi::export]
impl Bridge {
    /// Arranca todo. Va una sola vez por proceso.
    #[uniffi::constructor]
    pub fn open(folder: String, device: Device, android: Arc<dyn Android>) -> Result<Arc<Self>, Trouble> {
        // Falla solo si ya estaba puesto.
        // `ring` compila para Android sin herramientas de más. El aviso es por no traer cifrado
        // poscuántico: lo que negocia hoy con Vendix (X25519) sigue siendo seguro.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = PathBuf::from(folder);
        let file = data.join("ajustes.json");
        let mut settings = Settings::load(&file);
        if settings.installation_id.is_empty() {
            settings.installation_id = device.fresh_id;
            settings.save(&file)?;
        }
        let setup = Setup {
            host: Arc::new(System(android.clone())),
            me: Me {
                installation_id: settings.installation_id.clone(),
                name: device.name,
                app_version: env!("CARGO_PKG_VERSION").into(),
                os_version: device.system,
            },
            server: Server::choose(&settings.server),
            data: data.clone(),
        };
        let shared = Arc::new(Mutex::new(Shared {
            file,
            settings,
            journal: Journal::open(&data.join("registro.txt")),
            // Mientras el vínculo carga, para que el servicio sepa si debe quedarse.
            link: State {
                linked: link_file(&data).exists(),
                ..State::default()
            },
            health: BTreeMap::new(),
            pairing: false,
            testing: false,
            notice: String::new(),
            failed: false,
        }));

        let (orders, order_rx) = channel();
        let (survey, survey_rx) = channel();
        let link = spawn(
            setup,
            {
                let orders = orders.clone();
                move |sheet| {
                    let _ = orders.send(Order::Sheet(sheet, SystemTime::now()));
                }
            },
            {
                let (shared, android, survey) = (shared.clone(), android.clone(), survey.clone());
                move |state, notes| {
                    let date = android.now().unwrap_or_default();
                    let mut s = lock(&shared);
                    let changed = state.linked != s.link.linked;
                    s.on_link(&date, state, notes);
                    drop(s);
                    if changed {
                        let _ = survey.send(());
                    }
                    let _ = android.changed();
                }
            },
        );
        std::thread::spawn({
            let (shared, android, link) = (shared.clone(), android.clone(), link.clone());
            move || worker::run(&order_rx, &shared, &android, &link)
        });
        std::thread::spawn({
            let (shared, android, link) = (shared.clone(), android.clone(), link.clone());
            move || look(&survey_rx, &shared, &android, &link)
        });
        Ok(Arc::new(Self {
            shared,
            android,
            link,
            orders,
            survey,
        }))
    }

    pub fn view(&self) -> View {
        let s = lock(&self.shared);
        View {
            version: env!("CARGO_PKG_VERSION").into(),
            linked: s.link.linked,
            online: s.link.online,
            store: s.link.store.clone(),
            name: s.link.name.clone(),
            problem: s.link.problem.clone(),
            open_sheets: s.link.open_sheets as u32,
            pairing: s.pairing,
            testing: s.testing,
            notice: s.notice.clone(),
            failed: s.failed,
            printers: s.settings.printers.iter().map(|p| s.printer_view(p)).collect(),
            journal: s
                .journal
                .recent()
                .take(30)
                .map(|(date, note)| Line {
                    date: date.clone(),
                    text: note.text.clone(),
                    bad: note.bad,
                })
                .collect(),
        }
    }

    pub fn pair(&self, code: String) {
        self.change(|s| {
            s.pairing = self.link.send(Msg::Pair(code)).is_ok();
            if !s.pairing {
                s.say(
                    true,
                    "No se pudo abrir la cola de impresión. Cierra la app y ábrela de nuevo.",
                );
            }
        });
    }

    pub fn unlink(&self) {
        let _ = self.link.send(Msg::Unlink);
    }

    /// El papel va desde el principio: Vendix toma el ancho la primera vez que la ve.
    pub fn add_network(&self, ip: String, port: String, paper_mm: u32, dpi: Option<u32>) {
        self.change(|s| {
            let added = network(&ip, &port).and_then(|t| {
                s.settings
                    .add(t.key(), t.label(), roll(paper_mm), dpi.and_then(Dpi::of))
            });
            s.added(added);
        });
        self.refresh();
    }

    /// `key` empieza por `Bluetooth ` o `USB `.
    pub fn add_cable(&self, key: String, name: String, paper_mm: u32, dpi: Option<u32>) {
        self.change(|s| {
            let added = s.settings.add(key, name, roll(paper_mm), dpi.and_then(Dpi::of));
            s.added(added);
        });
        self.refresh();
    }

    pub fn remove(&self, key: String) {
        self.change(|s| {
            s.settings.printers.retain(|p| p.key != key);
            s.health.remove(&key);
            s.save();
        });
        self.refresh();
    }

    pub fn adjust(&self, key: String, paper_mm: u32, dpi: Option<u32>) {
        self.change(|s| {
            if let Some(p) = s.settings.printers.iter_mut().find(|p| p.key == key) {
                p.roll = roll(paper_mm);
                p.dpi = dpi.and_then(Dpi::of);
            }
            s.save();
        });
        self.refresh();
    }

    /// Imprime un tiquete de ejemplo.
    pub fn test(&self, key: String) {
        self.change(|s| s.testing = self.orders.send(Order::Test(key)).is_ok());
    }

    /// Mira ya cómo están las impresoras.
    pub fn refresh(&self) {
        let _ = self.survey.send(());
    }
}

fn roll(paper_mm: u32) -> Roll {
    if paper_mm == 58 { Roll::Mm58 } else { Roll::Mm80 }
}

impl Bridge {
    /// Algo que pidió la persona: borra el aviso anterior.
    fn change(&self, f: impl FnOnce(&mut Shared)) {
        let mut s = lock(&self.shared);
        s.say(false, "");
        f(&mut s);
        drop(s);
        let _ = self.android.changed();
    }
}

impl Shared {
    fn added(&mut self, result: Result<(), String>) {
        match result {
            Ok(()) => self.save(),
            Err(e) => self.say(true, e),
        }
    }
}

/// Ronda por las impresoras, en su propio hilo: una apagada tarda en contestar y no
/// debe frenar a la que está imprimiendo.
fn look(rx: &Receiver<()>, shared: &Arc<Mutex<Shared>>, android: &Arc<dyn Android>, link: &Sender<Msg>) {
    loop {
        // Varios pedidos seguidos son una sola ronda.
        while rx.try_recv().is_ok() {}
        let printers = lock(shared).settings.printers.clone();
        for p in printers {
            let found = match p.address() {
                Some(a) => match net::check(*a.ip(), a.port()) {
                    Ok(h) => (h.can_print(), h.label().to_owned()),
                    Err(e) => (false, e),
                },
                None => match android.check(p.key.clone()) {
                    // Sin conectarse no se sabe si está encendida ni si tiene papel.
                    Ok(()) if p.key.starts_with(settings::USB) => (true, "Conectada".to_owned()),
                    Ok(()) => (true, "Emparejada".to_owned()),
                    Err(e) => (false, e.into()),
                },
            };
            lock(shared).health.insert(p.key, found);
        }
        let (reported, linked) = {
            let s = lock(shared);
            (s.reported(), s.link.linked)
        };
        if let Some(list) = reported {
            let _ = link.send(Msg::Printers(list));
        }
        let _ = android.changed();
        let again = if linked {
            rx.recv_timeout(SURVEY)
        } else {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        };
        if again == Err(RecvTimeoutError::Disconnected) {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::collections::VecDeque;
    use std::time::Instant;

    /// Android de mentira: una impresora con cable que guarda lo que recibe.
    #[derive(Default)]
    struct Fake {
        /// Respuesta a cada pregunta de estado; al acabarse, no contesta.
        answers: Mutex<VecDeque<Option<u8>>>,
        /// Lo que ya contestó y nadie ha leído.
        unread: Mutex<VecDeque<u8>>,
        /// Una respuesta de antes de la hoja, que llega cuando ya se está enviando.
        late: Option<u8>,
        /// Después de la hoja no recibe nada más.
        gone: bool,
        asked: Mutex<usize>,
        paper: Mutex<Vec<u8>>,
        off: bool,
        /// El primer envío se corta después de esta cantidad de bytes.
        cut: Mutex<Option<usize>>,
    }

    impl Android for Fake {
        fn load(&self, _: String, _: String) -> Result<f64, Trouble> {
            Ok(96.0)
        }
        fn draw(&self, _: u32, _: u32, _: u32, _: u32) -> Result<Vec<Vec<u8>>, Trouble> {
            Ok(vec![include_bytes!("../../../print/assets/logo-prueba.png").to_vec()])
        }
        fn check(&self, _: String) -> Result<(), Trouble> {
            Ok(())
        }
        fn connect(&self, _: String) -> Result<(), Trouble> {
            if self.off {
                Err("Está apagada.".to_owned().into())
            } else {
                Ok(())
            }
        }
        fn send(&self, bytes: Vec<u8>) -> Result<(), Trouble> {
            if bytes.len() <= 3 {
                if self.gone && !lock(&self.paper).is_empty() {
                    return Err("Dejó de recibir.".to_owned().into());
                }
                *lock(&self.asked) += 1;
                let answer = lock(&self.answers).pop_front().flatten();
                lock(&self.unread).extend(answer);
                return Ok(());
            }
            lock(&self.unread).extend(self.late);
            let cut = lock(&self.cut).take();
            lock(&self.paper).extend(&bytes[..cut.unwrap_or(bytes.len())]);
            if cut.is_some() {
                Err("Se cortó.".to_owned().into())
            } else {
                Ok(())
            }
        }
        fn receive(&self, _: u32) -> Result<Option<u8>, Trouble> {
            Ok(lock(&self.unread).pop_front())
        }
        fn disconnect(&self) -> Result<(), Trouble> {
            Ok(())
        }
        fn protect(&self, bytes: Vec<u8>) -> Result<Vec<u8>, Trouble> {
            Ok(bytes)
        }
        fn unprotect(&self, bytes: Vec<u8>) -> Result<Vec<u8>, Trouble> {
            Ok(bytes)
        }
        fn now(&self) -> Result<String, Trouble> {
            Ok("hoy".into())
        }
        fn changed(&self) -> Result<(), Trouble> {
            Ok(())
        }
        fn alert(&self, _: String, _: String) -> Result<(), Trouble> {
            Ok(())
        }
    }

    const DATA: &[u8] = b"una hoja completa";
    const RADIO: &str = "Bluetooth 00:11:22:33:44:55";

    fn answering(answers: &[Option<u8>]) -> Fake {
        Fake {
            answers: Mutex::new(answers.iter().copied().collect()),
            ..Fake::default()
        }
    }

    #[test]
    fn a_cable_printer_follows_the_same_rules_as_a_network_one() {
        // Lista, avisa que terminó y sigue con papel.
        let ok = answering(&[Some(0x12), Some(0x12), Some(0x00), Some(0x12), Some(0x12)]);
        assert_eq!(cable::send(&ok, "USB 0416:5011", DATA), Ok(false));
        assert_eq!((lock(&ok.paper).as_slice(), *lock(&ok.asked)), (DATA, 5));

        // Sin papel no se manda nada y es seguro que no salió.
        let empty = answering(&[Some(0x72)]);
        let fault = cable::send(&empty, "USB 0416:5011", DATA).unwrap_err();
        assert!(!fault.doubtful && fault.text.contains("sin papel") && lock(&empty.paper).is_empty());

        // Se acabó el papel a mitad: es una duda.
        let halfway = answering(&[Some(0x12), Some(0x12), Some(0x00), Some(0x72)]);
        assert!(cable::send(&halfway, "USB 0416:5011", DATA).unwrap_err().doubtful);

        // Se cortó a mitad: otra duda. Apagada: seguro que no salió.
        let cut = Fake {
            cut: Mutex::new(Some(4)),
            ..Fake::default()
        };
        assert!(
            cable::send(&cut, "Bluetooth 00:11:22:33:44:55", DATA)
                .unwrap_err()
                .doubtful
        );
        let off = Fake {
            off: true,
            ..Fake::default()
        };
        assert_eq!(
            cable::send(&off, "Bluetooth 00:11:22:33:44:55", DATA),
            Err("Está apagada.".into())
        );
    }

    #[test]
    fn a_silent_bluetooth_printer_gets_time_to_receive_everything() {
        let silent = Fake::default();
        let start = Instant::now();
        assert_eq!(cable::send(&silent, "Bluetooth 00:11:22:33:44:55", DATA), Ok(false));
        assert!(start.elapsed() >= Duration::from_millis(500));
        // No se le pregunta con `GS r` a quien no contesta: algunas lo imprimen.
        assert_eq!(*lock(&silent.asked), 1);
    }

    #[test]
    fn a_bluetooth_printer_that_stops_answering_is_a_doubt() {
        let ready = [Some(0x12), Some(0x12)];
        let fault = cable::send(&answering(&ready), RADIO, DATA).unwrap_err();
        assert!(fault.doubtful && fault.text.contains("dejó de contestar"), "{fault:?}");

        // Una respuesta de antes de la hoja, que llega tarde, no confirma nada.
        let late = Fake {
            late: Some(0x12),
            ..answering(&ready)
        };
        assert!(cable::send(&late, RADIO, DATA).unwrap_err().doubtful);

        // Las económicas que contestan su estado, pero no `GS r`, siguen dando «Impreso».
        let cheap = answering(&[Some(0x12), Some(0x12), None, Some(0x12), Some(0x12)]);
        assert_eq!(cable::send(&cheap, RADIO, DATA), Ok(true));
    }

    #[test]
    fn a_usb_printer_is_a_doubt_only_if_it_stops_receiving() {
        let ready = [Some(0x12), Some(0x12)];
        assert_eq!(cable::send(&answering(&ready), "USB 0416:5011", DATA), Ok(false));
        let gone = Fake {
            gone: true,
            ..answering(&ready)
        };
        assert!(cable::send(&gone, "USB 0416:5011", DATA).unwrap_err().doubtful);
    }

    #[test]
    fn an_answer_left_from_the_previous_sheet_is_ignored() {
        // Quedó sin leer el `GS r` de la hoja anterior y otra vez no hay papel.
        let fake = answering(&[Some(0x72)]);
        lock(&fake.unread).push_back(0x00);
        let fault = cable::send(&fake, "USB 0416:5011", DATA).unwrap_err();
        assert!(!fault.doubtful && fault.text.contains("sin papel") && lock(&fake.paper).is_empty());
    }

    /// Letras que saldrían sueltas en el papel: lo que llega fuera de una imagen.
    fn stray(bytes: &[u8]) -> usize {
        let (mut at, mut found) = (0, 0);
        while at < bytes.len() {
            at += match bytes[at..] {
                [0x1D, b'v', b'0', _, wl, wh, hl, hh, ..] => {
                    let n = |l: u8, h: u8| usize::from(l) | usize::from(h) << 8;
                    8 + n(wl, wh) * n(hl, hh)
                }
                [0x1D, b'V', ..] => 4,
                [0x1B | 0x1D, ..] => 2,
                [c, ..] => {
                    found += usize::from(c >= b' ');
                    1
                }
                [] => unreachable!(),
            };
        }
        found
    }

    #[test]
    fn a_retry_after_a_cut_sheet_prints_no_stray_letters() {
        let band = [&[0x1D, b'v', b'0', 0, 72, 0, 128, 0][..], &[b'U'; 72 * 128]].concat();
        let sheet = [&[0x1B, b'@'][..], &band.repeat(3), b"\n", &[0x1D, b'V', 66, 0]].concat();
        assert_eq!(stray(&sheet), 0);

        let s = shared(&[("USB 0416:5011", "POS-80", Roll::Mm80)]);
        let (file, printer) = (s.file.clone(), s.settings.printers[0].clone());
        let s = Mutex::new(s);
        let send = |fake: &Fake| worker::deliver(fake, &s, &printer, sheet.clone());
        let halfway = || Settings::load(&file).halfway.contains(&printer.key);
        // El primero, a mitad de los datos de una franja; el último, a mitad de su comando.
        for cut in [4096, 8192, 12288, 16384, 20480, 6] {
            let fake = Fake {
                cut: Mutex::new(Some(cut)),
                ..Fake::default()
            };
            assert!(send(&fake).unwrap_err().doubtful && halfway());
            if cut > 6 {
                assert!(stray(&[&sheet[..cut], &sheet].concat()) > 0, "{cut}: nada que arreglar");
            }
            // Apagada no recibe nada: hay que seguir recordándolo.
            let off = Fake {
                off: true,
                ..Fake::default()
            };
            assert!(!send(&off).unwrap_err().doubtful && halfway());

            assert_eq!(send(&fake), Ok(()));
            assert!(!halfway());
            let paper = lock(&fake.paper).clone();
            assert_eq!(stray(&paper), 0, "cortada en {cut}");
            assert!(paper.ends_with(&sheet));

            // La siguiente ya no lleva nada de más.
            assert_eq!(send(&fake), Ok(()));
            assert_eq!(lock(&fake.paper).len(), paper.len() + sheet.len());
        }
        std::fs::remove_file(file).unwrap();
    }

    fn shared(printers: &[(&str, &str, Roll)]) -> Shared {
        let file = std::env::temp_dir().join(format!("vendix-print-android-{}.json", std::process::id()));
        let mut settings = Settings::default();
        for (key, name, roll) in printers {
            settings
                .add((*key).into(), (*name).into(), Roll::default(), None)
                .unwrap();
            settings.printers.last_mut().unwrap().roll = *roll;
        }
        Shared {
            journal: Journal::open(&file.with_extension("txt")),
            file,
            settings,
            link: State::default(),
            health: BTreeMap::new(),
            pairing: false,
            testing: false,
            notice: String::new(),
            failed: false,
        }
    }

    #[test]
    fn reports_its_printers_as_the_android_contract_says() {
        let contract: Value = serde_json::from_str(include_str!("../../contrato-v1-android.json")).unwrap();
        let mut s = shared(&[
            ("Bluetooth 66:22:3C:4D:5E:6F", "POS-58", Roll::Mm58),
            ("USB 0416:5011", "USB Printing Support", Roll::Mm80),
        ]);
        s.health
            .insert(s.settings.printers[0].key.clone(), (true, "Emparejada".into()));
        assert_eq!(s.reported(), None, "falta revisar una");
        let gone = "Desconectada. Revisa el cable y que esté encendida.";
        s.health
            .insert(s.settings.printers[1].key.clone(), (false, gone.into()));
        let sent = json!({ "printers": s.reported().unwrap() });
        assert_eq!(sent, contract["peticiones"]["printers"]);
    }

    #[test]
    fn the_journal_names_the_printer_as_the_person_does() {
        let mut s = shared(&[("Bluetooth 66:22:3C:4D:5E:6F", "POS-58", Roll::Mm58)]);
        let note = Note {
            bad: false,
            text: "Comanda · Bluetooth 66:22:3C:4D:5E:6F · Impreso".into(),
        };
        s.on_link("hoy", State::default(), vec![note]);
        assert_eq!(s.notice, "Comanda · POS-58 · Impreso");
        std::fs::remove_file(s.file.with_extension("txt")).unwrap();
    }

    #[test]
    fn the_screen_says_when_vendix_has_another_paper() {
        let mut s = shared(&[("USB 0416:5011", "POS-58", Roll::Mm58)]);
        let mut seen = |paper| {
            s.link.printers = vec![Configured {
                printer_key: "USB 0416:5011".into(),
                name: "Cocina".into(),
                paper_width_mm: paper,
                is_active: true,
                dpi: None,
            }];
            s.printer_view(&s.settings.printers[0]).in_vendix.unwrap()
        };
        assert_eq!(seen(58), "Cocina · 58 mm");
        assert!(seen(80).starts_with("Cocina · 80 mm. No es el mismo papel"));
    }

    #[test]
    fn a_sheet_for_a_printer_that_is_not_here_never_goes_anywhere() {
        let mut settings = Settings::default();
        let mut add = |name: &str| settings.add("192.168.1.50:9100".into(), name.into(), Roll::Mm58, None);
        assert!(add("Red").is_ok());
        assert!(add("Otra").is_err());
        assert_eq!(settings.printers[0].address(), "192.168.1.50:9100".parse().ok());
        assert_eq!(settings.printers[0].connection(), "network");
        assert!(settings.printer("Cocina").is_none());
    }
}
