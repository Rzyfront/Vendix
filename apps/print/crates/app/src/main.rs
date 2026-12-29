//! Vendix Print para Windows: ícono junto al reloj, ventana, vínculo con Vendix e
//! impresión. Cada cosa que puede tardar vive en su hilo (`link`, `worker`,
//! `survey`); este solo atiende la ventana.
#![windows_subsystem = "windows"]

mod autostart;
mod design;
mod http;
mod link;
mod selftest;
mod spooler;
mod survey;
mod system;
mod worker;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::SystemTime;
use survey::{Ask, Survey};
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Window, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use vendix_print_core::agent::{Note, State};
use vendix_print_core::api::{Me, Reported};
use vendix_print_core::config::{Choice, Settings};
use vendix_print_core::job::{DocKind, Job, Opinion, Record, Target, Via, network};
use vendix_print_core::journal::Journal;
use vendix_print_core::layout::{paper_warning, roll_of};
use vendix_print_core::mono::png_rgba;
use vendix_print_core::paper::Dpi;
use vendix_print_core::report::{self, Machine};
use vendix_print_core::server::Server;
use vendix_print_core::sheet::MAX_ROLL_MM;
use worker::{Order, Reply, SheetOrder};
use wry::{WebContext, WebView, WebViewBuilder};

const ICON: &[u8] = include_bytes!("../../../assets/icono-32.png");
const PAGE: &str = include_str!("ui.html");
const TITLE: &str = "Vendix Print";
const WEBVIEW_URL: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

enum Signal {
    Show,
    Quit,
    Page(String),
    Tested(Record),
    Route(String, String),
    Survey(Survey),
    Link(State, Vec<Note>),
}

/// Lo que pide la ventana.
#[derive(Deserialize)]
#[serde(tag = "tipo", rename_all = "lowercase")]
enum Request {
    Listo,
    Actualizar,
    Vincular {
        codigo: String,
    },
    Desvincular,
    Imprimir {
        id: String,
        doc: DocKind,
        via: Via,
    },
    Agregar {
        ip: String,
        puerto: String,
    },
    Quitar {
        id: String,
    },
    Ajustar {
        id: String,
        ajuste: Choice,
    },
    Inicio {
        activo: bool,
    },
    Opinar {
        numero: u32,
        opinion: Opinion,
        comentario: String,
    },
    Reporte,
}

#[derive(Serialize)]
struct PrinterView {
    id: String,
    nombre: String,
    detalle: String,
    estado: String,
    lista: bool,
    red: bool,
    /// Cómo la llama la tienda y qué papel le puso, si está vinculada.
    vendix: Option<String>,
    /// «203 dpi, 576 puntos, 48 letras por renglón».
    cabezal: String,
    #[serde(flatten)]
    ajuste: Choice,
}

#[derive(Serialize)]
struct LinkView<'a> {
    vinculado: bool,
    conectado: bool,
    esperando: bool,
    tienda: &'a str,
    equipo: &'a str,
    problema: &'a str,
    pendientes: usize,
}

#[derive(Serialize)]
struct LineView<'a> {
    fecha: &'a str,
    texto: &'a str,
    mal: bool,
}

#[derive(Serialize)]
struct View<'a> {
    version: &'a str,
    enlace: LinkView<'a>,
    registro: Vec<LineView<'a>>,
    buscando: bool,
    impresoras: Vec<PrinterView>,
    pruebas: &'a [Record],
    ocupado: usize,
    inicio: bool,
    aviso: &'a str,
    falla: bool,
}

/// El orden importa: la página se cierra antes que su ventana.
struct Screen {
    page: WebView,
    window: Window,
    _context: WebContext,
}

/// Lo que necesita saber quien imprime sin preguntarle a la ventana, que puede
/// estar detenida en un cuadro de «Guardar como».
struct Wiring {
    networks: Vec<String>,
    choices: BTreeMap<String, Choice>,
}

impl From<&Settings> for Wiring {
    fn from(s: &Settings) -> Self {
        Self {
            networks: s.network.clone(),
            choices: s.choices.clone(),
        }
    }
}

