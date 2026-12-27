//! Documentos de prueba. Todos los datos son inventados.

#[derive(Clone, Debug)]
pub struct Item {
    pub qty: u32,
    pub name: &'static str,
    pub detail: Option<&'static str>,
    pub note: Option<&'static str>,
    pub total: &'static str,
}

#[derive(Clone, Debug)]
pub struct Ticket {
    /// Identifica la hoja al compararlas («Prueba 3 · Rápida · 80 mm»).
    pub mark: String,
    pub store: &'static str,
    pub header: Vec<&'static str>,
    pub number: &'static str,
    pub date: String,
    pub customer: Vec<&'static str>,
    pub items: Vec<Item>,
    /// (texto, valor, destacado)
    pub totals: Vec<(&'static str, &'static str, bool)>,
    pub qr: &'static str,
    pub qr_caption: &'static str,
    pub footer: Vec<&'static str>,
}

#[derive(Clone, Debug)]
pub struct Kitchen {
    pub mark: String,
    pub station: &'static str,
    /// (nombre, valor)
    pub fields: Vec<(&'static str, String)>,
    pub items: Vec<Item>,
    pub notes: &'static str,
    pub qr: &'static str,
}

#[derive(Clone, Debug)]
pub enum Document {
    Ticket(Ticket),
    Kitchen(Kitchen),
}

pub fn sample_ticket(mark: String, date: String) -> Document {
    Document::Ticket(Ticket {
        mark,
        store: "Cafetería El Ñandú",
        header: vec![
            "Tienda de prueba S.A.S.",
            "NIT / RUT: 900.123.456-7",
            "Calle 10 # 5-20, Bogotá D.C.",
            "Teléfono: 601 555 0000",
        ],
        number: "#POS-1002",
        date,
        customer: vec!["Consumidor Final", "NIT / CC: 222.222.222.222"],
        items: vec![
            Item {
                qty: 2,
                name: "Café con leche",
                detail: Some("Tamaño grande · Azúcar aparte"),
                note: None,
                total: "$14.000",
            },
            Item {
                qty: 1,
                name: "Piña colada sin alcohol",
                detail: None,
                note: Some("Sin hielo"),
                total: "$12.500",
            },
            Item {
                qty: 3,
                name: "Empanada de pollo y champiñón",
                detail: Some("Ají extra"),
                note: None,
                total: "$13.500",
            },
        ],
        totals: vec![
            ("Subtotal:", "$40.000", false),
            ("Descuento:", "-$5.000", false),
            ("Total:", "$35.000", true),
            ("Método de pago:", "Efectivo", false),
            ("Efectivo recibido:", "$50.000", false),
            ("Cambio / Vuelto:", "$15.000", false),
        ],
        qr: "https://vendix.online",
        qr_caption: "Escanéalo: debe abrir vendix.online",
        footer: vec![
            "¡Gracias por su compra! ¿Volverá mañana?",
            "Documento de prueba, sin valor comercial.",
            "Generado por Vendix",
        ],
    })
}

pub fn sample_kitchen(mark: String, date: String) -> Document {
    Document::Kitchen(Kitchen {
        mark,
        station: "COCINA CALIENTE",
        fields: vec![
            ("Mesa", "Mesa 04 · Terraza".into()),
            ("Mesero", "Persona de prueba".into()),
            ("Hora", date),
        ],
        items: vec![
            Item {
                qty: 2,
                name: "Bandeja paisa",
                detail: Some("Término medio · Con ají"),
                note: Some("Sin cebolla, alérgico al maní"),
                total: "",
            },
            Item {
                qty: 1,
                name: "Ñoquis de plátano",
                detail: None,
                note: None,
                total: "",
            },
            Item {
                qty: 1,
                name: "Jugo de maracuyá",
                detail: Some("En agua"),
                note: Some("Poca azúcar"),
                total: "",
            },
        ],
        notes: "Sacar todo junto, por favor.",
        qr: "https://vendix.online",
    })
}
