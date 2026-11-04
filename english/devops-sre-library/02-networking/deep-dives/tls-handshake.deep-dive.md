# Deep Dive: TLS Handshake

## TLS 1.2 Full Handshake (2-RTT)

```
Client                                              Server
  |------------------ ClientHello ------------------>|
  |  (supported versions, cipher suites, random,      |
  |   SNI, supported groups)                          |
  |<----------------- ServerHello --------------------|
  |  (chosen version, cipher suite, random)           |
  |<----------------- Certificate --------------------|
  |<------------- ServerKeyExchange ------------------|
  |  (for DHE/ECDHE: server's ephemeral public key,    |
  |   signed with the certificate's private key)       |
  |<------------- ServerHelloDone --------------------|
  |------------- ClientKeyExchange ------------------->|
  |  (client's ephemeral public key, or encrypted      |
  |   pre-master secret for RSA key exchange)          |
  |------------- [ChangeCipherSpec] ------------------>|
  |------------------- Finished ---------------------->|
  |  (encrypted, first message under new keys)         |
  |<------------ [ChangeCipherSpec] -------------------|
  |<------------------ Finished -----------------------|
  |================ Application Data =================>|
```

Two full round trips elapse before application data can flow: one for the hello/cert exchange, one for the key exchange confirmation.

**Key derivation**:
1. Both sides derive a shared master secret from the exchanged key material — ECDHE public keys, or an RSA-encrypted pre-master secret in the older, non-forward-secret RSA key exchange mode — combined with both hellos' random values.
2. They then derive symmetric session keys from that master secret via a key derivation function (PRF in TLS 1.2, HKDF in TLS 1.3).

---

## TLS 1.3: 1-RTT (and 0-RTT) Handshake

