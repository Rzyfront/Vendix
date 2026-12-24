//! Dirección de Vendix.

pub const PRODUCTION: &str = "https://api.vendix.online/api";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Server {
    pub secure: bool,
    pub host: String,
    pub port: u16,
    /// Ruta base, sin barra al final.
    pub base: String,
}

impl Server {
    /// Solo HTTPS: el token viaja en cada petición. HTTP se acepta únicamente
    /// dentro del mismo equipo, para pruebas.
    pub fn parse(url: &str) -> Option<Self> {
        let (secure, rest) = match url.trim().split_once("://")? {
            ("https", rest) => (true, rest),
            ("http", rest) => (false, rest),
            _ => return None,
        };
        let (address, base) = rest.split_once('/').unwrap_or((rest, ""));
        let (host, port) = match address.split_once(':') {
            Some((host, port)) => (host, port.parse().ok()?),
            None => (address, if secure { 443 } else { 80 }),
        };
        let valid = !host.is_empty() && host.bytes().all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b));
        if !valid || (!secure && host != "127.0.0.1" && host != "localhost") {
            return None;
        }
        let base = base.trim_matches('/');
        Some(Self {
            secure,
            host: host.to_owned(),
            port,
            base: if base.is_empty() {
                String::new()
            } else {
                format!("/{base}")
            },
        })
    }

    /// La de los ajustes si es válida; si no, producción.
    pub fn choose(custom: &str) -> Self {
        Self::parse(custom)
            .or_else(|| Self::parse(PRODUCTION))
            .expect("la dirección de producción es válida")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_is_the_default_and_always_secure() {
        let p = Server::choose("");
        assert_eq!((p.secure, p.port, p.base.as_str()), (true, 443, "/api"));
        assert_eq!(p.host, "api.vendix.online");
        for bad in [
            "http://api.vendix.online/api",
            "ftp://x/api",
            "https://",
            "https://a@b/api",
            "nada",
        ] {
            assert_eq!(Server::choose(bad), p, "{bad}");
        }
    }

    #[test]
    fn local_servers_are_for_tests() {
        let l = Server::choose("http://127.0.0.1:8099/api/");
        assert_eq!((l.secure, l.port, l.base.as_str()), (false, 8099, "/api"));
    }
}
