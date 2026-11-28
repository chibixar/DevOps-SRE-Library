# Deep Dive: Passkeys & WebAuthn

Tier 1's MFA Mechanisms table already flags FIDO2/WebAuthn hardware keys as "phishing-resistant by design" at a summary level. This deep-dive traces precisely *why* that's true at the protocol/cryptography level, why passkeys (discoverable FIDO credentials, either synced or device-bound) extend the same guarantee to a broader set of devices, and what trust-model shift that synchronization actually represents.

---

## The Public-Key Model: What Actually Gets Generated and Where

```
Registration (one-time, per site, per device/authenticator):

1. The Relying Party (RP -- the website/service) sends a registration
   challenge (a random nonce) to the browser.
2. The browser asks the authenticator (a platform authenticator -- the
   device's built-in secure enclave/TPM -- or a roaming authenticator --
   a separate USB/NFC/BLE security key) to generate a NEW public/private
   key pair, specific to THIS site.
3. The PRIVATE key is generated and stored ONLY inside the authenticator's
   secure hardware boundary -- it is architecturally incapable of ever
   being extracted in plaintext, by design, even by the device's own
   operating system.
4. The PUBLIC key (and a credential ID referencing this specific key pair)
   is sent back to the RP, which stores it associated with the user's
   account. This is the ONLY thing the RP ever receives or stores --
   never a shared secret, never anything that alone could be used to
   authenticate as the user.
```

```
Authentication (every subsequent login):

1. RP sends a fresh, random challenge to the browser.
2. The browser puts the challenge and the exact origin into the client data
   and passes its hash, with the RP ID (a domain), to the authenticator.
3. The authenticator signs the RP ID hash plus the client data hash (so both
   challenge AND origin are covered) with the PRIVATE key that never left it.
4. The RP verifies this signature using the PUBLIC key it stored at
   registration time -- a valid signature proves possession of the private
   key, without the private key ever having been transmitted, derived, or
   exposed anywhere in this entire exchange.
```

**Why this is structurally different from every password-based or OTP-based scheme**:

| | Password / TOTP | WebAuthn |
|---|---|---|
| Secret model | A **shared secret** (or a value derived from one) — both the user/device and the verifying server need to know, or be able to compute, the same underlying value | Private key is never shared and never derived by the server |
| On the wire at login | That value (or something equivalent to it) is sent | Never transmitted — only a signature |
| Attacker opportunity | Something to intercept, or for an impersonating relying party to directly capture | The server only ever verifies a signature produced by a key it never possessed and never could possess |

---

## Why the Origin Binding Specifically Defeats Phishing

**Gotcha — this is the single most important, and most commonly under-explained, detail of the entire mechanism**: step 2 above isn't optional metadata — the browser itself (not the website, not the user, not anything the attacker can influence) determines and supplies the actual origin the signature request is bound to, and the authenticator's signature mathematically covers that origin value as part of what's being signed.

```
Legitimate login at https://bank.example.com:
  Browser tells authenticator: "sign this challenge FOR bank.example.com"
  Authenticator produces a signature valid ONLY for bank.example.com's
  stored public key record.

Phishing attempt at https://bank-example-login.com (a convincing lookalike,
even one the user is genuinely fooled by, clicks through to, and enters
no other credential into):
  Browser tells authenticator: "sign this challenge FOR
  bank-example-login.com" -- NOT bank.example.com, regardless of how
  visually convincing the page is, because the browser derives this value
  from the ACTUAL origin of the page making the request, which a phishing
  site cannot spoof (this is the same origin-isolation guarantee
  underpinning same-origin policy and TLS certificate validation generally).

  The authenticator either has NO credential registered for
  "bank-example-login.com" at all (most likely outcome -- the browser's
  WebAuthn API won't even find a matching credential to offer, since
  credentials are scoped to an RP ID, a domain) -- OR, if it somehow did produce a
  signature, that signature would be bound to the WRONG origin and
  REJECTED by bank.example.com's own verification, since the real bank's
  server checks that the signed origin matches ITS OWN domain, not
  whatever domain the user actually visited.
```

**Why this genuinely cannot be phished the way a password or TOTP code can, traced through precisely**:

| Credential | Binding to a site | Phishing outcome |
|---|---|---|
| Password | None — works identically regardless of which domain it's typed into | A user fooled into typing it into a lookalike domain hands the attacker a fully valid credential, usable against the REAL site |
| TOTP code | None — the 6-digit code is valid for a short window regardless of where it's entered | A real-time phishing proxy (relaying the user's input to the real site within the code's validity window) succeeds completely |
| WebAuthn signature | Cryptographically entangled with the origin at the moment of signing, by a component (the browser/OS, not the user and not the website) the attacker cannot influence or spoof | No valid credential for the real site is produced |

> **Key insight:** there is no step in this flow where a human's ability to be fooled by a convincing fake page has any bearing on whether a valid credential gets produced — the precise, mechanical reason this is called "phishing-resistant by design" rather than merely "harder to phish."

---

## Platform Authenticators vs Roaming Authenticators

| | Platform authenticator | Roaming authenticator (security key) |
|---|---|---|
| Where the private key lives | The device's own secure enclave/TPM (e.g. a laptop's built-in chip, a phone's secure element) | A separate physical device (USB-A/USB-C, NFC, or Bluetooth security key) |
| Portability | Tied to that specific device | Can be carried and used across multiple devices/computers |
| Typical use case | Convenient day-to-day login on a personal/primary device | High-assurance scenarios, shared/kiosk machines, or as a backup factor independent of any single device |
| Loss/replacement | Losing the device means losing that credential (unless synced, see below) | Losing the key means losing that credential; typically mitigated by registering 2+ keys per account |

