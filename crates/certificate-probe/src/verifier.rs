//! Capture-only certificate verifier.
//!
//! This verifier never accepts a certificate. It records the leaf (and the chain length) the
//! server presented, then fails verification with a sentinel error so rustls aborts the handshake
//! before any certificate-dependent client step (no ClientKeyExchange in TLS 1.2, no Finished in
//! TLS 1.3). rustls queues a fatal alert for that error; the probe never flushes it (see
//! Probe::pull). Pre-certificate records (ClientHello, a retried ClientHello after
//! HelloRetryRequest, the TLS 1.3 compatibility ChangeCipherSpec) are sent normally.
//!
//! It is private to this crate and only ever attached to a probe connection, which never carries
//! application data — it is an observation mechanism, not a trust decision.

use std::sync::Mutex;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error, SignatureScheme};

/// Error text used to stop the handshake once the certificate is captured.
pub(crate) const CAPTURED: &str = "certificate-probe: captured";

#[derive(Debug)]
pub(crate) struct Captured {
	pub leaf: Vec<u8>,
	/// Number of certificates the server sent, leaf included.
	pub chain_len: usize,
}

#[derive(Debug)]
pub(crate) struct CaptureVerifier {
	slot: Mutex<Option<Captured>>,
	schemes: Vec<SignatureScheme>,
}

impl CaptureVerifier {
	pub(crate) fn new(schemes: Vec<SignatureScheme>) -> Self {
		Self { slot: Mutex::new(None), schemes }
	}

	pub(crate) fn take(&self) -> Option<Captured> {
		self.slot.lock().ok()?.take()
	}

	pub(crate) fn has_capture(&self) -> bool {
		self.slot.lock().map(|s| s.is_some()).unwrap_or(false)
	}
}

impl ServerCertVerifier for CaptureVerifier {
	fn verify_server_cert(
		&self,
		end_entity: &CertificateDer<'_>,
		intermediates: &[CertificateDer<'_>],
		_server_name: &ServerName<'_>,
		_ocsp_response: &[u8],
		_now: UnixTime,
	) -> Result<ServerCertVerified, Error> {
		if let Ok(mut slot) = self.slot.lock() {
			*slot = Some(Captured { leaf: end_entity.as_ref().to_vec(), chain_len: 1 + intermediates.len() });
		}
		Err(Error::General(CAPTURED.into()))
	}

	// The handshake is aborted in verify_server_cert, so signatures are never checked. Failing
	// closed here guarantees this verifier can never let a handshake complete.
	fn verify_tls12_signature(
		&self,
		_message: &[u8],
		_cert: &CertificateDer<'_>,
		_dss: &DigitallySignedStruct,
	) -> Result<HandshakeSignatureValid, Error> {
		Err(Error::General("certificate-probe: signature check not supported".into()))
	}

	fn verify_tls13_signature(
		&self,
		_message: &[u8],
		_cert: &CertificateDer<'_>,
		_dss: &DigitallySignedStruct,
	) -> Result<HandshakeSignatureValid, Error> {
		Err(Error::General("certificate-probe: signature check not supported".into()))
	}

	// Advertise every scheme the provider knows, so servers with RSA or ECDSA keys pick one and
	// send their certificate.
	fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
		self.schemes.clone()
	}
}