type SharedWiring = Arc<Mutex<Wiring>>;

struct App {
    data: PathBuf,
    wiring: SharedWiring,
    journal: Journal,
    state: State,
    pairing: bool,
    surveying: bool,
    survey: Sender<Ask>,
    link: Sender<link::Msg>,
    settings: Settings,
    printers: Vec<spooler::WinPrinter>,
    health: BTreeMap<String, (bool, String)>,
    /// Por dónde salió la última hoja en cada impresora de Windows.
    routes: BTreeMap<String, String>,
    pending: usize,
    autostart: bool,
    notice: String,
    failed: bool,
    orders: Sender<Order>,
    proxy: EventLoopProxy<Signal>,
    screen: Option<Screen>,
}

/// Aviso fuera de la ventana, para cuando esta no pudo abrir.
fn alert(text: &str) {
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title(TITLE)
        .set_description(text)
        .show();
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "--autoprueba") {
        std::process::exit(selftest::run(&args[1..]));
    }
    let pairing = args.first().is_some_and(|a| a == "--vincular");
    let background = autostart::launched_by_windows();
    let result = match system::SingleInstance::acquire(!background && !pairing) {
        // Con la app abierta se vincula desde su ventana.
        Ok(None) => std::process::exit(if pairing { 4 } else { 0 }),
        Ok(Some(instance)) => system::data_dir().map(|data| (instance, data)),
        Err(e) => Err(e),
    };
    match result {
        Ok((_instance, data)) if pairing => {
            let code = args.get(1).map(String::as_str).unwrap_or_default();
            let linked = load_settings(&data).and_then(|s| link::pair_once(&setup(&data, &s), code, &system::now()));
            std::process::exit(i32::from(linked.is_err()));
        }
        Ok((instance, data)) => run(instance, data, background),
        Err(e) => alert(&e),
    }
}

fn settings_file(data: &Path) -> PathBuf {
    data.join("ajustes.json")
}

/// Los ajustes, con el identificador de esta instalación ya guardado.
fn load_settings(data: &Path) -> Result<Settings, String> {
    let mut s = Settings::load(&settings_file(data));
    if s.installation_id.is_empty() {
        s.installation_id = system::new_id()?;
        s.save(&settings_file(data))?;
    }
    Ok(s)
}

