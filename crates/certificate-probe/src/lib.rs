//! certificate-probe: drives a rustls client handshake just far enough to observe the leaf
//! certificate a server presents, then stops.
//!
//! The host (the Worker) owns all network I/O: it feeds bytes read from a raw TCP socket in and
//! sends the bytes this module hands out. The interface is a small C ABI (no wasm-bindgen), built
//! for wasm32-wasip1: ring and rustls get randomness and the clock through WASI, which the host
//! shims with crypto.getRandomValues and Date.now (see src/cert-probe.ts). wasm32-unknown-unknown
//! is not used because ring 0.17 only supports it via wasm-bindgen.
//!
//! Lifecycle per probe: `cp_new` → loop { `cp_pull` → send; read → `cp_feed` } until the state is
//! CAPTURED or FAILED → read results → `cp_drop`. While handshaking it emits only pre-certificate
//! records (ClientHello, a retried ClientHello after HelloRetryRequest, the TLS 1.3 compatibility
//! ChangeCipherSpec). After CAPTURED or FAILED it never emits more bytes — not even the fatal alert
//! rustls queues — so the host just closes the socket.

mod verifier;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::Arc;

use rustls::client::Resumption;
use rustls::crypto::{ring, CryptoProvider};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, ProtocolVersion};

use verifier::{CaptureVerifier, Captured};

pub const STATE_HANDSHAKING: i32 = 0;
pub const STATE_CAPTURED: i32 = 1;
pub const STATE_FAILED: i32 = 2;

/// Upper bound on the bytes a single probe accepts from the server. Real certificate flights are a
/// few KB; anything larger is treated as a failure rather than buffered.
const MAX_INCOMING: usize = 256 * 1024;

pub struct Probe {
	conn: ClientConnection,
	verifier: Arc<CaptureVerifier>,
	state: i32,
	incoming: usize,
	captured: Option<Captured>,
	version: u16,
	error: String,
	/// Scratch buffer for data handed to the host; valid until the next call on this probe.
	buf: Vec<u8>,
}

impl Probe {
	pub fn new(sni: &str) -> Result<Self, String> {
		let server_name = ServerName::try_from(sni.to_owned()).map_err(|e| format!("invalid server name: {e}"))?;
		let provider: Arc<CryptoProvider> = Arc::new(ring::default_provider());
		let schemes = provider.signature_verification_algorithms.supported_schemes();
		let verifier = Arc::new(CaptureVerifier::new(schemes));

		let mut config = ClientConfig::builder_with_provider(provider)
			.with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
			.map_err(|e| e.to_string())?
			.dangerous()
			.with_custom_certificate_verifier(verifier.clone())
			.with_no_client_auth();
		// One full handshake per probe: no tickets, no session IDs, no 0-RTT.
		config.resumption = Resumption::disabled();
		config.enable_early_data = false;

		let conn = ClientConnection::new(Arc::new(config), server_name).map_err(|e| e.to_string())?;
		Ok(Self {
			conn,
			verifier,
			state: STATE_HANDSHAKING,
			incoming: 0,
			captured: None,
			version: 0,
			error: String::new(),
			buf: Vec::new(),
		})
	}

	pub fn state(&self) -> i32 {
		self.state
	}

	/// Bytes to send to the server now. Always empty once the probe is no longer handshaking.
	pub fn pull(&mut self) -> &[u8] {
		self.buf.clear();
		if self.state == STATE_HANDSHAKING {
			while self.conn.wants_write() {
				if let Err(e) = self.conn.write_tls(&mut self.buf) {
					self.fail(format!("write_tls: {e}"));
					self.buf.clear();
					break;
				}
			}
		}
		&self.buf
	}

