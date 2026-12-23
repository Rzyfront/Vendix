//! Vendix Print para Windows: ícono junto al reloj, ventana de pruebas e impresión.
#![windows_subsystem = "windows"]

mod autostart;
mod design;
mod selftest;
mod spooler;
mod system;
mod worker;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::Sender;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Window, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use vendix_print_core::config::{Choice, Settings};
use vendix_print_core::job::{DocKind, Job, Opinion, Record, Target, Via, network};
use vendix_print_core::mono::png_rgba;
use vendix_print_core::report::{self, Machine};
use worker::{Order, Reply};
use wry::{WebContext, WebView, WebViewBuilder};

const ICON: &[u8] = include_bytes!("../../../assets/icono-32.png");
const PAGE: &str = include_str!("ui.html");
const TITLE: &str = "Vendix Print";
const WEBVIEW_URL: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

enum Signal {
    Show,
    Quit,
    Page(String),
    Worker(Reply),
}

/// Lo que pide la ventana.
#[derive(Deserialize)]
#[serde(tag = "tipo", rename_all = "lowercase")]
enum Request {
    Listo,
    Actualizar,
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
    Revisar {
        id: String,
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
    #[serde(flatten)]
    ajuste: Choice,
}

#[derive(Serialize)]
struct View<'a> {
    version: &'a str,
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

struct App {
    data: PathBuf,
    settings: Settings,
    printers: Vec<spooler::WinPrinter>,
    health: BTreeMap<String, (bool, String)>,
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
    let background = autostart::launched_by_windows();
    let result = match system::SingleInstance::acquire(!background) {
        Ok(None) => return,
        Ok(Some(instance)) => system::data_dir().map(|data| (instance, data)),
        Err(e) => Err(e),
    };
    match result {
        Ok((instance, data)) => run(instance, data, background),
        Err(e) => alert(&e),
    }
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

    let orders = worker::spawn(data.clone(), {
        let send = send.clone();
        move |r| send(Signal::Worker(r))
    });
    let mut app = App {
        settings: Settings::load(&data.join("ajustes.json")),
        data,
        printers: Vec::new(),
        health: BTreeMap::new(),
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
            Event::UserEvent(Signal::Worker(reply)) => app.on_worker(reply),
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
        if let Err(e) = self.settings.save(&self.data.join("ajustes.json")) {
            self.say(true, e);
        }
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
        self.say(false, "");
        match request {
            Request::Listo | Request::Actualizar => self.order(Order::List),
            Request::Imprimir { id, doc, via } => {
                if let Some(target) = Target::from_id(&id) {
                    let choice = self.settings.choice(&id);
                    let job = Job {
                        number: self.settings.next_number(),
                        doc,
                        via,
                        roll: choice.roll,
                        charset: choice.charset,
                        target,
                        date: system::now(),
                    };
                    self.save();
                    self.order(Order::Print(job));
                }
            }
            Request::Agregar { ip, puerto } => {
                let added = network(&ip, &puerto).and_then(|t| self.settings.add_network(&t).map(|()| t));
                match added {
                    Ok(t) => {
                        self.save();
                        self.order(Order::Check(t));
                    }
                    Err(e) => self.say(true, e),
                }
            }
            Request::Quitar { id } => {
                self.settings.remove_network(&id);
                self.health.remove(&id);
                self.save();
            }
            Request::Ajustar { id, ajuste } => {
                self.settings.choices.insert(id, ajuste);
                self.save();
            }
            Request::Revisar { id } => {
                if let Some(t) = Target::from_id(&id) {
                    self.order(Order::Check(t));
                }
            }
            Request::Inicio { activo } => {
                if let Err(e) = autostart::set(activo) {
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

    fn on_worker(&mut self, reply: Reply) {
        self.pending = self.pending.saturating_sub(1);
        match reply {
            Reply::Printers(Ok(list)) => {
                self.health.retain(|id, _| id.starts_with("red:"));
                self.printers = list;
            }
            Reply::Printers(Err(e)) => self.say(true, e),
            Reply::Health(target, ready, text) => {
                self.health.insert(target.id(), (ready, text));
            }
            Reply::Printed(record) => {
                match &record.error {
                    Some(e) => self.say(true, format!("Prueba {}: {e}", record.number)),
                    None => self.say(
                        false,
                        format!("Prueba {} enviada. Mira el papel y marca cómo salió.", record.number),
                    ),
                }
                self.settings.add_record(record);
                self.save();
            }
        }
        self.refresh();
    }

    fn views(&self) -> Vec<PrinterView> {
        let installed = self.printers.iter().filter(|p| !is_virtual(p)).map(|p| {
            let id = Target::Windows(p.name.clone()).id();
            let (lista, estado) = self
                .health
                .get(&id)
                .cloned()
                .unwrap_or_else(|| (p.ready, p.status.clone()));
            PrinterView {
                nombre: p.name.clone(),
                detalle: format!("{} · {}", p.driver, p.port),
                estado,
                lista,
                red: false,
                ajuste: self.settings.choice(&id),
                id,
            }
        });
        let network = self.settings.network.iter().filter_map(|id| {
            let (lista, estado) = self
                .health
                .get(id)
                .cloned()
                .unwrap_or_else(|| (true, "Sin revisar".into()));
            Some(PrinterView {
                nombre: Target::from_id(id)?.label(),
                detalle: "Agregada por dirección, sin instalar en Windows".into(),
                estado,
                lista,
                red: true,
                ajuste: self.settings.choice(id),
                id: id.clone(),
            })
        });
        installed.chain(network).collect()
    }

    fn refresh(&self) {
        let Some(screen) = &self.screen else { return };
        let view = View {
            version: env!("CARGO_PKG_VERSION"),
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
                    format!("papel {} mm, imprime {} mm", g.paper_width_mm, g.printable_width_mm)
                });
                format!("{} | {} | {} | {} | {page}", p.name, p.driver, p.port, p.status)
            })
            .collect();
        for id in &self.settings.network {
            let state = self.health.get(id).map_or("Sin revisar", |h| h.1.as_str());
            printers.push(format!("{id} | {state}"));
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