fn setup(data: &Path, settings: &Settings) -> link::Setup {
    link::Setup {
        host: Arc::new(link::Windows),
        data: data.to_owned(),
        me: Me {
            installation_id: settings.installation_id.clone(),
            name: system::computer_name(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            os_version: system::windows_version(),
        },
        server: Server::choose(&settings.server),
    }
}

/// Une los dos hilos: las hojas del vínculo van a la impresora y lo que pasó con
/// ellas vuelve al vínculo, sin pasar por la ventana.
fn connect(
    data: &Path,
    settings: &Settings,
    wiring: SharedWiring,
    send: impl Fn(Signal) + Clone + Send + 'static,
) -> (Sender<Order>, Sender<link::Msg>) {
    let back: Arc<Mutex<Option<Sender<link::Msg>>>> = Arc::default();
    let orders = worker::spawn(data.to_owned(), {
        let (back, send) = (back.clone(), send.clone());
        move |reply| {
            let message = match reply {
                Reply::Tested(record) => return send(Signal::Tested(record)),
                Reply::Route(id, note) => return send(Signal::Route(id, note)),
                Reply::Sent(claim) => link::Msg::Sent(claim),
                Reply::Done(claim, outcome) => link::Msg::Done(claim, outcome),
            };
            if let Some(link) = &*back.lock().unwrap_or_else(PoisonError::into_inner) {
                let _ = link.send(message);
            }
        }
    });
    // El vínculo puede entregar una hoja apenas arranca: el camino de vuelta se
    // cierra antes de soltarlo.
    let mut return_path = back.lock().unwrap_or_else(PoisonError::into_inner);
    let link = link::spawn(
        setup(data, settings),
        {
            let orders = orders.clone();
            move |sheet| {
                let w = wiring.lock().unwrap_or_else(PoisonError::into_inner);
                let target = Target::from_key(&sheet.printer_key, &w.networks);
                let choice = w.choices.get(&target.id()).copied().unwrap_or_default();
                let _ = orders.send(Order::Sheet(SheetOrder {
                    way: choice.way(),
                    dpi: choice.dpi.or_else(|| sheet.dpi.and_then(Dpi::of)),
                    target,
                    sheet,
                    allowed_at: SystemTime::now(),
                }));
            }
        },
        move |state, notes| send(Signal::Link(state, notes)),
    );
    *return_path = Some(link.clone());
    drop(return_path);
    (orders, link)
}

fn run(instance: system::SingleInstance, data: PathBuf, background: bool) -> ! {
    let event_loop = EventLoopBuilder::<Signal>::with_user_event().build();
    let send = {
        let proxy = event_loop.create_proxy();
        move |s| {
            let _ = proxy.send_event(s);
        }
    };
    instance.listen({
        let send = send.clone();
        move || send(Signal::Show)
    });
    TrayIconEvent::set_event_handler(Some({
        let send = send.clone();
        move |e| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = e
            {
                send(Signal::Show);
            }
        }
    }));
    MenuEvent::set_event_handler(Some(Arc::new({
        let send = send.clone();
        move |e: MenuEvent| {
            send(if e.id.as_ref() == "salir" {
                Signal::Quit
            } else {
                Signal::Show
            });
        }
    })));

    // Tras una actualización o una falla vuelve sola, sin abrir la ventana.
    system::reopen_after_update(autostart::BACKGROUND_FLAG);
    let settings = load_settings(&data).unwrap_or_else(|e| {
        alert(&e);
        std::process::exit(1);
    });
    // Antes de conectar: una hoja puede llegar apenas arranca el vínculo.
    let wiring = Arc::new(Mutex::new(Wiring::from(&settings)));
    let (orders, link) = connect(&data, &settings, wiring.clone(), send.clone());
    let mut app = App {
        wiring,
        journal: Journal::open(&data.join("registro.txt")),
        state: State::default(),
        pairing: false,
        surveying: false,
        survey: survey::spawn(move |s| send(Signal::Survey(s))),
        link,
        settings,
        data,
        printers: Vec::new(),
        health: BTreeMap::new(),
        routes: BTreeMap::new(),
        pending: 0,
        autostart: false,
        notice: String::new(),
        failed: false,
        orders,
        proxy: event_loop.create_proxy(),
        screen: None,
    };
    app.first_run();

    let mut tray: Option<TrayIcon> = None;
    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                match build_tray() {
                    Ok(t) => tray = Some(t),
                    Err(e) => alert(&format!("No se pudo poner el ícono junto al reloj: {e}")),
                }
                // Sin ícono no habría cómo llegar a la app: se muestra la ventana.
                if !background || tray.is_none() {
                    app.show(target);
                }
            }
            Event::UserEvent(Signal::Show) => app.show(target),
            Event::UserEvent(Signal::Quit) => {
                tray = None;
                app.screen = None;
                *flow = ControlFlow::Exit;
            }
            Event::UserEvent(Signal::Page(message)) => app.on_page(&message),
            Event::UserEvent(Signal::Tested(record)) => app.on_tested(record),
            Event::UserEvent(Signal::Route(id, note)) => app.on_route(id, note),
            Event::UserEvent(Signal::Survey(survey)) => app.on_survey(survey),
            Event::UserEvent(Signal::Link(state, notes)) => {
                app.on_link(state, notes);
                if let Some(t) = &tray {
                    let _ = t.set_tooltip(Some(app.summary()));
                }
            }
            // Cerrar la ventana libera su memoria; la app sigue junto al reloj.
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => app.screen = None,
            _ => {}
        }
    })
}