	/// Feeds bytes received from the server; returns the new state.
	pub fn feed(&mut self, mut data: &[u8]) -> i32 {
		if self.state != STATE_HANDSHAKING {
			return self.state;
		}
		self.incoming += data.len();
		if self.incoming > MAX_INCOMING {
			self.fail("server sent too much data before its certificate".into());
			return self.state;
		}
		while !data.is_empty() && self.state == STATE_HANDSHAKING {
			match self.conn.read_tls(&mut data) {
				Ok(0) => break,
				Ok(_) => {}
				Err(e) => {
					self.fail(format!("read_tls: {e}"));
					break;
				}
			}
			if let Err(e) = self.conn.process_new_packets() {
				self.version = match self.conn.protocol_version() {
					Some(ProtocolVersion::TLSv1_3) => 0x0304,
					Some(ProtocolVersion::TLSv1_2) => 0x0303,
					_ => 0,
				};
				if self.verifier.has_capture() {
					self.captured = self.verifier.take();
					self.state = STATE_CAPTURED;
				} else {
					self.fail(e.to_string());
				}
			}
		}
		if self.state == STATE_HANDSHAKING && !self.conn.is_handshaking() {
			// Unreachable with the capture verifier; guard so a probe never carries data.
			self.fail("handshake completed without certificate capture".into());
		}
		self.state
	}

	/// Server closed the connection before the certificate arrived.
	pub fn eof(&mut self) {
		if self.state == STATE_HANDSHAKING {
			self.fail("connection closed during handshake".into());
		}
	}

	pub fn certificate(&self) -> Option<&[u8]> {
		self.captured.as_ref().map(|c| c.leaf.as_slice())
	}

	pub fn chain_len(&self) -> usize {
		self.captured.as_ref().map(|c| c.chain_len).unwrap_or(0)
	}

	/// 0x0303 (TLS 1.2), 0x0304 (TLS 1.3) or 0 when not negotiated.
	pub fn version(&self) -> u16 {
		self.version
	}

	pub fn error(&self) -> &str {
		&self.error
	}

	fn fail(&mut self, msg: String) {
		self.state = STATE_FAILED;
		self.error = msg;
	}
}

// ---------------------------------------------------------------------------------------------
// C ABI for the host. Probes live in a per-instance table keyed by never-reused handles, so a
// stale handle can never reach a newer probe. All functions are infallible from the host's view:
// an unknown handle yields 0 / FAILED.
// ---------------------------------------------------------------------------------------------

thread_local! {
	static PROBES: RefCell<BTreeMap<u32, Probe>> = const { RefCell::new(BTreeMap::new()) };
	static NEXT: RefCell<u32> = const { RefCell::new(1) };
}

fn with_probe<R>(h: u32, default: R, f: impl FnOnce(&mut Probe) -> R) -> R {
	PROBES.with(|p| p.borrow_mut().get_mut(&h).map(f).unwrap_or(default))
}

/// Exposes `bytes` through the probe's scratch buffer; returns its length (pointer via cp_buf).
fn expose(p: &mut Probe, bytes: Vec<u8>) -> usize {
	p.buf = bytes;
	p.buf.len()
}

#[no_mangle]
pub extern "C" fn cp_alloc(len: usize) -> *mut u8 {
	let mut v = Vec::<u8>::with_capacity(len.max(1));
	let ptr = v.as_mut_ptr();
	std::mem::forget(v);
	ptr
}

