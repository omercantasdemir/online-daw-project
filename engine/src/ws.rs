//! Minimal WebSocket server side (RFC 6455): handshake with an Origin check, text frames,
//! ping/pong, close. Enough for one local UI talking JSON to the engine.
//
// Kept in-house on purpose (decided 2026-12-13): the subset the UI needs (no extensions, no
// compression, client messages ≤ 4 MB), plus a plain page for the pairing code.

use anyhow::{Result, anyhow, bail};
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HEADER: usize = 16 * 1024;
const MAX_MESSAGE: usize = 4 * 1024 * 1024;

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64) * 8;
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        s.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    s
}

/// Standard base64 back to bytes (None for anything malformed).
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let s = s.trim_end_matches('=').as_bytes();
    if s.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0);
    for &c in s {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6 | v as u32) & 0xff_ffff;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

pub fn accept_key(key: &str) -> String {
    base64(&sha1(format!("{key}{GUID}").as_bytes()))
}

/// `*` matches any run of characters except `.` and `/`, e.g. `http://localhost:*` or
/// `https://*.example.com` (one label, so `a.evil.com.example.com` can't sneak in).
pub fn glob(pattern: &str, s: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == s,
        Some((head, tail)) => {
            let Some(rest) = s.strip_prefix(head) else {
                return false;
            };
            let max = rest.find(['.', '/']).unwrap_or(rest.len());
            (0..=max).any(|i| rest.is_char_boundary(i) && glob(tail, &rest[i..]))
        }
    }
}

pub struct WsConn {
    stream: TcpStream,
    buf: Vec<u8>,
    frag: Vec<u8>,
    closed: bool,
}

pub enum Event {
    Text(String),
    Closed,
}

fn respond(stream: &mut TcpStream, status: &str) {
    let _ = stream.write_all(
        format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
    );
}

/// A parsed HTTP request head.
pub struct Request {
    pub method: String,
    /// Path without the query string.
    pub path: String,
    headers: Vec<(String, String)>,
    leftover: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Reads one request head (up to 16 KB).
pub fn read_request(stream: &mut TcpStream) -> Result<Request> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1024];
    let end = loop {
        let n = stream.read(&mut byte)?;
        if n == 0 {
            bail!("closed during the request");
        }
        head.extend_from_slice(&byte[..n]);
        if let Some(i) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if head.len() > MAX_HEADER {
            respond(stream, "431 Request Header Fields Too Large");
            bail!("header too large");
        }
    };
    let text = String::from_utf8_lossy(&head[..end]).to_string();
    let mut lines = text.split("\r\n");
    let mut parts = lines.next().unwrap_or_default().split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .to_string();
    let headers = lines
        .filter_map(|l| {
            l.split_once(':')
                .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        })
        .collect();
    Ok(Request {
        method,
        path,
        headers,
        leftover: head[end..].to_vec(),
    })
}

pub fn respond_status(stream: &mut TcpStream, status: &str) {
    respond(stream, status);
}

/// A small HTML page (no caching), then the connection closes.
pub fn respond_html(stream: &mut TcpStream, html: &str) {
    let _ = stream.write_all(
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Frame-Options: DENY\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
            html.len()
        )
        .as_bytes(),
    );
}

/// Answers a WebSocket upgrade after checking Origin.
pub fn upgrade(
    mut stream: TcpStream,
    req: Request,
    origin_ok: impl Fn(Option<&str>) -> bool,
) -> Result<WsConn> {
    let origin = req.header("origin");
    if !origin_ok(origin) {
        respond(&mut stream, "403 Forbidden");
        bail!("origin not allowed: {origin:?}");
    }
    let upgrade = req.header("upgrade").unwrap_or_default();
    let version = req.header("sec-websocket-version").unwrap_or_default();
    let (true, Some(key), "13") = (
        upgrade.eq_ignore_ascii_case("websocket"),
        req.header("sec-websocket-key"),
        version,
    ) else {
        respond(&mut stream, "400 Bad Request");
        bail!("not a WebSocket upgrade");
    };
    stream.write_all(
        format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            accept_key(key)
        )
        .as_bytes(),
    )?;
    Ok(WsConn {
        stream,
        buf: req.leftover,
        frag: Vec::new(),
        closed: false,
    })
}