fn build_tray() -> Result<TrayIcon, String> {
    let (rgba, w, h) = png_rgba(ICON)?;
    let icon = tray_icon::Icon::from_rgba(rgba, w, h).map_err(|e| e.to_string())?;
    let menu = Menu::with_items(&[
        &MenuItem::with_id("abrir", "Abrir Vendix Print", true, None),
        &PredefinedMenuItem::separator(),
        &MenuItem::with_id("salir", "Salir", true, None),
    ])
    .map_err(|e| e.to_string())?;
    TrayIconBuilder::new()
        .with_tooltip(TITLE)
        .with_icon(icon)
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .map_err(|e| e.to_string())
}

impl App {
    fn first_run(&mut self) {
        self.autostart = autostart::enabled();
        // La primera vez se activa solo. Después se reescribe si seguía activo,
        // por si la persona movió el archivo de carpeta.
        if !self.settings.autostart_done || (self.autostart && !autostart::is_packaged()) {
            if let Err(e) = autostart::set(true) {
                self.say(true, e);
            }
            self.settings.autostart_done = true;
            self.autostart = autostart::enabled();
            self.save();
        }
    }

    fn say(&mut self, failed: bool, text: impl Into<String>) {
        self.failed = failed;
        self.notice = text.into();
    }

    fn save(&mut self) {
        if let Err(e) = self.settings.save(&settings_file(&self.data)) {
            self.say(true, e);
        }
        self.share();
    }

    /// Pone al día a quien imprime con las impresoras y ajustes de este equipo.
    fn share(&self) {
        *self.wiring.lock().unwrap_or_else(PoisonError::into_inner) = Wiring::from(&self.settings);
    }

    /// Pide una ronda por las impresoras.
    fn look(&mut self) {
        self.surveying = self
            .survey
            .send(Ask {
                networks: self.settings.network.clone(),
                repeat: self.state.linked,
            })
            .is_ok();
    }

    /// Para el ícono junto al reloj.
    fn summary(&self) -> String {
        let s = &self.state;
        let text = match (s.linked, s.online) {
            (false, _) => format!("{TITLE} · Sin vincular"),
            (true, true) => format!("{TITLE} · Conectado a {}", s.store),
            (true, false) => format!("{TITLE} · Sin conexión con Vendix"),
        };
        // Windows corta el texto del ícono en 127 letras.
        text.chars().take(120).collect()
    }

    fn order(&mut self, order: Order) {
        self.pending += 1;
        if self.orders.send(order).is_err() {
            self.pending = 0;
            self.say(
                true,
                "La parte que imprime se detuvo. Cierra Vendix Print desde el reloj y ábrelo de nuevo.",
            );
        }
    }

    fn show(&mut self, target: &EventLoopWindowTarget<Signal>) {
        if let Some(s) = &self.screen {
            s.window.set_minimized(false);
            s.window.set_visible(true);
            s.window.set_focus();
            return;
        }
        match self.build_screen(target) {
            Ok(s) => self.screen = Some(s),
            Err(e) if wry::webview_version().is_err() => {
                alert(&format!(
                    "A este Windows le falta un componente gratuito de Microsoft (WebView2).\n\nInstálalo desde:\n{WEBVIEW_URL}\n\nLuego abre Vendix Print otra vez.\n\n{e}"
                ));
            }
            Err(e) => alert(&format!("No se pudo abrir la ventana: {e}")),
        }
    }

    fn build_screen(&self, target: &EventLoopWindowTarget<Signal>) -> Result<Screen, String> {
        let (rgba, w, h) = png_rgba(ICON)?;
        let icon = tao::window::Icon::from_rgba(rgba, w, h).map_err(|e| e.to_string())?;
        let window = WindowBuilder::new()
            .with_title(TITLE)
            .with_window_icon(Some(icon))
            .with_inner_size(LogicalSize::new(760.0, 720.0))
            .with_min_inner_size(LogicalSize::new(420.0, 480.0))
            .build(target)
            .map_err(|e| e.to_string())?;
        let mut context = WebContext::new(Some(self.data.join("ventana")));
        let proxy = self.proxy.clone();
        let page = WebViewBuilder::new_with_web_context(&mut context)
            .with_html(PAGE)
            .with_ipc_handler(move |r| {
                let _ = proxy.send_event(Signal::Page(r.into_body()));
            })
            .build(&window)
            .map_err(|e| e.to_string())?;
        Ok(Screen {
            page,
            window,
            _context: context,
        })
    }

