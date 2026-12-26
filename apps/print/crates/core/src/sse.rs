//! Lee los avisos en vivo (`text/event-stream`) a medida que llegan.

use serde_json::Value;

#[derive(Default)]
pub struct Reader {
    pending: Vec<u8>,
    data: String,
}

impl Reader {
    /// Recibe un pedazo de la conexión, que puede partir un renglón en cualquier
    /// punto, y devuelve los `type` de los avisos que quedaron completos.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(bytes);
        let mut out = Vec::new();
        while let Some(end) = self.pending.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\r', '\n']);
            if let Some(data) = line.strip_prefix("data:") {
                self.data.push_str(data.trim_start());
            } else if line.is_empty() && !self.data.is_empty() {
                let event: Value = serde_json::from_str(&self.data).unwrap_or(Value::Null);
                self.data.clear();
                if let Some(kind) = event["type"].as_str() {
                    out.push(kind.to_owned());
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_events_cut_anywhere() {
        let text = "\nid: 1\ndata: {\"type\":\"jobs\"}\n\nid: 2\r\ndata: {\"type\":\"config\",\"nuevo\":1}\r\n\r\n: nota\ndata: basura\n\n";
        let whole = Reader::default().push(text.as_bytes());
        assert_eq!(whole, ["jobs", "config"]);
        let mut r = Reader::default();
        let parts: Vec<String> = text.as_bytes().chunks(1).flat_map(|c| r.push(c)).collect();
        assert_eq!(parts, whole);
    }

    #[test]
    fn an_unfinished_event_waits() {
        let mut r = Reader::default();
        assert!(r.push(b"data: {\"type\":\"ping\"}\n").is_empty());
        assert_eq!(r.push(b"\n"), ["ping"]);
    }
}
