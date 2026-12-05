//! A device's identity: an Ed25519 key and a self-signed certificate. The
//! device id is a hash of the certificate, so a peer proves who it is just
//! by completing a TLS handshake with it; there's no authority to ask.

use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD, Engine};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{verify_tls13_signature, CryptoProvider, WebPkiSupportedAlgorithms},
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
    server::danger::{ClientCertVerified, ClientCertVerifier},
    DigitallySignedStruct, DistinguishedName, SignatureScheme,
};
use serde::{Deserialize, Serialize};

/// The key and certificate, as the app stores them (its keyring, or the
/// phone's secure store): base64 DER.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub key: String,
    pub cert: String,
}

impl Identity {
    pub fn generate() -> Result<Identity, String> {
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ED25519).map_err(|error| error.to_string())?;
        let params = rcgen::CertificateParams::new(vec!["music-peer".to_string()]).map_err(|error| error.to_string())?;
        let cert = params.self_signed(&key).map_err(|error| error.to_string())?;

        Ok(Identity { key: STANDARD.encode(key.serialize_der()), cert: STANDARD.encode(cert.der()) })
    }

    pub fn cert_der(&self) -> Result<CertificateDer<'static>, String> {
        STANDARD
            .decode(&self.cert)
            .map(CertificateDer::from)
            .map_err(|_| "The device certificate is damaged".to_string())
    }

    fn key_der(&self) -> Result<PrivateKeyDer<'static>, String> {
        STANDARD
            .decode(&self.key)
            .map(|der| PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(der)))
            .map_err(|_| "The device key is damaged".to_string())
    }

    pub fn device_id(&self) -> Result<String, String> {
        Ok(device_id_of(&self.cert_der()?))
    }

    /// TLS for serving peers: any client certificate gets through the
    /// handshake (a device that wants to pair isn't known yet); which ones
    /// may do what is decided per request.
    pub fn server_config(&self) -> Result<rustls::ServerConfig, String> {
        let verifier = Arc::new(AnyCert::new());

        let mut config = rustls::ServerConfig::builder_with_provider(provider())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|error| error.to_string())?
            .with_client_cert_verifier(verifier)
            .with_single_cert(vec![self.cert_der()?], self.key_der()?)
            .map_err(|error| error.to_string())?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(config)
    }

    /// TLS for calling a peer. `trusted` says which device ids to accept;
    /// `None` accepts any (pairing, where the code does the checking).
    pub fn client_config(&self, trusted: Option<Trusted>) -> Result<rustls::ClientConfig, String> {
        let verifier: Arc<dyn ServerCertVerifier> = match trusted {
            Some(trusted) => Arc::new(Pinned { trusted, algorithms: provider().signature_verification_algorithms }),
            None => Arc::new(AnyCert::new()),
        };

        let mut config = rustls::ClientConfig::builder_with_provider(provider())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|error| error.to_string())?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_client_auth_cert(vec![self.cert_der()?], self.key_der()?)
            .map_err(|error| error.to_string())?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(config)
    }
}

pub fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

/// A device's id: the first 128 bits of its certificate's BLAKE3 hash, in hex.
pub fn device_id_of(cert: &[u8]) -> String {
    blake3::hash(cert).to_hex()[..32].to_string()
}

/// The device ids a call may reach, shared with whoever keeps it current.
pub type Trusted = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// Checks the handshake's signature (the peer holds the certificate's key)
/// but not who issued the certificate: identity comes from its hash.
#[derive(Debug)]
struct AnyCert {
    algorithms: WebPkiSupportedAlgorithms,
}

impl AnyCert {
    fn new() -> AnyCert {
        AnyCert { algorithms: provider().signature_verification_algorithms }
    }
}

impl ServerCertVerifier for AnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 is not used".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

impl ClientCertVerifier for AnyCert {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 is not used".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// Accepts only certificates whose device id is trusted.
struct Pinned {
    trusted: Trusted,
    algorithms: WebPkiSupportedAlgorithms,
}

impl std::fmt::Debug for Pinned {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Pinned")
    }
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if (self.trusted)(&device_id_of(end_entity)) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("Not a device of this library".into()))
        }
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 is not used".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}