    fn on_page(&mut self, message: &str) {
        let Ok(request) = serde_json::from_str::<Request>(message) else {
            return;
        };
        // Al abrir la ventana se conserva el aviso de lo que falló al arrancar.
        if !matches!(request, Request::Listo) {
            self.say(false, "");
        }
        match request {
            Request::Listo | Request::Actualizar => self.look(),
            Request::Vincular { codigo } => {
                self.pairing = self.link.send(link::Msg::Pair(codigo)).is_ok();
                if !self.pairing {
                    self.say(
                        true,
                        "No se pudo abrir la cola de impresión. Cierra Vendix Print y ábrelo de nuevo.",
                    );
                }
            }
            Request::Desvincular => {
                let _ = self.link.send(link::Msg::Unlink);
            }
            Request::Imprimir { id, doc, via } => {
                if let Some(target) = Target::from_id(&id) {
                    let choice = self.choice(&id);
                    let job = Job {
                        number: self.settings.next_number(),
                        doc,
                        via,
                        roll: choice.roll,
                        charset: choice.charset,
                        dpi: self.dpi(&target),
                        target,
                        way: choice.way(),
                        date: system::now(),
                    };
                    self.save();
                    self.order(Order::Test(job));
                }
            }
            Request::Agregar { ip, puerto } => {
                let added = network(&ip, &puerto).and_then(|t| self.settings.add_network(&t));
                match added {
                    Ok(()) => {
                        self.save();
                        self.look();
                    }
                    Err(e) => self.say(true, e),
                }
            }
            Request::Quitar { id } => {
                self.settings.remove_network(&id);
                self.health.remove(&id);
                self.save();
                self.look();
            }
            Request::Ajustar { id, ajuste } => {
                self.settings.choices.insert(id, ajuste);
                self.save();
            }
            Request::Inicio { activo } => {
                if let Err(e) = autostart::choose(activo) {
                    self.say(true, e);
                }
                self.autostart = autostart::enabled();
            }
            Request::Opinar {
                numero,
                opinion,
                comentario,
            } => {
                if let Some(r) = self.settings.records.iter_mut().find(|r| r.number == numero) {
                    r.opinion = opinion;
                    r.comment = comentario;
                    self.save();
                }
            }
            Request::Reporte => self.save_report(),
        }
        self.refresh();
    }

    fn on_tested(&mut self, record: Record) {
        self.pending = self.pending.saturating_sub(1);
        match &record.error {
            Some(e) => self.say(true, format!("Prueba {}: {e}", record.number)),
            None => self.say(
                false,
                format!("Prueba {} enviada. Mira el papel y marca cómo salió.", record.number),
            ),
        }
        self.settings.add_record(record);
        self.save();
        self.refresh();
    }

    /// Al registro solo va cuando cambia de vía: con cada hoja lo llenaría.
    fn on_route(&mut self, id: String, note: String) {
        let way = |n: &str| n.split(". ").next().unwrap_or_default().to_owned();
        if self.routes.get(&id).is_none_or(|last| way(last) != way(&note)) {
            let name = id.strip_prefix("win:").unwrap_or(&id);
            let text = format!("{name} · {note}");
            self.journal.add(&system::now(), Note { bad: false, text });
            self.refresh();
        }
        self.routes.insert(id, note);
    }

    fn on_survey(&mut self, survey: Survey) {
        self.surveying = false;
        match survey.windows {
            Ok(list) => {
                self.printers = list;
                self.health = survey
                    .networks
                    .into_iter()
                    .map(|(id, ok, text)| (id, (ok, text)))
                    .collect();
                let _ = self.link.send(link::Msg::Printers(self.reported()));
            }
            // Una lista a medias marcaría como perdidas las que sí están.
            Err(e) => self.say(true, e),
        }
        self.refresh();
    }

    fn on_link(&mut self, state: State, notes: Vec<Note>) {
        self.pairing = false;
        let changed = state.linked != self.state.linked;
        self.state = state;
        for note in notes {
            self.say(note.bad, note.text.clone());
            self.journal.add(&system::now(), note);
        }
        if changed {
            self.look();
        }
        self.refresh();
    }

