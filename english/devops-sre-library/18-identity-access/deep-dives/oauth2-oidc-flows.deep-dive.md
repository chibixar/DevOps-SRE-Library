# Deep Dive: OAuth2 & OIDC Flows

---

## Authorization Code Flow with PKCE: Step-by-Step

PKCE (Proof Key for Code Exchange, pronounced "pixy") was originally designed for mobile/native apps (public clients that can't securely store a client secret) but is now recommended for **all** client types, including confidential clients with a backend, as a defense-in-depth measure against authorization code interception.

```
1. Client generates a cryptographically random "code_verifier" (43-128 characters)
   code_verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

2. Client computes "code_challenge" = BASE64URL(SHA256(code_verifier))
   code_challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"

3. Client redirects the user's browser to the Authorization Server:
   GET /authorize?
       response_type=code
       &client_id=abc123
       &redirect_uri=https://app.example.com/callback
       &code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
       &code_challenge_method=S256
       &state=xyz789  (CSRF protection, explained below)
       &scope=openid profile email

4. User authenticates at the Authorization Server, consents to the requested scopes.

5. Authorization Server redirects back to the Client's redirect_uri:
   https://app.example.com/callback?code=AUTH_CODE_HERE&state=xyz789

6. Client verifies the returned "state" matches what it originally sent (CSRF check).

7. Client exchanges the authorization code for tokens, this time including the
   ORIGINAL code_verifier (not the challenge):
   POST /token
       grant_type=authorization_code
       &code=AUTH_CODE_HERE
       &redirect_uri=https://app.example.com/callback
       &client_id=abc123
       &code_verifier=dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk

8. Authorization Server recomputes SHA256(code_verifier) and checks it matches the
   code_challenge from step 3 -- if it matches, issues the Access Token (and ID
   Token, if "openid" scope was requested) and optionally a Refresh Token.
```

**Why PKCE specifically prevents authorization code interception attacks**:

| | Without PKCE | With PKCE |
|---|---|---|
| Interception | Attacker intercepts the authorization code in step 5 — e.g. via a malicious app on the same mobile device registering the same custom URL scheme as the legitimate app, a known real-world attack against native mobile OAuth flows | Same interception is still possible |
| Exchange | Attacker exchanges that stolen code for tokens themselves in step 7, impersonating the legitimate client entirely | Attacker would also need the original `code_verifier` — generated and held only in the legitimate client's memory, never transmitted until the final token exchange step, and never exposed in the browser-visible redirect |
| Outcome | Full impersonation | The intercepted code alone is insufficient — the Authorization Server rejects a token request whose `code_verifier` doesn't hash to match the `code_challenge` originally submitted alongside that specific code |

---

## The `state` Parameter: CSRF Protection

The `state` parameter (step 3/6 above):
- **What it is** — a client-generated, unpredictable value the client stores locally (e.g. in a session or cookie) before redirecting to the Authorization Server, then verifies matches on the callback.
- **Attack it prevents** — an attacker tricks a victim's browser into completing an OAuth flow using the *attacker's* account, which would otherwise let the attacker potentially link their own account to the victim's session.
- **"Login CSRF"** — the victim ends up unknowingly authenticated as the attacker, which can be leveraged for various follow-on attacks depending on the application's specific logic.

**Gotcha:** `state` is NOT the same thing as PKCE's `code_verifier`/`code_challenge` pair, despite both being randomly-generated strings involved in the flow.

| Mechanism | Protects against |
|---|---|
| `state` | CSRF |
| PKCE | Authorization code interception |

A correct implementation needs **both**, not one as a substitute for the other — conflating them (a genuinely common point of confusion for engineers newer to OAuth2) can lead to implementations that correctly handle one threat while remaining vulnerable to the other. (RFC 9700 does allow relying on PKCE alone for CSRF protection, but only when the client has confirmed that the Authorization Server enforces PKCE; sending `state` as well does not depend on that.)

---

## Client Credentials Flow: Pure Machine-to-Machine

```
POST /token
    grant_type=client_credentials
    &client_id=service-a
    &client_secret=SUPER_SECRET_VALUE
    &scope=read:inventory

Response: { "access_token": "...", "token_type": "Bearer", "expires_in": 3600 }
```

- **No user involved** — this flow exists specifically for service-to-service authentication where there's no human resource owner to authenticate or consent on behalf of.
- **The catch** — the `client_secret` functions as the service's own long-lived credential, which reintroduces the "secret zero" problem covered in `11-security`'s secrets management deep-dive.
- **Modern replacement** — many architectures replace this flow entirely with workload identity federation (see the Tier 1 file's coverage and `11-security`'s dynamic secrets discussion) specifically to avoid needing to store and protect a long-lived `client_secret` at all.

---

## Refresh Token Rotation

A refresh token, by design, has a much longer lifetime than an access token:

| Token | Typical lifetime | Why |
|---|---|---|
| Access token | Short-lived — minutes to a couple hours | Limits the damage window if one is somehow leaked |
| Refresh token | Days, weeks, or longer | Avoids re-prompting the user |

That longer lifetime makes refresh token security disproportionately important — a leaked refresh token has a much longer window of exploitability than a leaked access token.

**Refresh token rotation** mitigates this:
1. Every time a refresh token is used to obtain a new access token, the Authorization Server also issues a **new** refresh token and invalidates the old one — a refresh token can only be used once.
2. If an attacker steals a refresh token and uses it before the legitimate client does, the legitimate client's *next* attempt to use its (now-invalidated) original refresh token will fail.
3. That failure is itself a detectable signal ("refresh token reuse detected") the Authorization Server can use to immediately revoke the entire token family (all tokens derived from that original refresh token chain).
4. Result — the attacker's exploitation window is limited and the system is alerted to a likely compromise.

```
Normal flow:
RT1 used -> issues AT1 + RT2 (RT1 now invalid)
RT2 used -> issues AT2 + RT3 (RT2 now invalid)

Attack detection scenario:
RT1 stolen by attacker
Attacker uses RT1 -> issues AT_attacker + RT2 (RT1 now invalid)
Legitimate client later tries to use RT1 (doesn't know it was stolen/already used)
  -> REJECTED, and the reuse of an already-invalidated token is flagged as a signal
     of likely compromise -> entire token family (RT2 and anything derived from it)
     is revoked immediately, limiting the attacker's window
```

---

## Token Introspection vs Self-Contained Validation

| | Self-contained (JWT) validation | Token introspection (RFC 7662) |
|---|---|---|
| Mechanism | Resource Server validates the JWT's signature/claims locally, no network call needed | Resource Server calls the Authorization Server's introspection endpoint to ask "is this token still valid" |
| Revocation handling | Cannot detect revocation before the token's natural expiry (the JWT itself doesn't know it's been revoked) | Correctly reflects revocation immediately, since the Authorization Server is asked directly, in real time |
| Latency/scalability | No extra network call per request — faster, more scalable | Extra network round-trip per validated request — adds latency and a new dependency on the Authorization Server's availability |

**The fundamental trade-off**:
- **Self-contained JWT validation** — trades immediate revocation accuracy for performance/scalability. A revoked JWT remains technically "valid" by self-contained validation until it naturally expires, which is why access tokens are kept short-lived specifically to bound this exposure window.
- **Introspection** — trades that performance/scalability for always-accurate, real-time revocation status, at the cost of making the Authorization Server a synchronous dependency for every single resource access — a potential bottleneck and availability risk that self-contained validation specifically avoids.
- **Hybrid** — systems requiring immediate, guaranteed revocation (e.g. for highly sensitive operations) may use introspection or a hybrid approach (short-lived JWTs for most traffic, introspection for a specific subset of highly sensitive operations) rather than universally picking one approach.

---

## Scope Design and the Principle of Least Privilege

```
BAD: a single broad "api:access" scope granting full access to everything
GOOD: granular scopes like "read:inventory", "write:orders", "read:user:profile"
```

**Gotcha:** overly broad scopes undermine OAuth2's core value proposition of limiting what a client can actually do with a granted token.
- **Blast radius** — a client that only needs to read a user's profile information but is granted (or requests, and is carelessly approved for) a broad "full account access" scope creates unnecessary blast radius if that specific client is ever compromised.
- **Design rule** — scope design should map granularly to actual, specific access needs.
- **Consent rule** — Authorization Servers/resource owners should be able to meaningfully understand and evaluate what they're actually granting when consenting to a specific, well-named scope, rather than a vague, all-encompassing one that obscures the actual access being granted.

---

## Common Implementation Mistakes Beyond the Spec Itself

- **Validating the JWT's signature but not its claims** (`exp`, `iss`, `aud`) — see Tier 1 for why each of these specifically matters; signature validity alone only proves the token wasn't tampered with, not that it's still valid, intended for this service, or issued by the expected issuer.
- **Storing tokens insecurely on the client side**: access/refresh tokens stored in `localStorage` in a browser-based SPA are accessible to any JavaScript running on the page, including injected malicious scripts (XSS).
  - `httpOnly` cookies (inaccessible to JavaScript) are generally preferred for token storage in browser contexts specifically to mitigate this exposure.
  - The cost — separate CSRF protections are needed, since cookies are automatically sent by the browser (unlike tokens explicitly attached via JavaScript to each request).
- **Not validating the redirect_uri strictly**: an Authorization Server that performs loose/partial matching on the registered `redirect_uri` (e.g. allowing any URI with a registered domain as a prefix, rather than requiring an exact match) can be exploited to redirect the authorization code to an attacker-controlled endpoint — strict, exact-match `redirect_uri` validation is a standard, important hardening measure.
