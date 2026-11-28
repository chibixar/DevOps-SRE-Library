# Identity & Access

## Table of Contents
- [AuthN vs AuthZ](#authn-vs-authz)
- [OAuth2 Core Concepts](#oauth2-core-concepts)
- [OAuth2 Grant Types](#oauth2-grant-types)
- [OIDC: Adding Authentication to OAuth2](#oidc-adding-authentication-to-oauth2)
- [JWT Structure & Validation](#jwt-structure--validation)
- [SAML Fundamentals](#saml-fundamentals)
- [OAuth2/OIDC vs SAML](#oauth2oidc-vs-saml)
- [SSO Architecture](#sso-architecture)
- [Workload Identity & Federation](#workload-identity--federation)
- [Zero Trust Architecture](#zero-trust-architecture)
- [MFA Mechanisms](#mfa-mechanisms)
- [Common Production Failure Patterns](#common-production-failure-patterns)

---

## AuthN vs AuthZ

| | Authentication (AuthN) | Authorization (AuthZ) |
|---|---|---|
| Question answered | Who are you? | What are you allowed to do? |
| Typical mechanism | Password, certificate, biometric, token | RBAC, ABAC, policy evaluation |
| Failure mode if confused | Granting access based on identity alone, without checking permission | Checking permission without first establishing genuine identity |

**Gotcha:** a system that authenticates a user but never separately checks authorization (assuming "logged in" implies "allowed to do anything") conflates these two distinct concerns.
- **Vulnerability class** — common and serious: missing function-level access control, per OWASP.
- **Effect** — an authenticated-but-unauthorized user can access resources/actions they were never actually granted permission for.
- **Root cause** — the system only checked "is this a valid logged-in user" rather than "is this specific user allowed to do this specific thing."

---

## OAuth2 Core Concepts

OAuth2 is an **authorization** framework (not authentication — see OIDC below for how authentication is layered on top) designed to let a third-party application access a user's resources on another service, without the user sharing their actual credentials with that third-party application.

| Role | Description |
|---|---|
| Resource Owner | The user who owns the data/resource being accessed |
| Client | The application requesting access (e.g. a third-party app wanting to read your calendar) |
| Authorization Server | Issues tokens after authenticating the resource owner and obtaining their consent |
| Resource Server | Hosts the protected resource, validates tokens presented by the client |

```
Conceptual flow:
1. Client redirects the Resource Owner to the Authorization Server to log in and consent.
2. Authorization Server redirects back to the Client with an authorization code.
3. Client exchanges the authorization code (server-to-server, not visible to the browser)
   for an Access Token (and often a Refresh Token).
4. Client uses the Access Token to call the Resource Server on the Resource Owner's behalf.
```

**Gotcha:** OAuth2 alone says nothing about the Client learning *who* the Resource Owner actually is — it only grants the Client permission to access specific resources/scopes on the Resource Owner's behalf.
- **Historical mistake ("using OAuth2 for login")** — conflating "the user successfully authorized this app to access their Google Contacts" with "we now know this user's verified identity," which OAuth2 alone does not actually provide.
- **The fix** — this gap is precisely what OIDC was created to close.

---

## OAuth2 Grant Types

| Grant type | Use case | Client type |
|---|---|---|
| Authorization Code (+ PKCE) | Standard web/mobile app login flow | Confidential or public clients |
| Client Credentials | Service-to-service (machine-to-machine), no user involved | Confidential clients only |
| Refresh Token | Obtaining a new access token without re-prompting the user | Any client holding a valid refresh token |
| Implicit (deprecated) | Historically used for browser-based SPAs lacking a backend to securely exchange codes | Public clients (legacy, avoid for new designs) |
| Resource Owner Password Credentials (deprecated) | Client collects username/password directly | Highly trusted first-party clients only (legacy, avoid) |

**Gotcha:** the Implicit grant and Resource Owner Password Credentials grant are both explicitly deprecated in current OAuth2 best practice (OAuth 2.1, still an IETF draft, removes them from the spec entirely).
- **Implicit** — returned the access token directly in the browser's URL fragment, exposing it to a range of token-leakage risks (browser history, referrer headers, malicious browser extensions).
- **Password Credentials** — required the client application to directly handle the user's actual password, defeating OAuth2's core value proposition of never sharing credentials with third-party clients.
- **Modern replacement** — Authorization Code + PKCE, even for public clients (SPAs, mobile apps) that previously would have used Implicit.

---

## OIDC: Adding Authentication to OAuth2

OpenID Connect (OIDC) is a thin identity layer built directly on top of OAuth2, adding a standardized **ID Token** (a JWT, see below) containing verified claims about the authenticated user's identity, alongside the OAuth2 Access Token.

```
OIDC flow (extends the standard OAuth2 Authorization Code flow):
Same as OAuth2 above, but the token exchange step ALSO returns an ID Token
(a signed JWT containing claims like sub (subject/user ID), email, name, iss (issuer), aud (audience))

The Client validates the ID Token's signature (against the Authorization Server's
published public key) and claims, establishing genuine, verifiable user identity --
THIS is the part pure OAuth2 never provided.
```

**Gotcha:** conflating the Access Token and ID Token is a common, consequential mistake.

| Token | Audience | Purpose | Format guarantee |
|---|---|---|---|
| Access Token | Resource Server | Authorize API calls | Not guaranteed to be a verifiable, inspectable format (JWT) at all in the OAuth2 spec |
| ID Token | The Client itself | Establish who logged in | Specifically standardized as a JWT by OIDC |

Using an Access Token as if it were proof of identity (without validating an actual ID Token) skips the verification step OIDC specifically exists to provide.

---

## JWT Structure & Validation

A JSON Web Token has three base64url-encoded segments separated by periods: header, payload, signature.

```
eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.<base64url signature, ~342 chars for a 2048-bit RSA key>
└──────── header ─────────┘ └──────────────────── payload ─────────────────────┘ └──────── signature ────────┘

Header (decoded): {"alg": "RS256", "typ": "JWT"}
Payload (decoded): {"sub": "1234567890", "name": "John Doe", "iat": 1516239022}
```

**Validation steps a verifier MUST perform** (skipping any of these is a real, documented vulnerability class):
```
1. Verify the signature using the issuer's public key, matching the algorithm
   declared in the header -- NEVER trust the "alg" field blindly (see the
   "alg: none" vulnerability below)
2. Verify the "exp" (expiration) claim has not passed
3. Verify the "iss" (issuer) claim matches the expected authorization server
4. Verify the "aud" (audience) claim matches this specific client/resource server
   (a token issued for a DIFFERENT application should not be accepted here)
5. Verify "nbf" (not before) if present
```

**The "alg: none" vulnerability**:
- **Mechanism** — some JWT libraries, if not configured correctly, will accept a token whose header declares `"alg": "none"` (a legitimate JWT spec option for genuinely unsigned tokens, intended for specific limited use cases) and skip signature verification entirely.
- **Impact** — an attacker who can get a verifier to accept an `alg: none` token for a context expecting a signed token can forge arbitrary claims (including impersonating any user) with zero cryptographic effort.
- **Fix** — production JWT verification should explicitly restrict acceptable algorithms to the specific one(s) actually expected (e.g. only `RS256`), never accepting whatever algorithm an incoming token happens to declare.

**The algorithm confusion vulnerability**: a related attack targets systems using asymmetric signing (RS256 — public/private key pair).
- **Mechanism** — the verifier is tricked into treating the *public* key (which is, by design, publicly known) as if it were a symmetric (HS256) signing secret.
- **Why it works** — HS256 verification just checks a shared-secret-based HMAC, so an attacker who knows the public key (trivially available, since it's meant to be public) can forge a validly-HMAC-signed token using that public key as the "secret."
- **Precondition** — the verifier doesn't strictly enforce which specific algorithm it expects for a given key.

```python
# Secure: explicitly restrict accepted algorithms, don't trust the token's own header
jwt.decode(token, public_key, algorithms=["RS256"])  # explicit algorithm allowlist

# Vulnerable: accepting whatever algorithm the token itself claims
jwt.decode(token, key, algorithms=[jwt.get_unverified_header(token)["alg"]])  # NEVER do this
```

**Gotcha:** both JWT attacks above share one root cause — letting the token's own header choose the verification algorithm; pin the algorithm per key on the verifier side.

---

## SAML Fundamentals

SAML (Security Assertion Markup Language) is an older, XML-based protocol for exchanging authentication and authorization data between an Identity Provider (IdP) and a Service Provider (SP) — predating OAuth2/OIDC and still heavily used in enterprise SSO contexts, particularly for legacy enterprise applications and certain compliance-driven environments.

```
SAML flow (SP-initiated, the more common pattern):
1. User attempts to access a protected resource at the Service Provider.
2. SP redirects the user to the Identity Provider with a SAML AuthnRequest.
3. User authenticates at the IdP (if not already authenticated there).
4. IdP generates a signed SAML Assertion (XML document containing the user's identity
   and attributes) and posts it back to the SP (typically via an auto-submitting HTML
   form, since SAML assertions are too large for a URL redirect).
5. SP validates the assertion's signature and extracts the user's identity, establishing
   a local session.
```

**Gotcha:** SAML's XML-based signature validation has historically been a rich source of vulnerabilities.
- **XML Signature Wrapping** — manipulating the XML document structure so a validly-signed element is present somewhere in the document, but a *different*, attacker-modified element is what the application actually processes.
- **What it exploits** — a mismatch between what was cryptographically verified and what was functionally acted upon.
- **SAML-specific** — a well-documented vulnerability class that doesn't have a direct equivalent in JWT's simpler, more rigid structure.

> **Key insight:** a protocol's structural complexity (XML's flexible, nested structure vs JWT's flat, simple structure) directly correlates with its historical vulnerability surface.

---

## OAuth2/OIDC vs SAML

| | OAuth2/OIDC | SAML |
|---|---|---|
| Format | JSON (JWT) | XML |
| Primary use case | API authorization (OAuth2), modern web/mobile authentication (OIDC) | Enterprise SSO, particularly legacy enterprise applications |
| Mobile-friendliness | Good (lightweight JSON, designed with mobile/native apps in mind) | Poor (XML parsing overhead, not designed with mobile in mind) |
| Token size | Generally smaller | Generally larger (XML verbosity) |
| Industry trend | Increasingly dominant for new systems | Still common in enterprise/legacy contexts, less common for new greenfield systems |

**Gotcha:** "just use OAuth2/OIDC, SAML is legacy" is directionally true for new systems but ignores enterprise reality.
- Many enterprise customers' existing identity infrastructure (particularly large organizations with established Active Directory Federation Services or similar IdP deployments) may specifically require SAML support for integration.
- A B2B SaaS product targeting enterprise customers often needs to support *both* protocols, not simply pick the "more modern" one.
- The customer's existing IdP infrastructure, not the vendor's technical preference, frequently dictates which protocol is actually usable for a given integration.

---

## SSO Architecture

Single Sign-On lets a user authenticate once with an Identity Provider and gain access to multiple, independent Service Providers without re-authenticating at each one — both OAuth2/OIDC and SAML can implement this pattern, differing in mechanism but sharing the same core architectural shape (a central IdP, multiple relying SPs trusting that IdP's assertions/tokens).

```
IdP-initiated vs SP-initiated SSO:

SP-initiated: user starts at the Service Provider, which redirects to the IdP for
authentication, then back to the SP (the flow shown above for both OAuth2 and SAML)

IdP-initiated: user starts at the Identity Provider's own portal/dashboard, selects
which SP to access, and is redirected directly to that SP with an already-valid
assertion/token (common for corporate SSO portals listing all available internal apps)
```

**Gotcha:** IdP-initiated SSO has a specific, well-documented security consideration — without proper validation, it can be more susceptible to certain replay/injection attacks.
- **Why** — the flow doesn't start with the SP's own request, so the SP must be more careful about validating that an incoming assertion was genuinely intended for it specifically, not replayed from a context intended for a different SP.
- **Consequence** — SP-initiated flows are generally considered to have a cleaner security model.
- **Guidance** — many security guidelines recommend SP-initiated as the preferred pattern where there's a choice, reserving IdP-initiated for cases where it's specifically required by the IdP's own UX model (like a corporate app launcher portal).

---

## Workload Identity & Federation

(See `11-security`'s secrets management deep-dive for the "secret zero" bootstrapping problem this solves.) Workload identity lets a non-human identity (a service, a CI pipeline, a Kubernetes pod) authenticate to external systems using the platform's own native identity primitive, rather than a distributed, manually-managed static credential.

```
Example: GitHub Actions OIDC federation to AWS

1. GitHub Actions' CI job requests an OIDC token from GitHub's own OIDC provider,
   scoped to this specific repository/workflow/branch (needs `permissions: id-token: write`).
2. The job presents this GitHub-issued OIDC token to AWS STS, calling AssumeRoleWithWebIdentity.
3. AWS, configured with a trust relationship to GitHub's OIDC provider (and a condition
   restricting WHICH repository/branch is trusted), validates the token and issues
   temporary AWS credentials.
4. The CI job uses these temporary credentials for the duration of the job only --
   no long-lived AWS access key was ever stored as a GitHub secret at all.
```

**Gotcha:** the AWS IAM trust policy's `Condition` block is the actual security boundary here.
- **Misconfiguration** — a trust policy that validates the OIDC token's issuer but doesn't also restrict the `sub` claim (which encodes the specific repository/branch/workflow in GitHub's OIDC token format) to an expected, narrow value.
- **Effect** — **any** repository in the GitHub organization (or potentially any GitHub repository at all, if even more broadly misconfigured) can assume this role.
- **Why it is missed** — the federation is technically "working" but far more permissive than intended; the actual narrowing happens in the trust policy's condition logic, not merely from having federation configured at all.
- **Check the claim format** — repositories created, renamed or transferred after 2026-07-15 (not GitHub Enterprise Server) put immutable IDs in `sub` (`repo:OWNER@OWNER-ID/REPO@REPO-ID:ref:...`), so a name-only condition will not match them; older repositories keep `repo:OWNER/REPO:...` unless they opt in.

---

## Zero Trust Architecture

(Full treatment in the dedicated deep-dive.)
- **Core assumption** — no implicit trust based on network location; every request is authenticated and authorized regardless of whether it originates from inside or outside a traditional network perimeter.
- **Gap it addresses** — the defense-in-depth gap noted in `11-security`, where perimeter-only security provides no further resistance once an attacker is inside.

```
Traditional perimeter model: "inside the corporate network" = implicitly trusted
Zero trust model: every request authenticated/authorized independently, regardless
                   of network location -- "never trust, always verify"
```

**Gotcha:** moving services onto a private network or VPN is not zero trust — if the request is still trusted because of where it came from, the perimeter model is unchanged.

---

## MFA Mechanisms

| Mechanism | Security characteristics |
|---|---|
| SMS/voice OTP | Vulnerable to SIM-swapping attacks; widely deployed but increasingly discouraged for high-security contexts |
| TOTP (authenticator apps) | Stronger than SMS (no SIM-swap vector), but still phishable (a convincing fake login page can relay a stolen TOTP code in real time) |
| Push notification approval | Convenient, but vulnerable to "MFA fatigue" attacks (repeatedly sending approval requests hoping the user eventually approves one out of annoyance/confusion) |
| Hardware security keys (FIDO2/WebAuthn) | Phishing-resistant by design (the cryptographic challenge is bound to the specific origin/domain, so a credential registered for the real site simply won't work against a convincing phishing clone) |

**Gotcha:** not all MFA is equally phishing-resistant — a common, dangerous misconception is treating "MFA is enabled" as a single, binary security state.
- **TOTP** — remains vulnerable to real-time phishing/relay attacks.
- **Push notification** — remains vulnerable to MFA-fatigue social engineering.
- **FIDO2/WebAuthn hardware keys** — provide a qualitatively different, origin-bound security guarantee that these other mechanisms structurally cannot.
- **Policy implication** — security policy decisions ("do we require MFA") should specify *which kind* of MFA for genuinely security-critical contexts, not treat MFA as a single undifferentiated checkbox.

---

## Common Production Failure Patterns

- **Missing audience (`aud`) validation on JWTs**: accepting a validly-signed token issued for a *different* application, because the verifying service never checked that the token was actually intended for it specifically — a token theft/replay vulnerability that signature validation alone doesn't prevent.
- **Overly broad OIDC/SAML trust configuration**: see Workload Identity gotcha above — a federation trust relationship technically functioning but far more permissive than intended due to an under-specified condition/restriction.
- **Long-lived refresh tokens with no revocation mechanism**: a refresh token that's valid indefinitely (or for a very long duration) with no practical way to revoke it if compromised represents a large, hard-to-remediate blast radius compared to short-lived tokens combined with an active revocation/rotation mechanism.
- **Treating all MFA as equally secure**: see MFA gotcha above.
- **IdP-initiated SSO replay vulnerabilities**: see SSO Architecture gotcha above.
- **Conflating authentication with authorization**: see AuthN vs AuthZ gotcha above — a pervasive, serious vulnerability class across many real-world systems, not a theoretical concern.

**Gotcha:** most of these failures are configurations that "work" — tokens validate, federation succeeds, MFA prompts appear — so they surface in audits or incidents, not in functional testing.