/// Reads the request and upgrades it if it's a GET for `path` from an allowed origin.
pub fn accept(
    mut stream: TcpStream,
    path: &str,
    origin_ok: impl Fn(Option<&str>) -> bool,
) -> Result<WsConn> {
    let req = read_request(&mut stream)?;
    if req.method != "GET" || req.path != path {
        respond(&mut stream, "404 Not Found");
        bail!("not the WebSocket path: {} {}", req.method, req.path);
    }
    upgrade(stream, req, origin_ok)
}

/// Encodes one unmasked server frame.
pub fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(payload.len() + 10);
    f.push(0x80 | opcode);
    match payload.len() {
        n if n < 126 => f.push(n as u8),
        n if n <= u16::MAX as usize => {
            f.push(126);
            f.extend_from_slice(&(n as u16).to_be_bytes());
        }
        n => {
            f.push(127);
            f.extend_from_slice(&(n as u64).to_be_bytes());
        }
    }
    f.extend_from_slice(payload);
    f
}

/// fin, opcode, payload, bytes used
type Frame = (bool, u8, Vec<u8>, usize);

/// Tries to take one frame off the front of `buf`.
fn parse(buf: &[u8]) -> Result<Option<Frame>> {
    if buf.len() < 2 {
        return Ok(None);
    }
    let fin = buf[0] & 0x80 != 0;
    let opcode = buf[0] & 0x0F;
    if buf[0] & 0x70 != 0 {
        bail!("reserved bits set");
    }
    let masked = buf[1] & 0x80 != 0;
    if !masked {
        bail!("client frames must be masked");
    }
    let (len, mut at) = match buf[1] & 0x7F {
        126 if buf.len() >= 4 => (u16::from_be_bytes([buf[2], buf[3]]) as usize, 4),
        127 if buf.len() >= 10 => (
            u64::from_be_bytes(buf[2..10].try_into().unwrap()) as usize,
            10,
        ),
        126 | 127 => return Ok(None),
        n => (n as usize, 2),
    };
    if len > MAX_MESSAGE {
        bail!("frame too large");
    }
    if buf.len() < at + 4 + len {
        return Ok(None);
    }
    let mask = [buf[at], buf[at + 1], buf[at + 2], buf[at + 3]];
    at += 4;
    let payload = buf[at..at + len]
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ mask[i % 4])
        .collect();
    Ok(Some((fin, opcode, payload, at + len)))
}