    /// Las impresoras de este equipo, como se le informan a Vendix.
    fn reported(&self) -> Vec<Reported> {
        let installed = self.printers.iter().filter(|p| !is_virtual(p)).map(|p| {
            let target = Target::Windows(p.name.clone());
            let id = target.id();
            let choice = self.choice(&id);
            let paper_width_mm = choice.roll.paper_mm();
            // En Vendix se elige el papel; aquí solo se avisa si no cuadra.
            let configured = self
                .configured(&target.key())
                .map_or(paper_width_mm, |c| c.paper_width_mm);
            let warning = p
                .page
                .filter(|_| !choice.direct)
                .and_then(|d| paper_warning(d, configured));
            Reported {
                key: target.key(),
                name: p.name.clone(),
                connection: "windows",
                paper_width_mm,
                is_available: p.ready,
                status_message: if p.ready { warning } else { Some(p.status.clone()) },
            }
        });
        let network = self.settings.network.iter().filter_map(|id| {
            let target = Target::from_id(id)?;
            let (ready, text) = self.health.get(id).cloned()?;
            Some(Reported {
                key: target.key(),
                name: target.label(),
                connection: "network",
                paper_width_mm: self.choice(id).roll.paper_mm(),
                is_available: ready,
                status_message: Some(text),
            })
        });
        installed.chain(network).collect()
    }

    /// Lo que la persona eligió para esa impresora o, si no ha tocado nada, el
    /// rollo que dice su controlador.
    fn choice(&self, id: &str) -> Choice {
        self.settings.choices.get(id).copied().unwrap_or_else(|| {
            let installed = |p: &&spooler::WinPrinter| Target::Windows(p.name.clone()).id() == id;
            Choice {
                roll: roll_of(self.printers.iter().find(installed).and_then(|p| p.page)),
                ..Choice::default()
            }
        })
    }

    /// La resolución elegida aquí o, si no, en Vendix. `None`: automática.
    fn dpi(&self, target: &Target) -> Option<Dpi> {
        let in_vendix = || self.configured(&target.key())?.dpi.and_then(Dpi::of);
        self.choice(&target.id()).dpi.or_else(in_vendix)
    }

    /// Lo que se usaría ahora con el papel de la prueba.
    fn head(&self, target: &Target) -> String {
        let installed = self
            .printers
            .iter()
            .find(|p| Target::Windows(p.name.clone()) == *target);
        let paper_mm = self.choice(&target.id()).roll.paper_mm();
        worker::head_of(paper_mm, self.dpi(target), installed).label()
    }

    fn configured(&self, key: &str) -> Option<&vendix_print_core::api::Configured> {
        self.state.printers.iter().find(|c| c.printer_key == key)
    }

    /// «Cocina · 80 mm», como la tienda la ve.
    fn in_vendix(&self, key: &str) -> Option<String> {
        let c = self.configured(key)?;
        let off = if c.is_active { "" } else { " · apagada" };
        let paper = if c.paper_width_mm > MAX_ROLL_MM {
            "hojas".to_owned()
        } else {
            format!("{} mm", c.paper_width_mm)
        };
        Some(format!("{} · {paper}{off}", c.name))
    }

    fn views(&self) -> Vec<PrinterView> {
        let installed = self.printers.iter().filter(|p| !is_virtual(p)).map(|p| {
            let target = Target::Windows(p.name.clone());
            let id = target.id();
            PrinterView {
                nombre: p.name.clone(),
                detalle: format!("{} · {}", p.driver, p.port),
                estado: p.status.clone(),
                lista: p.ready,
                red: false,
                vendix: self.in_vendix(&p.name),
                cabezal: self.head(&target),
                ajuste: self.choice(&id),
                id,
            }
        });
        let network = self.settings.network.iter().filter_map(|id| {
            let (lista, estado) = self
                .health
                .get(id)
                .cloned()
                .unwrap_or_else(|| (true, "Sin revisar".into()));
            let target = Target::from_id(id)?;
            Some(PrinterView {
                nombre: target.label(),
                detalle: "Agregada por dirección, sin instalar en Windows".into(),
                estado,
                lista,
                red: true,
                vendix: self.in_vendix(&target.key()),
                cabezal: self.head(&target),
                ajuste: self.choice(id),
                id: id.clone(),
            })
        });
        installed.chain(network).collect()
    }