**Why this distinction matters for an actual security policy, not just a UX preference**:
- A roaming hardware key's private key is genuinely non-exportable and bound to a single piece of dedicated hardware with no software-level attack surface for extraction — the strongest practically-available assurance level.
- That is why regulated/high-security environments (and this library's own `zero-trust-architecture.deep-dive.md`'s discussion of hardware-rooted trust anchors) often mandate roaming keys specifically, rather than accepting platform authenticators as sufficient for the highest-sensitivity access tiers.

---

## Passkey Synchronization: The Trust Model Shift

Synced passkeys (a passkey can also be device-bound, e.g. on a security key) extend WebAuthn's platform-authenticator model by allowing the private key material to be backed up and synchronized across a user's devices via their platform account (e.g. a phone's and a laptop's private keys, both tied to the same cloud account, becoming usable interchangeably after sync).

```
Non-synced (traditional) platform authenticator:
  Private key generated on Device A, NEVER leaves Device A's secure
  hardware boundary, period -- not even to the manufacturer, not even
  encrypted, under any circumstance. Losing Device A means losing that
  specific credential permanently (requiring re-registration on a new
  device, typically via a backup/recovery flow).

Synced passkey:
  Private key material is encrypted and synced through the platform's
  cloud account infrastructure, so the SAME logical credential becomes
  usable from any of the user's devices signed into that account, without
  requiring separate re-registration on each one.
```

**Why this is a genuine, explicit trust-model shift, not merely a convenience feature layered on top of an unchanged guarantee**:
- **Broken claim** — the original WebAuthn threat model's strongest claim, "this private key has NEVER existed anywhere outside this one piece of hardware, full stop," is no longer strictly true for a synced passkey.
- **New dependency** — the key (or key material sufficient to derive it) now also depends on the security of the platform account's sync/backup infrastructure and the account's own authentication.
- **New attack path** — compromising a user's cloud account credentials, in principle, becomes a path to extracting or re-deriving their synced passkeys; that dependency simply doesn't exist for a non-exportable, single-device-bound hardware key.

**Why this trade-off is still broadly considered acceptable, and not a regression back to password-like weakness**:

| Property | Synced passkey vs hardware-bound key |
|---|---|
| Origin-binding phishing resistance (the part that actually defeats phishing) | Fully preserved — entirely independent of whether the key is synced or hardware-bound; a synced passkey still produces signatures cryptographically bound to the correct origin exactly as described above |
| "This key can never be extracted even by the platform vendor under any circumstance" | Weakened — matters for the highest-assurance scenarios (nation-state-level targeted attacks, regulated environments with hardware-attestation requirements) |
| Usability | Dramatically improved — no more "I lost my phone and now I'm locked out forever" — a reasonable, deliberate trade for the vast majority of consumer and enterprise use cases |

> **Key insight:** the correct response for genuinely high-assurance contexts is mandating non-syncable roaming hardware keys specifically (per the table above), not rejecting passkeys/WebAuthn as a category.

---

## Why a Typosquatted Domain Specifically Cannot Phish a WebAuthn Login

Tying the whole mechanism together with a concrete trace: an attacker registers `bank-examp1e.com` (a convincing typosquat of `bank-example.com`, using a "1" for an "l") and builds a pixel-perfect clone of the real login page.

```
1. User, genuinely fooled by the convincing domain, navigates to
   https://bank-examp1e.com and is presented with the fake login page.
2. Fake page's JavaScript calls navigator.credentials.get(), requesting
   a WebAuthn assertion -- but the browser's WebAuthn implementation binds
   the origin parameter to the page's ACTUAL origin,
   "https://bank-examp1e.com", regardless of anything the page's own
   JavaScript claims or how convincingly it's styled.
3. The browser asks the authenticator for a credential matching THIS page's RP ID.
   The user's genuine passkey is scoped to RP ID "bank-example.com"
   -- a DIFFERENT domain, differing by exactly the "1"-for-"l" substitution.
4. No matching credential exists for "bank-examp1e.com" -- the browser's
   credential picker shows NOTHING (or explicitly indicates no passkey is
   available for this site), and the authentication attempt simply cannot
   proceed via WebAuthn at all, REGARDLESS of how convinced the user
   personally is that this is the legitimate site.
```

**Why this is qualitatively different from the password/TOTP failure case even when the user is fully deceived**:
- **Password** — the user's own (mistaken) belief that they're on the legitimate site is sufficient to cause a credential leak; the technology has no independent mechanism to protect against a fooled human.
- **WebAuthn** — the user being fooled is simply insufficient to cause any compromise, because the actual security check (origin matching) is performed by the browser against the credential store, entirely independent of the user's perception, intent, or any amount of visual deception the attacker's page achieves.
- **Why the label is accurate** — this is the precise, mechanical reason "phishing-resistant" is an accurate technical description here rather than a marketing claim.
- **Policy consequence** — security policies increasingly mandate WebAuthn/passkeys specifically for the highest-value accounts rather than treating "we have MFA" as a sufficient, undifferentiated checkbox (the same point Tier 1's MFA gotcha makes, elaborated here to its full mechanical grounding).