impl WsConn {
    /// Waits up to `timeout` for a message. `Ok(None)` = nothing yet.
    pub fn poll(&mut self, timeout: Duration) -> Result<Option<Event>> {
        if self.closed {
            return Ok(Some(Event::Closed));
        }
        loop {
            if let Some((fin, opcode, payload, used)) = parse(&self.buf)? {
                self.buf.drain(..used);
                match opcode {
                    0x0 | 0x1 => {
                        self.frag.extend_from_slice(&payload);
                        if self.frag.len() > MAX_MESSAGE {
                            bail!("message too large");
                        }
                        if fin {
                            let text = String::from_utf8(std::mem::take(&mut self.frag))
                                .map_err(|_| anyhow!("text isn't UTF-8"))?;
                            return Ok(Some(Event::Text(text)));
                        }
                    }
                    0x2 => bail!("binary messages aren't used"),
                    0x8 => {
                        let _ = self
                            .stream
                            .write_all(&frame(0x8, &payload[..payload.len().min(2)]));
                        self.closed = true;
                        return Ok(Some(Event::Closed));
                    }
                    0x9 => self.stream.write_all(&frame(0xA, &payload))?,
                    0xA => {}
                    _ => bail!("unknown opcode {opcode}"),
                }
                continue;
            }
            self.stream
                .set_read_timeout(Some(timeout.max(Duration::from_millis(1))))?;
            let mut chunk = [0u8; 8192];
            match self.stream.read(&mut chunk) {
                Ok(0) => {
                    self.closed = true;
                    return Ok(Some(Event::Closed));
                }
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    return Ok(None);
                }
                Err(e) => return Err(e.into()),
            }
        }
    }

    pub fn send_text(&mut self, text: &str) -> Result<()> {
        self.stream.write_all(&frame(0x1, text.as_bytes()))?;
        Ok(())
    }

    pub fn close(&mut self) {
        let _ = self.stream.write_all(&frame(0x8, &1000u16.to_be_bytes()));
        self.closed = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn sha1_and_accept_key() {
        let h = sha1(b"abc");
        assert_eq!(
            h.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert_eq!(base64(b"hi"), "aGk=");
    }

    #[test]
    fn origin_globs() {
        assert!(glob("http://localhost:*", "http://localhost:3000"));
        assert!(!glob("http://localhost:*", "http://localhost.evil.com"));
        assert!(glob("https://*.example.com", "https://daw.example.com"));
        assert!(!glob(
            "https://daw.example.com",
            "https://daw.example.com.evil"
        ));
    }

    fn client_frame(opcode: u8, fin: bool, payload: &[u8]) -> Vec<u8> {
        let mask = [1u8, 2, 3, 4];
        let mut f = vec![if fin { 0x80 } else { 0 } | opcode];
        if payload.len() < 126 {
            f.push(0x80 | payload.len() as u8);
        } else {
            f.push(0x80 | 126);
            f.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        f.extend_from_slice(&mask);
        f.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        f
    }

    #[test]
    fn handshake_messages_fragments_ping_close() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let client = std::thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(b"GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: http://localhost:3000\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").unwrap();
            let mut resp = vec![0u8; 1024];
            let n = s.read(&mut resp).unwrap();
            let resp = String::from_utf8_lossy(&resp[..n]).to_string();
            assert!(
                resp.starts_with("HTTP/1.1 101") && resp.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
            );
            s.write_all(&client_frame(0x1, false, b"hel")).unwrap();
            s.write_all(&client_frame(0x0, true, b"lo")).unwrap();
            s.write_all(&client_frame(0x9, true, b"p")).unwrap();
            let big = "x".repeat(300);
            s.write_all(&client_frame(0x1, true, big.as_bytes()))
                .unwrap();
            // Read the server's pong + its text answer.
            let mut got = Vec::new();
            let mut b = [0u8; 64];
            while got.len() < 7 {
                let n = s.read(&mut b).unwrap();
                got.extend_from_slice(&b[..n]);
            }
            s.write_all(&client_frame(0x8, true, &1000u16.to_be_bytes()))
                .unwrap();
            got
        });
        let (stream, _) = l.accept().unwrap();
        let mut ws = accept(stream, "/ws", |o| {
            o.is_some_and(|o| glob("http://localhost:*", o))
        })
        .unwrap();
        let mut texts = Vec::new();
        loop {
            match ws.poll(Duration::from_millis(200)).unwrap() {
                Some(Event::Text(t)) => {
                    texts.push(t);
                    if texts.len() == 2 {
                        ws.send_text("ok").unwrap();
                    }
                }
                Some(Event::Closed) => break,
                None => {}
            }
        }
        assert_eq!(texts[0], "hello");
        assert_eq!(texts[1].len(), 300);
        let got = client.join().unwrap();
        assert_eq!(&got[..3], &[0x8A, 1, b'p'], "pong echoes the ping");
        assert_eq!(&got[3..7], &[0x81, 2, b'o', b'k']);
    }

    #[test]
    fn rejects_bad_origin() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let t = std::thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(b"GET /ws HTTP/1.1\r\nUpgrade: websocket\r\nOrigin: https://evil.example\r\nSec-WebSocket-Key: a\r\nSec-WebSocket-Version: 13\r\n\r\n").unwrap();
            let mut r = String::new();
            let _ = s.read_to_string(&mut r);
            r
        });
        let (stream, _) = l.accept().unwrap();
        assert!(accept(stream, "/ws", |o| o.is_none()).is_err());
        assert!(t.join().unwrap().starts_with("HTTP/1.1 403"));
    }

    #[test]
    fn base64_round_trip() {
        for n in 0..50usize {
            let d: Vec<u8> = (0..n).map(|i| (i * 37 + 200) as u8).collect();
            assert_eq!(base64_decode(&base64(&d)).unwrap(), d);
        }
        assert!(base64_decode("A").is_none());
        assert!(base64_decode("AA*A").is_none());
    }
}