    fn refresh(&self) {
        let Some(screen) = &self.screen else { return };
        let view = View {
            version: env!("CARGO_PKG_VERSION"),
            enlace: LinkView {
                vinculado: self.state.linked,
                conectado: self.state.online,
                esperando: self.pairing,
                tienda: &self.state.store,
                equipo: &self.state.name,
                problema: &self.state.problem,
                pendientes: self.state.open_sheets,
            },
            registro: self
                .journal
                .recent()
                .map(|(date, note)| LineView {
                    fecha: date,
                    texto: &note.text,
                    mal: note.bad,
                })
                .collect(),
            buscando: self.surveying,
            impresoras: self.views(),
            pruebas: &self.settings.records,
            ocupado: self.pending,
            inicio: self.autostart,
            aviso: &self.notice,
            falla: self.failed,
        };
        if let Ok(json) = serde_json::to_string(&view) {
            let _ = screen.page.evaluate_script(&format!("pintar({json})"));
        }
    }

    fn save_report(&mut self) {
        let mut printers: Vec<String> = self
            .printers
            .iter()
            .map(|p| {
                let page = p.page.map_or("sin medidas".into(), |g| {
                    format!(
                        "papel {} × {} mm, imprime {} mm",
                        g.paper_width_mm, g.paper_height_mm, g.printable_width_mm
                    )
                });
                let target = Target::Windows(p.name.clone());
                let head = format!("{} dpi según Windows; se usan {}", p.dpi, self.head(&target));
                let last = self.routes.get(&target.id());
                let last = last.map_or("sin hojas desde que abrió".into(), |n| format!("última hoja: {n}"));
                format!(
                    "{} | {} | {} | {} | {page} | {head} | {last}",
                    p.name, p.driver, p.port, p.status
                )
            })
            .collect();
        for id in &self.settings.network {
            let state = self.health.get(id).map_or("Sin revisar", |h| h.1.as_str());
            let head = Target::from_id(id).map_or(String::new(), |t| self.head(&t));
            printers.push(format!("{id} | {state} | {head}"));
        }
        let date = system::now();
        let machine = Machine {
            app: env!("CARGO_PKG_VERSION").into(),
            windows: system::windows_version(),
            webview: wry::webview_version().unwrap_or_else(|_| "no instalado".into()),
            install: if autostart::is_packaged() {
                "instalada como paquete"
            } else {
                "archivo .exe"
            }
            .into(),
            autostart: self.autostart,
            printers,
            link: self.summary(),
            journal: self
                .journal
                .recent()
                .map(|(date, n)| format!("{date} · {}{}", if n.bad { "ERROR · " } else { "" }, n.text))
                .collect(),
            date: date.clone(),
        };
        let name = format!("reporte-vendix-print-{}.txt", date.replace(':', "").replace(' ', "-"));
        let mut dialog = rfd::FileDialog::new()
            .set_title("Guardar reporte")
            .add_filter("Texto", &["txt"])
            .set_file_name(name);
        if let Some(s) = &self.screen {
            dialog = dialog.set_parent(&s.window);
        }
        let Some(path) = dialog.save_file() else { return };
        match std::fs::write(&path, report::render(&machine, &self.settings.records)) {
            Ok(()) => self.say(false, format!("Reporte guardado en {}", path.display())),
            Err(e) => self.say(true, format!("No se pudo guardar el reporte: {e}")),
        }
    }
}

/// PDF, XPS, OneNote y fax: piden un archivo o no gastan papel.
fn is_virtual(p: &spooler::WinPrinter) -> bool {
    ["PORTPROMPT:", "SHRFAX:", "NUL:"].contains(&p.port.to_uppercase().as_str())
}