/// # Safety
/// `ptr`/`len` must come from a single `cp_alloc(len)` call.
#[no_mangle]
pub unsafe extern "C" fn cp_dealloc(ptr: *mut u8, len: usize) {
	drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// Creates a probe for `sni`; returns a handle, or 0 if the name is invalid.
/// # Safety
/// `ptr`/`len` must describe a valid UTF-8 buffer in module memory.
#[no_mangle]
pub unsafe extern "C" fn cp_new(ptr: *const u8, len: usize) -> u32 {
	let sni = match std::str::from_utf8(std::slice::from_raw_parts(ptr, len)) {
		Ok(s) => s,
		Err(_) => return 0,
	};
	match Probe::new(sni) {
		Ok(probe) => {
			let h = NEXT.with(|n| {
				let mut n = n.borrow_mut();
				let h = *n;
				*n = n.wrapping_add(1).max(1);
				h
			});
			PROBES.with(|p| p.borrow_mut().insert(h, probe));
			h
		}
		Err(_) => 0,
	}
}

/// # Safety
/// `ptr`/`len` must describe a valid buffer in module memory.
#[no_mangle]
pub unsafe extern "C" fn cp_feed(h: u32, ptr: *const u8, len: usize) -> i32 {
	let data = std::slice::from_raw_parts(ptr, len);
	with_probe(h, STATE_FAILED, |p| p.feed(data))
}

#[no_mangle]
pub extern "C" fn cp_eof(h: u32) -> i32 {
	with_probe(h, STATE_FAILED, |p| {
		p.eof();
		p.state()
	})
}

/// Outgoing bytes now available; read them at cp_buf(h).
#[no_mangle]
pub extern "C" fn cp_pull(h: u32) -> usize {
	with_probe(h, 0, |p| p.pull().len())
}

#[no_mangle]
pub extern "C" fn cp_buf(h: u32) -> *const u8 {
	with_probe(h, std::ptr::null(), |p| p.buf.as_ptr())
}

/// Leaf certificate DER length (0 if none); read it at cp_buf(h).
#[no_mangle]
pub extern "C" fn cp_cert(h: u32) -> usize {
	with_probe(h, 0, |p| {
		let der = p.certificate().map(<[u8]>::to_vec).unwrap_or_default();
		expose(p, der)
	})
}

/// Error message length (UTF-8); read it at cp_buf(h).
#[no_mangle]
pub extern "C" fn cp_error(h: u32) -> usize {
	with_probe(h, 0, |p| {
		let msg = p.error().as_bytes().to_vec();
		expose(p, msg)
	})
}

#[no_mangle]
pub extern "C" fn cp_version(h: u32) -> u32 {
	with_probe(h, 0, |p| p.version() as u32)
}

#[no_mangle]
pub extern "C" fn cp_chain_len(h: u32) -> u32 {
	with_probe(h, 0, |p| p.chain_len() as u32)
}

#[no_mangle]
pub extern "C" fn cp_drop(h: u32) {
	PROBES.with(|p| p.borrow_mut().remove(&h));
}

/// Number of live probes — lets the host assert nothing leaks.
#[no_mangle]
pub extern "C" fn cp_live() -> u32 {
	PROBES.with(|p| p.borrow().len() as u32)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn rejects_invalid_server_name() {
		assert!(Probe::new("bad name!").is_err());
		assert!(Probe::new("").is_err());
	}

	#[test]
	fn first_flight_is_a_client_hello_with_sni() {
		let mut p = Probe::new("example.com").unwrap();
		let hello = p.pull().to_vec();
		assert_eq!(hello[0], 0x16, "handshake record");
		assert_eq!(hello[5], 0x01, "ClientHello");
		assert!(hello.windows(11).any(|w| w == b"example.com"), "SNI present");
		assert_eq!(p.state(), STATE_HANDSHAKING);
	}

	#[test]
	fn non_tls_reply_fails_and_never_emits_more_bytes() {
		let mut p = Probe::new("example.com").unwrap();
		p.pull();
		assert_eq!(p.feed(b"220 smtp.example.com ESMTP\r\n"), STATE_FAILED);
		assert!(!p.error().is_empty());
		assert!(p.pull().is_empty(), "no alert or retry after failure");
		assert!(p.certificate().is_none());
	}

	#[test]
	fn eof_before_certificate_is_a_failure() {
		let mut p = Probe::new("example.com").unwrap();
		p.pull();
		p.eof();
		assert_eq!(p.state(), STATE_FAILED);
		assert_eq!(p.error(), "connection closed during handshake");
	}

	#[test]
	fn oversized_input_is_bounded() {
		let mut p = Probe::new("example.com").unwrap();
		p.pull();
		assert_eq!(p.feed(&vec![0u8; MAX_INCOMING + 1]), STATE_FAILED);
	}

	#[test]
	fn handles_are_never_reused() {
		let name = b"example.com";
		let a = unsafe { cp_new(name.as_ptr(), name.len()) };
		cp_drop(a);
		let b = unsafe { cp_new(name.as_ptr(), name.len()) };
		assert_ne!(a, b);
		assert_eq!(cp_pull(a), 0, "dropped handle is inert");
		cp_drop(b);
		assert_eq!(cp_live(), 0);
	}
}