TLS 1.3 collapses the handshake by having the client send its key share *speculatively* in the ClientHello itself (guessing the server's preferred key exchange group, with a fallback retry if the guess is wrong), allowing the server to respond with everything needed to complete the handshake in a single round trip:

```
Client                                              Server
  |------------------ ClientHello ------------------->|
  |  (+ key_share: client's ephemeral public key,     |
  |     supported_versions, etc.)                      |
  |<---------------- ServerHello ----------------------|
  |  (+ key_share: server's ephemeral public key)      |
  |<------- {EncryptedExtensions, Certificate,         |
  |          CertificateVerify, Finished} -------------|
  |  (everything from here on is encrypted, using      |
  |   keys derived from the exchanged key shares)      |
  |------------------- Finished ----------------------->|
  |================ Application Data ==================>|
```

Key structural changes from TLS 1.2:
- **Mandatory forward secrecy**: only (EC)DHE-based key exchange is permitted; static RSA key exchange is removed entirely, so compromising the server's long-term certificate private key no longer allows decrypting previously captured traffic.
- **Encrypted handshake messages**: everything after ServerHello (including the certificate) is encrypted using keys derived from the initial key exchange, improving both privacy (an observer can't see which certificate is being used, partially mitigating some metadata leakage) and reducing the attack surface for handshake manipulation.
- **Drastically reduced cipher suite list**: only AEAD (Authenticated Encryption with Associated Data) ciphers like AES-GCM and ChaCha20-Poly1305 are permitted — no more CBC-mode ciphers (historically the source of padding-oracle attacks like POODLE, Lucky 13) or RC4.

**0-RTT (early data)**: for resumed connections (client has a previously issued session ticket / PSK from an earlier handshake), the client can send encrypted application data in its very first flight, before the handshake completes — eliminating the RTT entirely for repeat connections.

**Gotcha:** 0-RTT comes with significant caveats.
- **No forward secrecy** for that specific early data.
- **Replay attacks** (the bigger issue) — an attacker can capture and resend the 0-RTT ClientHello + early data to the server multiple times, since there's no handshake-derived freshness guarantee yet.
- **Server obligation** — ensure any operation performed via 0-RTT data is idempotent, or disable 0-RTT entirely for non-idempotent endpoints.
- **In practice** — this is why many TLS termination layers only enable 0-RTT for GET requests, never for state-changing POST/PUT operations.

---

## Certificate Chain Validation

A client validates a presented certificate chain by:
1. Checking the leaf certificate's subject (or SAN — Subject Alternative Name, which has superseded CN matching in modern validation) matches the requested hostname.
2. Verifying the leaf's signature was produced by the private key corresponding to the next certificate up the chain (the intermediate CA).
3. Repeating step 2 up the chain until reaching a certificate that is directly present in the client's trust store (a root CA certificate) — the chain is valid if it terminates at a trusted root.
4. Checking validity windows (`notBefore`/`notAfter`) for every certificate in the chain.
5. Checking revocation status via CRL (Certificate Revocation List, a periodically published list) or OCSP (Online Certificate Status Protocol, a real-time per-certificate query) — though OCSP has its own privacy and availability trade-offs, leading many deployments toward OCSP stapling (the server itself fetches and presents a signed, time-bounded OCSP response alongside its certificate, avoiding the client needing to contact the CA directly).

```bash
openssl s_client -connect example.com:443 -servername example.com -showcerts
openssl verify -CAfile ca-bundle.pem cert.pem
openssl x509 -in cert.pem -noout -text | grep -A1 "Subject Alternative Name"
openssl ocsp -issuer intermediate.pem -cert cert.pem -url http://ocsp.example-ca.com -no_nonce
```

**Why "missing intermediate certificate" is such a common production bug**:
- **Server must send the full chain** (leaf + all intermediates) — clients generally do not fetch missing intermediates on the fly.
- **AIA exception** — some browsers do fetch via AIA (Authority Information Access extension), but this isn't universal and adds latency/failure modes when it does happen.
- **False-positive testing** — if an operator's own testing browser has previously cached the intermediate from visiting another site signed by the same CA, their manual testing falsely shows success.
- **Real-user impact** — meanwhile a fraction of real users (whose browsers/HTTP clients haven't cached that intermediate) fail entirely; this exact scenario has caused real, hard-to-reproduce production incidents.

---

## Session Resumption

Two mechanisms avoid repeating a full handshake for returning clients:

- **Session IDs** (TLS 1.2 and earlier, legacy): server caches session state server-side, keyed by an ID the client presents on reconnect.
- **Session tickets** (TLS 1.2+) / **PSK — Pre-Shared Keys** (TLS 1.3 terminology for the same concept): the server encrypts session state into an opaque ticket given to the client; the client presents the ticket on reconnect, and the server decrypts it to recover session state without needing server-side storage.
  - **Benefit** — scales far better across load-balanced server farms (no shared session cache needed).
  - **Cost** — needs a securely-managed, periodically-rotated ticket encryption key shared across all terminating servers.

```bash
openssl s_client -connect example.com:443 -sess_out session.pem   # capture a session for reuse
openssl s_client -connect example.com:443 -sess_in session.pem    # reconnect using the saved session (triggers resumption)
```

**Gotcha**: session ticket encryption keys that aren't rotated or that are shared insecurely across a fleet widen the blast radius: if a ticket key is compromised, captured TLS 1.2 ticket-resumed sessions become decryptable, as do TLS 1.3 early data and `psk_ke` resumptions. TLS 1.3 resumption with a fresh (EC)DHE exchange (`psk_dhe_ke`) keeps 1-RTT data forward secret, but the key holder can still forge tickets.

---

## mTLS (Mutual TLS)

Standard TLS only authenticates the server to the client. mTLS adds a `CertificateRequest` from the server and a client `Certificate`/`CertificateVerify` exchange, authenticating the client as well — this is the mechanism underlying service-to-service authentication in zero-trust architectures and service meshes (Istio, Linkerd inject sidecar proxies that transparently establish mTLS between services).

```
Server -> CertificateRequest (added to the normal handshake flow)
Client -> Certificate, CertificateVerify (client proves possession of its private key)
```

**Why this matters operationally**: mTLS failures manifest differently from standard TLS failures.
- **Where it fails** — a client without a valid certificate, or with a certificate the server doesn't trust, fails at the handshake layer before any application-level request is even sent.
- **Symptom** — often generic "connection reset" errors rather than an HTTP error code.
- **Diagnosis** — mTLS misconfigurations (expired client cert, wrong CA bundle on either side) are hard to diagnose from application logs alone; packet captures or TLS-layer logging (`openssl s_client -cert ... -key ...` to reproduce manually) are usually required.

---

## Common Handshake Failure Modes

| Symptom | Likely cause |
|---|---|
| Handshake hangs, then times out | Firewall/security group blocking the port, or asymmetric routing dropping the response |
| "Certificate verify failed: unable to get local issuer certificate" | Missing intermediate certificate in the server's presented chain |
| "Certificate has expired" | Expired certificate, or client-side clock skew (check both before assuming the cert itself is the problem) |
| Handshake fails with an alert (`protocol_version`, `handshake_failure`) | Protocol version mismatch (e.g. client forcing TLS 1.0 against a server that disabled it) or cipher suite mismatch |
| Works in browser, fails in curl/custom client | Browser has cached intermediate cert via AIA fetching; custom client hasn't — chain is actually incomplete |
| Intermittent handshake failures under load | Session ticket key rotation race, or load balancer terminating TLS with inconsistent cert/key across backend instances |
