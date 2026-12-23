//! El único que imprime: un hilo que hace un trabajo a la vez, por cualquiera de
//! las dos vías. Cambiar de vía es cambiar `Job::via`, nada más.

use crate::design::{Engine, pump, rasterize};
use crate::spooler::{self, WinPrinter};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};
use vendix_print_core::job::{Job, Measures, Record, Target, Via};
use vendix_print_core::layout::page_layout;
use vendix_print_core::mono::Mono;
use vendix_print_core::{escpos, html, net};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};

pub const LOGO: &[u8] = include_bytes!("../../../assets/logo-prueba.png");

/// WebView2 ocupa memoria: se cierra tras este rato sin imprimir.
const KEEP_ENGINE: Duration = Duration::from_secs(5 * 60);
const QUEUE_LIMIT: Duration = Duration::from_secs(12);

pub enum Order {
    List,
    Check(Target),
    Print(Job),
}

pub enum Reply {
    Printers(Result<Vec<WinPrinter>, String>),
    /// Impresora, si está lista y cómo está.
    Health(Target, bool, String),
    Printed(Record),
}

pub fn spawn(data: PathBuf, reply: impl Fn(Reply) + Send + 'static) -> Sender<Order> {
    let (tx, rx) = channel();
    std::thread::spawn(move || Worker::new(data).run(&rx, reply));
    tx
}

pub struct Worker {
    data: PathBuf,
    engine: Option<Engine>,
    printers: Vec<WinPrinter>,
}

fn ms(since: Instant) -> u64 {
    since.elapsed().as_millis() as u64
}

impl Worker {
    /// Se crea y se usa en el mismo hilo: WebView2 lo exige.
    pub fn new(data: PathBuf) -> Self {
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        Self {
            data: data.join("impresion"),
            engine: None,
            printers: Vec::new(),
        }
    }

    fn run(mut self, rx: &Receiver<Order>, reply: impl Fn(Reply)) {
        let mut last = Instant::now();
        loop {
            // Sin WebView2 abierto el hilo duerme del todo.
            let order = if self.engine.is_some() {
                match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(o) => o,
                    Err(RecvTimeoutError::Disconnected) => return,
                    Err(RecvTimeoutError::Timeout) => {
                        pump(Duration::ZERO);
                        if last.elapsed() > KEEP_ENGINE {
                            self.engine = None;
                        }
                        continue;
                    }
                }
            } else {
                match rx.recv() {
                    Ok(o) => o,
                    Err(_) => return,
                }
            };
            reply(match order {
                Order::List => Reply::Printers(self.list()),
                Order::Check(target) => {
                    let (ready, text) = self.check(&target);
                    Reply::Health(target, ready, text)
                }
                Order::Print(job) => Reply::Printed(self.print(&job)),
            });
            last = Instant::now();
        }
    }

    pub fn list(&mut self) -> Result<Vec<WinPrinter>, String> {
        self.printers = spooler::list()?;
        Ok(self.printers.clone())
    }

    fn check(&mut self, target: &Target) -> (bool, String) {
        match target {
            Target::Network(ip, port) => match net::check(*ip, *port) {
                Ok(h) => (h.can_print(), h.label().into()),
                Err(e) => (false, e),
            },
            Target::Windows(name) => match self.list() {
                Ok(all) => all
                    .into_iter()
                    .find(|p| p.name == *name)
                    .map_or((false, "Ya no está en Windows".into()), |p| (p.ready, p.status)),
                Err(e) => (false, e),
            },
        }
    }

    pub fn print(&mut self, job: &Job) -> Record {
        let result = match job.via {
            Via::Rapida => self.fast(job),
            Via::Diseno => self.design(job),
        };
        if result.is_err() {
            // Tras un fallo, la siguiente prueba arranca con un WebView2 nuevo.
            self.engine = None;
        }
        Record::new(job, result)
    }

    fn fast(&mut self, job: &Job) -> Result<Measures, String> {
        let start = Instant::now();
        let bytes = escpos::render(&job.document(), job.roll, job.charset, &Mono::from_png(LOGO)?)?;
        let m = Measures {
            prepare_ms: ms(start),
            ..Default::default()
        };
        deliver(job, &bytes, m)
    }

    fn design(&mut self, job: &Job) -> Result<Measures, String> {
        let start = Instant::now();
        let mut m = Measures::default();
        let driver = match &job.target {
            Target::Windows(name) => {
                if self.printers.is_empty() {
                    self.list()?;
                }
                self.printers.iter().find(|p| p.name == *name).and_then(|p| p.page)
            }
            Target::Network(..) => None,
        };
        let layout = page_layout(job.roll, driver);
        let html = html::render(&job.document(), job.roll, layout, LOGO)?;
        if self.engine.is_none() {
            self.engine = Some(Engine::start(&self.data)?);
            m.notes
                .push(format!("Incluye {} ms de abrir WebView2 por primera vez", ms(start)));
        }
        let engine = self.engine.as_ref().expect("se acaba de abrir");
        let page = engine.load(&html, layout.page_width_mm)?;
        m.notes.push(format!(
            "Página de {:.0} × {:.0} mm, contenido de {:.0} mm",
            page.width_mm, page.height_mm, layout.content_width_mm
        ));
        match &job.target {
            Target::Windows(name) => {
                m.prepare_ms = ms(start);
                let start = Instant::now();
                if !engine.print(name, page)? {
                    m.notes
                        .push("El controlador no aceptó papel a la medida; se usó el suyo".into());
                }
                m.send_ms = ms(start);
                watch_queue(name, &mut m);
                Ok(m)
            }
            Target::Network(..) => {
                let image = rasterize(engine.pdf(page)?, job.roll.paper_dots())?.crop_center(job.roll.printable_dots());
                let bytes = escpos::render_image(&image, job.roll);
                m.prepare_ms = ms(start);
                deliver(job, &bytes, m)
            }
        }
    }
}

fn watch_queue(name: &str, m: &mut Measures) {
    match spooler::wait_queue(name, QUEUE_LIMIT) {
        Ok(t) => m.queue_ms = Some(t),
        Err(e) => m.notes.push(e),
    }
}

/// Entrega bytes ya listos a Windows o a la red.
fn deliver(job: &Job, bytes: &[u8], mut m: Measures) -> Result<Measures, String> {
    m.bytes = Some(bytes.len());
    let start = Instant::now();
    match &job.target {
        Target::Windows(name) => {
            spooler::send_raw(name, &format!("Vendix Print · {}", job.title()), bytes)?;
            m.send_ms = ms(start);
            watch_queue(name, &mut m);
        }
        Target::Network(ip, port) => {
            let health = net::send(*ip, *port, bytes)?;
            m.send_ms = ms(start);
            m.notes.push(format!("Estado: {}", health.label()));
        }
    }
    Ok(m)
}
