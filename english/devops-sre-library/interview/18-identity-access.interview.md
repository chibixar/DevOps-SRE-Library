# Interview: Identity & Access

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`identity-access.md`](../18-identity-access/identity-access.md)

---

## Warm-up

> [!question]- 1. What is the difference between authentication and authorization?
> Authentication (AuthN) answers "who are you?". Authorization (AuthZ) answers "what are you allowed to do?".
>
> AuthN uses passwords, certificates, biometrics or tokens. AuthZ uses RBAC, ABAC or a policy engine. They are separate checks and normally happen in that order: establish identity, then evaluate permission for this specific action on this specific resource.
>
> The classic production bug is treating "logged in" as "allowed". The API verifies the session, but never checks whether this user may read invoice 1234. That is broken access control: missing function-level or object-level authorization in OWASP terms. A user changes an ID in the URL and reads someone else's data.
>
> Practical rules: deny by default, enforce on the server (hiding a button in the UI is not authorization), and write negative tests that prove user A cannot touch user B's objects.
>
> **Follow-up:** *Which HTTP status for each failure?* — 401 means not authenticated (despite the name "Unauthorized"); 403 means authenticated but not permitted. Some APIs return 404 to avoid revealing that an object exists.

> [!question]- 2. What is OAuth2, and what problem does it solve?
> OAuth2 is an authorization framework. It lets an application get limited access to a user's resources on another service without the user giving that application their password.
>
> There are four roles:
>
> | Role | Meaning |
> |---|---|
> | Resource Owner | The user who owns the data |
> | Client | The application that wants access |
> | Authorization Server | Authenticates the user, gets consent, issues tokens |
> | Resource Server | Hosts the API and validates tokens |
>
> The client receives a token that is limited by scopes, audience and lifetime, and can be revoked without changing the user's password.
>
> What it does not do is tell the client who the user is. "This app may read my contacts" is not the same as "this app has verified my identity". Using plain OAuth2 as a login protocol led to real vulnerabilities, for example an app accepting an access token that was issued to a different app. OIDC was created to close that gap.
>
> **Follow-up:** *Is a confidential client the same as a trusted client?* — No. It means the client can keep a credential secret, such as a backend server. SPAs and mobile apps are public clients.

> [!question]- 3. What does OIDC add on top of OAuth2?
> OpenID Connect is a thin identity layer on OAuth2. Its main addition is the ID Token: a signed JWT that tells the client who authenticated, when, and by which issuer.
>
> It also standardizes:
>
> - The `openid` scope that triggers OIDC behaviour, plus `profile` and `email`.
> - Claims such as `iss`, `sub`, `aud`, `exp`, `iat` and `nonce`.
> - A UserInfo endpoint.
> - Discovery at `/.well-known/openid-configuration`, which points to the JWKS with the signing keys.
>
> The client validates the ID Token signature and claims, and only then creates its own session. The stable user key is the pair `iss` + `sub`. Do not use email as the primary key: it can change, be reassigned, or be unverified, and matching accounts on email across providers is a known account-takeover path.
>
> **Follow-up:** *What is `nonce` for?* — The client sends a random value in the authorization request and checks that the same value appears inside the ID Token. That binds the token to this login attempt and blocks replay or injection.

> [!question]- 4. Access Token, ID Token, Refresh Token: who is each one for?
> The Access Token is for the Resource Server, the ID Token is for the Client, and the Refresh Token is for the Authorization Server.
>
> | Token | Audience | Purpose | Format |
> |---|---|---|---|
> | Access | API | Authorize calls | Opaque or JWT (OAuth2 does not say) |
> | ID | Client app | Prove who logged in | Always a JWT |
> | Refresh | Authorization Server | Get new access tokens | Usually opaque |
>
> Common mistakes:
>
> - Sending an ID Token to an API as a bearer credential. Its `aud` is the client, not the API.
> - A client treating an access token as proof of login, or parsing it for user data. The client should treat it as opaque, even if it happens to look like a JWT.
> - Sending a refresh token to an API.
>
> Lifetimes differ on purpose: access tokens last minutes to an hour or two, refresh tokens days or longer. So refresh tokens need the strongest storage and revocation controls.
>
> **Follow-up:** *Is there a standard JWT access token?* — Yes, RFC 9068 defines a profile with `typ: at+jwt`, but providers are not obliged to use it.

> [!question]- 5. What is the structure of a JWT? Is it encrypted?
> A signed JWT has three base64url segments separated by dots: header, payload and signature. It is signed, not encrypted: anyone who holds the token can read the payload.
>
> ```
> header    {"alg":"RS256","typ":"JWT","kid":"key-2"}
> payload   {"iss":"https://auth.example.com","sub":"u42","aud":"orders-api","exp":1900000000}
> signature sign(base64url(header) + "." + base64url(payload))
> ```
>
> ```bash
> # Inspect the payload (decoding only, no verification)
> echo "$TOKEN" | cut -d. -f2 | tr '_-' '/+' | base64 -d 2>/dev/null
> ```
>
> Consequences: never put secrets or unnecessary personal data in claims, and do not paste production tokens into online decoders, because a live token is a credential. If you need confidentiality, use JWE (encrypted, five segments) or an opaque token.
>
> Integrity only exists if the verifier actually checks the signature with a key and algorithm it chose itself.
>
> **Follow-up:** *What is `kid`?* — A hint that says which key in the issuer's JWKS signed the token, so keys can be rotated. It is untrusted input: only use it to select among keys you already trust.

> [!question]- 6. What is SAML, and how does it compare with OIDC?
> SAML 2.0 is an XML-based standard for passing signed statements about a user from an Identity Provider (IdP) to a Service Provider (SP). It is mainly used for enterprise web SSO.
>
> | | OIDC / OAuth2 | SAML |
> |---|---|---|
> | Format | JSON, JWT | XML assertions |
> | Built for | Web, mobile, APIs | Browser SSO |
> | Mobile and native | Good | Poor |
> | Message size | Smaller | Larger |
> | Typical today | New applications | Enterprise and legacy integrations |
>
> For a new system I would choose OIDC. But a B2B product often has to support both, because the customer's existing IdP and policies decide what can be integrated, not the vendor's preference. A common design is to put a broker in front of the application: the app speaks only OIDC, and the broker accepts SAML from customers.
>
> **Follow-up:** *Does SAML do API authorization?* — Not in practice. SAML establishes a browser session; APIs are normally protected with OAuth2 tokens.

> [!question]- 7. How does SSO work, and what is the difference between SP-initiated and IdP-initiated?
> With SSO the user authenticates once at a central IdP, and many applications trust the IdP's signed assertions or tokens instead of checking passwords themselves.
>
> The second application redirects the browser to the IdP, the IdP sees its own session cookie, and returns an assertion without prompting again. Each application still keeps its own local session.
>
> - **SP-initiated:** the user starts at the application, which sends a request to the IdP and receives a response tied to that request.
> - **IdP-initiated:** the user clicks a tile in the IdP portal, and the IdP sends an unsolicited assertion to the application.
>
> SP-initiated is preferred, because the SP can correlate the response with a request it created. IdP-initiated loses that check and is more exposed to replay and injection.
>
> Trade-off: SSO gives central MFA and offboarding, but the IdP becomes a high-value target and a single point of failure.
>
> **Follow-up:** *Does disabling a user in the IdP log them out everywhere?* — Not automatically. Local sessions and tokens live until they expire unless you have back-channel logout, revocation, or provisioning such as SCIM.

> [!question]- 8. Compare the common MFA methods. Are they equally secure?
> No. The key property is phishing resistance, and only origin-bound public-key methods such as FIDO2/WebAuthn have it.
>
> | Method | Main weakness |
> |---|---|
> | SMS or voice OTP | SIM swap, number porting, telecom interception, real-time phishing |
> | TOTP app | Code can be relayed by a real-time phishing proxy |
> | Push approval | MFA fatigue: repeated prompts until the user accepts |
> | FIDO2 / WebAuthn | Resists phishing; recovery and fallback become the weak point |
>
> Push is improved by number matching, context (location, application) and rate limits, but it is still not phishing-resistant.
>
> So "MFA is enabled" is not a meaningful security statement by itself. Policy should say which factor is required: phishing-resistant for administrators, production access and the IdP itself, with weaker factors removed for those accounts. If a user can fall back to SMS, the attacker simply chooses SMS.
>
> **Follow-up:** *Why can a proxy steal a session even with TOTP?* — The proxy forwards password and code to the real site and keeps the resulting session cookie.

## Core

> [!question]- 9. Walk me through the Authorization Code flow with PKCE.
> The client sends the user to the Authorization Server with a hashed secret, gets back a one-time code, and exchanges the code plus the original secret for tokens.
>
> 1. Client creates a random `code_verifier` (43-128 characters).
> 2. `code_challenge = BASE64URL(SHA256(code_verifier))`.
> 3. Browser is redirected:
>
> ```
> GET /authorize?response_type=code&client_id=abc123
>   &redirect_uri=https://app.example.com/callback
>   &scope=openid%20profile&state=xyz789&nonce=n-42
>   &code_challenge=E9Melh...&code_challenge_method=S256
> ```
>
> 4. User authenticates and consents.
> 5. Redirect back with `?code=...&state=xyz789`.
> 6. Client checks `state`.
> 7. Client calls the token endpoint:
>
> ```
> POST /token
> grant_type=authorization_code&code=...&client_id=abc123
> &redirect_uri=https://app.example.com/callback&code_verifier=dBjf...
> ```
>
> 8. Server hashes the verifier, compares it with the stored challenge, and returns access, ID and optionally refresh tokens.
>
> Tokens never appear in the browser URL. A confidential client also authenticates at step 7; PKCE does not replace client authentication.
>
> **Follow-up:** *Why is the code exposed at all?* — The front channel is the only way to get back from the browser to the app; that is why the code alone must be useless.

> [!question]- 10. What attack does PKCE stop, and does a backend web app need it?
> PKCE stops an attacker from using a stolen or injected authorization code. Yes, current guidance recommends it for every client type, including confidential ones.
>
> The original threat was native mobile: a malicious app registers the same custom URL scheme as the real app and receives the redirect with the code. Without PKCE, a public client's code plus the public `client_id` is enough to get tokens. With PKCE the attacker also needs the `code_verifier`, which never appeared in the browser redirect.
>
> For a backend app the client secret already protects the token call against an outsider. It does not protect against code injection: an attacker feeds a victim's stolen code into their own session with the legitimate client, which then authenticates to the token endpoint normally. PKCE (or OIDC `nonce`) catches this because the verifier in that session does not match.
>
> Use `S256`, not `plain`. The server should require PKCE for clients that use it and reject a verifier when no challenge was sent, otherwise an attacker can strip the parameter (downgrade).
>
> **Follow-up:** *Does PKCE protect against XSS in an SPA?* — No. Injected script runs as your app and can read tokens or start its own flow.

> [!question]- 11. What is the `state` parameter for? Is it redundant with PKCE?
> `state` is CSRF protection for the redirect. The client generates an unpredictable value, binds it to the user's browser session, and rejects any callback that does not carry the same value.
>
> Without it, an attacker can start a flow with their own account, take the callback URL, and make the victim's browser open it. The victim is then logged in as the attacker, or the attacker's external account gets linked to the victim's profile. This is login CSRF.
>
> The two mechanisms address different things:
>
> | Mechanism | Main protection | Checked by |
> |---|---|---|
> | `state` | CSRF on the callback | Client |
> | PKCE | Code interception and injection | Authorization Server |
> | `nonce` | ID Token replay and injection | Client |
>
> A nuance worth mentioning: the OAuth Security Best Current Practice (RFC 9700) allows relying on PKCE for CSRF protection when the server is known to enforce PKCE. In an interview and in most codebases I would still send and verify `state`; it is cheap and does not depend on server behaviour.
>
> **Follow-up:** *Can you put the return URL in `state`?* — Yes, but integrity-protect it or keep it server-side and validate it, otherwise you create an open redirect.

> [!question]- 12. Which OAuth2 grant types are deprecated, why, and what replaces them?
> The Implicit grant and the Resource Owner Password Credentials grant. Use Authorization Code with PKCE instead.
>
> - **Implicit** returned the access token directly in the URL fragment. It could leak through browser history, redirects or malicious extensions, could be injected by an attacker, and could not be bound to the client. It existed because browsers once could not call the token endpoint cross-origin; CORS removed that reason.
> - **Password grant** made the client handle the user's password. That defeats the purpose of OAuth, trains users to type passwords into third-party apps, and does not work well with MFA, federation or passkeys.
>
> Precise wording: RFC 9700 says the password grant must not be used and implicit should not be used. OAuth 2.1, which is still an IETF draft, drops both.
>
> What remains: Authorization Code + PKCE for users, Client Credentials for machines, Refresh Token for renewal, and Device Authorization for devices without a usable browser.
>
> **Follow-up:** *A legacy CLI uses the password grant. Migration?* — Authorization Code with PKCE and a loopback redirect, or the device flow for headless hosts.

> [!question]- 13. When do you use the Client Credentials grant, and what is its weakness?
> For machine-to-machine calls with no user involved. The service authenticates as itself and receives an access token.
>
> ```bash
> curl -s -u "service-a:$CLIENT_SECRET" \
>   -d grant_type=client_credentials -d scope=read:inventory \
>   https://auth.example.com/oauth2/token
> ```
>
> Only confidential clients may use it. There is normally no refresh token; the client just requests a new access token.
>
> The weakness is that the `client_secret` is a long-lived shared secret. You have to distribute, store and rotate it, which is the "secret zero" problem again.
>
> Better options, in order of preference:
>
> - Workload identity federation: the platform issues a short-lived signed token that is exchanged for access.
> - Client authentication with a private key (`private_key_jwt`) or mTLS, so no shared secret crosses the wire.
> - If a secret is unavoidable: a secrets manager, narrow scopes, two active secrets for rotation.
>
> Production gotcha: cache the access token until shortly before `expires_in`. Requesting one per API call overloads the token endpoint and hits rate limits.
>
> **Follow-up:** *How does the API know which user it is acting for?* — It does not. If you need user context downstream, look at token exchange (RFC 8693).

> [!question]- 14. What must a service check when it validates a JWT?
> Signature with an expected algorithm and trusted key, then expiry, issuer, audience and not-before. After that comes authorization.
>
> 1. **Signature** using the issuer's key, with an algorithm allowlist configured in the verifier.
> 2. **`exp`** is in the future, with only a small clock-skew allowance.
> 3. **`iss`** exactly matches the expected issuer.
> 4. **`aud`** contains this service.
> 5. **`nbf`**, if present, has passed.
>
> ```python
> claims = jwt.decode(
>     token, public_key,
>     algorithms=["RS256"],
>     audience="orders-api",
>     issuer="https://auth.example.com",
>     options={"require": ["exp", "iss", "aud"]},
> )
> ```
>
> Missing `aud` checks are the most common gap: a token legitimately issued for another application of the same IdP is accepted by yours. A valid signature only proves the token was not altered.
>
> Also: check token type so an ID Token is not accepted as an access token, cache the JWKS and refresh it on an unknown `kid` with rate limiting, and never take a key URL from the token header without an allowlist.
>
> **Follow-up:** *Gateway already validates. Is that enough?* — Only if services cannot be reached around it, and object-level authorization still belongs in the service.

> [!question]- 15. Explain the `alg: none` and algorithm confusion attacks.
> Both happen because the verifier lets the token's own header decide how it should be verified.
>
> **`alg: none`:** the JWT spec allows unsecured tokens. A badly configured library accepts a header with `"alg":"none"` and an empty signature, so an attacker writes any claims they like.
>
> **Algorithm confusion:** the service expects RS256 and holds the issuer's public key. The attacker creates a token with `"alg":"HS256"` and signs it with HMAC, using the bytes of that public key as the secret. If the library picks the algorithm from the header and is given the same key, the HMAC verifies. The public key is public, so anyone can do this.
>
> ```python
> jwt.decode(token, public_key, algorithms=["RS256"])   # safe: pinned
>
> alg = jwt.get_unverified_header(token)["alg"]
> jwt.decode(token, public_key, algorithms=[alg])       # never do this
> ```
>
> Defences: pin the algorithm per key, keep symmetric and asymmetric keys as different types in code, reject `none`, and use a maintained library. Many modern libraries block these by default, but custom wrappers reintroduce them.
>
> **Follow-up:** *Why prefer asymmetric signing between services?* — With HS256 every verifier holds the signing secret and can forge tokens.

> [!question]- 16. JWT local validation or token introspection: how do you choose?
> Local validation is fast and independent of the Authorization Server but cannot see revocation. Introspection (RFC 7662) sees revocation immediately but adds a network call and a hard dependency.
>
> | | Local JWT validation | Introspection |
> |---|---|---|
> | Latency | No extra call | One round trip (unless cached) |
> | Revocation | Visible only at expiry | Current |
> | IdP outage | Existing tokens keep working | Requests fail |
> | Token type | JWT | Any, including opaque |
>
> My usual design: short-lived JWTs (5-15 minutes) for most traffic, and introspection or a fresh permission check for high-risk operations such as payments or admin changes.
>
> Caching introspection results reduces load but reintroduces a revocation delay equal to the cache TTL, so it must be a deliberate number.
>
> A middle option is a deny list: publish revoked session or token IDs to services. It is small because entries only need to live until the token would have expired anyway.
>
> **Follow-up:** *Can you revoke a JWT?* — You can revoke it at the server, but a local verifier will not know until `exp` unless you push that information to it.

> [!question]- 17. How does refresh token rotation work and what does reuse detection catch?
> Every time a refresh token is used, the server returns a new one and invalidates the old one. If an invalidated token shows up again, the server assumes theft and revokes the whole token family.
>
> ```
> RT1 -> AT1 + RT2   (RT1 spent)
> RT2 -> AT2 + RT3   (RT2 spent)
>
> Theft:
> attacker uses RT1 -> attacker holds RT2
> real client uses RT1 -> reuse detected -> revoke the family
> ```
>
> It works in either order, because one of the two parties will eventually present a spent token. It is detection, not prevention: the attacker has access until the other party shows up, and if the real user never returns, nothing is detected. So also set an absolute lifetime and an idle timeout.
>
> Production gotcha: benign reuse. Two browser tabs, parallel workers, or a lost response followed by a retry can present the same token twice and log the user out. Serialize refresh in the client, and some servers offer a short reuse grace period.
>
> **Follow-up:** *Alternative to rotation?* — Sender-constrained tokens (mTLS-bound or DPoP), where a stolen token is useless without the client's private key.

> [!question]- 18. Where should a browser application keep tokens?
> Preferably not in JavaScript at all. Use a backend-for-frontend: the server does the OAuth flow, keeps the tokens, and gives the browser only a session cookie with `HttpOnly`, `Secure` and `SameSite`.
>
> | Storage | Exposure |
> |---|---|
> | `localStorage` | Any script on the page, including XSS, can read and exfiltrate it; persists |
> | In memory | Harder to steal, lost on reload; XSS can still use the app |
> | `HttpOnly` cookie | Script cannot read it, but it is sent automatically, so CSRF protection is needed |
>
> Be honest about the limit: `HttpOnly` stops token exfiltration, but malicious script can still send requests from the victim's browser while the page is open. So XSS prevention, a Content Security Policy and dependency hygiene still matter.
>
> CSRF protection means `SameSite` plus anti-CSRF tokens or strict `Origin` checking on state-changing requests.
>
> For native apps, use the OS keychain or keystore, and do the login in the system browser, not an embedded webview.
>
> **Follow-up:** *Why not a webview?* — The app can read what the user types, and the IdP session is not shared.

> [!question]- 19. Why do scope design and `redirect_uri` validation matter?
> Scopes limit what a leaked token can do. Exact `redirect_uri` matching controls where the authorization code is delivered.
>
> **Scopes:** a single `api:access` scope means every client can do everything. Use specific ones such as `read:inventory` and `write:orders`, request only what is needed, and make consent text understandable. Scopes limit the client, not the user: the API must still check that this user may access this object. A token with `read:orders` does not mean "read all orders".
>
> **Redirect URI:** if the server matches by prefix, wildcard subdomain or domain only, an attacker may find an open redirect or a takeover-able subdomain under that pattern and receive the code. Register full URIs and compare them exactly. The main exception is native apps on a loopback address, where the port may vary.
>
> Production gotcha: preview environments tempt teams to register `https://*.example.dev/callback`. Use a separate non-production client, or a fixed callback broker, never a wildcard on the production client.
>
> **Follow-up:** *Scopes or roles?* — Scopes say what the app was delegated; roles say what the user is. The effective permission is the intersection.

> [!question]- 20. Describe the SP-initiated SAML flow.
> The SP redirects the browser to the IdP with an AuthnRequest, the IdP authenticates the user and posts a signed response back, and the SP validates it and creates a local session.
>
> 1. User requests a protected page at the SP.
> 2. SP creates an `AuthnRequest` with a unique `ID` and redirects:
>    `GET https://idp.example.com/sso?SAMLRequest=...&RelayState=...`
> 3. User authenticates at the IdP, or reuses an IdP session.
> 4. IdP returns an HTML form that auto-submits `SAMLResponse` by POST to the SP's Assertion Consumer Service (ACS) URL. POST is used because signed XML is too large for a redirect URL.
> 5. SP verifies signature and conditions, extracts the identity and attributes, sets its session cookie, and uses `RelayState` to return the user to the original page.
>
> The IdP and SP never need to talk directly; the browser carries the messages. Trust is established in advance by exchanging metadata with entity IDs, endpoints and certificates.
>
> `RelayState` is not protected: validate it against allowed local paths, or you have an open redirect.
>
> **Follow-up:** *A common cause of intermittent SAML failure?* — Clock skew against the assertion's short validity window.

> [!question]- 21. What is workload identity federation? Explain it with CI deploying to a cloud.
> A workload proves who it is with a short-lived token signed by its platform, and exchanges it for temporary credentials. No long-lived key is stored anywhere.
>
> GitHub Actions to AWS:
>
> 1. The job requests an OIDC token from GitHub's issuer. The workflow needs `permissions: id-token: write`.
> 2. The token contains claims such as `sub=repo:my-org/infra:ref:refs/heads/main` and `aud=sts.amazonaws.com`. Repositories created after 2026-07-15 put immutable IDs in `sub`: `repo:my-org@123456/infra@456789:ref:...`.
> 3. The job calls `sts:AssumeRoleWithWebIdentity`.
> 4. STS verifies the signature against the registered OIDC provider and evaluates the role's trust policy conditions.
> 5. STS returns temporary credentials, one hour by default.
>
> ```yaml
> permissions:
>   id-token: write
>   contents: read
> ```
>
> The same pattern exists for Kubernetes pods (service account tokens to cloud IAM) and for other CI systems and clouds.
>
> Trade-off: you now depend on the issuer and on getting the trust conditions right. A stolen temporary credential still works until it expires, so keep the role narrow.
>
> **Follow-up:** *What secret is left in CI?* — None for cloud access; only the role ARN, which is not secret.

> [!question]- 22. Why are long-lived cloud keys in CI a problem if the secret store is secure?
> Because the risk is built into the credential, not only into how it is stored. It is valid indefinitely and works from anywhere for whoever holds it.
>
> - **No context binding:** the key cannot tell a legitimate pipeline run from an attacker's laptop.
> - **Many exposure paths:** CI administrators, a job that echoes environment variables, a malicious dependency or third-party action, a compromised runner.
> - **Rotation is manual** and in practice skipped for years, because nothing forces it.
> - **Offboarding:** someone who copied the key keeps access after leaving.
>
> Federation changes three things: the credential expires in minutes to hours, it can only be obtained by a run with matching claims, and there is no standing secret to steal.
>
> | Leaked | Exploitable for |
> |---|---|
> | Static access key | Until someone revokes it |
> | Temporary session | Until expiry, and cannot be renewed without a new platform token |
>
> It is not a complete defence: malicious code inside an authorized job can use the credentials while it runs. Protect the branch, pin third-party actions and apply least privilege.
>
> **Follow-up:** *How do you find the old keys?* — IAM credential report and access-key last-used data, then deactivate before deleting.

> [!question]- 23. What is Zero Trust?
> Zero Trust means no request is trusted because of where it comes from. Every access is authenticated and authorized explicitly: "never trust, always verify".
>
> Three principles:
>
> 1. **Verify explicitly** using identity, device health, context and data sensitivity.
> 2. **Least privilege**, ideally just-in-time and just-enough, not standing access.
> 3. **Assume breach:** segment, log, and limit what one compromised component can reach.
>
> It addresses the weakness of the perimeter model: one phished laptop or leaked VPN credential puts the attacker "inside", where lateral movement meets little resistance.
>
> Assume breach changes the design question from "how do we keep them out?" to "when something is compromised, how fast do we detect it and how far can it spread?".
>
> Moving services to a private network or VPN is not Zero Trust. If location still grants trust, nothing has changed. Zero Trust also does not mean removing firewalls; network controls remain a layer, just not the source of trust.
>
> **Follow-up:** *Is there a reference?* — NIST SP 800-207, which describes a policy decision point and policy enforcement points.

> [!question]- 24. What is BeyondCorp, and why did removing the VPN matter?
> BeyondCorp is Google's published Zero Trust implementation. Employees reach internal applications the same way from the office or the internet, through an access proxy that authorizes each request using user identity and device trust.
>
> A traditional VPN grants broad network-level access once you connect, and internal apps often treat "on the VPN" as sufficient. That is perimeter trust extended to every laptop at home: far more standing access than any task needs, and a stolen VPN session gets all of it.
>
> So the point is not adding checks on top of the VPN. It is removing the step that grants broad access and replacing it with per-application decisions.
>
> What you need to do this:
>
> - Strong identity with phishing-resistant MFA.
> - A device inventory and device certificates or posture signals.
> - An identity-aware proxy in front of each application.
> - Applications that cannot be reached by bypassing the proxy.
>
> Gotchas: non-HTTP protocols such as SSH and databases need their own broker, and the proxy and IdP become critical dependencies.
>
> **Follow-up:** *How do you stop proxy bypass?* — Network policy allowing only the proxy, and the app verifying the proxy's signed identity assertion.

> [!question]- 25. What is microsegmentation?
> Microsegmentation replaces broad network zones with explicit allow rules between specific workloads, with default deny. It limits lateral movement after a compromise.
>
> A traditional design has DMZ, internal and database zones, and almost anything inside "internal" can talk to anything else. In a segmented design, the reporting service can reach the reporting database on 5432 and nothing else.
>
> ```yaml
> apiVersion: networking.k8s.io/v1
> kind: NetworkPolicy
> metadata:
>   name: default-deny
>   namespace: payments
> spec:
>   podSelector: {}
>   policyTypes: [Ingress, Egress]
> ```
>
> Then add narrow allow policies. Production gotchas:
>
> - Default deny on egress also blocks DNS; allow it explicitly.
> - NetworkPolicy does nothing if the CNI does not enforce it.
> - Roll out by observing real flows first, or you will find monthly jobs the hard way.
>
> It complements mTLS: network policy limits who can connect, mTLS proves who is connecting.
>
> **Follow-up:** *Why egress too?* — To stop a compromised pod from exfiltrating data or reaching the metadata service.

> [!question]- 26. How does authentication work with passkeys or WebAuthn?
> It is public-key challenge-response. At registration the authenticator creates a key pair for that site; the site stores only the public key. At login the authenticator signs the site's fresh challenge with the private key.
>
> **Registration:** the relying party sends a random challenge; the authenticator (built into the device, or a separate security key) creates a key pair scoped to the site's RP ID and returns the public key and credential ID.
>
> **Login:** the relying party sends a new challenge; the user unlocks the authenticator with a touch, PIN or biometric; it signs data that covers the RP ID and a hash of the client data, which includes the challenge and the origin. The server verifies the signature, challenge, origin and RP ID.
>
> Why this beats passwords:
>
> - The server holds no secret worth stealing; a database leak of public keys does not allow login.
> - Nothing reusable crosses the network.
> - Each site has a different key, so no credential reuse.
> - The browser enforces which site may use the credential.
>
> Biometrics stay on the device; the site never receives them.
>
> **Follow-up:** *Is a passkey one factor or two?* — With user verification it combines possession with PIN or biometric, so it can satisfy MFA on its own.

> [!question]- 27. RBAC versus ABAC, and why externalize authorization into a policy engine?
> RBAC grants permissions to roles. ABAC decides from attributes of the user, resource and context: department, ownership, status, time. Externalizing moves those rules out of application code into a policy evaluated by an engine such as OPA or Cedar.
>
> ```python
> decision = engine.evaluate(user=user, action="delete", resource=invoice)
> if not decision.allow:
>     raise PermissionDenied()
> ```
>
> Hardcoded `if` chains get copied between services and drift, cannot be audited without reading all the code, and need a deploy for every permission change. As policy they are versioned, unit-tested, reviewed by security and released independently.
>
> ABAC and policy engines go together: a role lookup is a simple table, but combinations of attributes quickly become unreadable in application code.
>
> Costs: another component and language, the need to get the right data to the engine, latency, and a new failure mode. For a small app with three roles, plain RBAC in a shared library is enough.
>
> **Follow-up:** *Decision point versus enforcement point?* — The engine decides; the application or proxy enforces. A decision that nobody enforces protects nothing.

## Deep

> [!question]- 28. Which checks must a SAML Service Provider perform on an assertion, and what does each prevent?
> A valid signature only proves the IdP issued it. The other checks prove it was issued for this SP, for this login, and recently.
>
> | Check | Prevents |
> |---|---|
> | Signature with the pre-configured IdP certificate | Forged or altered assertions |
> | `Issuer` is the expected IdP | Cross-tenant or wrong-IdP assertions |
> | `AudienceRestriction` includes this SP | Assertion for another SP being accepted |
> | `Recipient` and `Destination` match the ACS URL | Redirected responses |
> | `NotBefore` / `NotOnOrAfter` | Late replay |
> | `InResponseTo` matches a pending request | Unsolicited injection |
> | Assertion ID not seen before | Replay inside the validity window |
>
> Important details: never trust a certificate that arrives inside the message; require that the element you consume is the signed one; track used IDs in a store shared by all SP instances; and in a multi-tenant SP, bind each IdP to its tenant so one customer's IdP cannot assert another customer's users.
>
> Use a maintained SAML library and do not write XML signature validation yourself.
>
> **Follow-up:** *Are attributes like `role=admin` trustworthy?* — Only as far as you trust that IdP for that tenant; map them through an allowlist.

> [!question]- 29. Explain XML Signature Wrapping.
> The attacker restructures a signed document so that the signature check validates one element while the application reads a different one.
>
> An XML signature covers a referenced element, identified by ID, not necessarily the whole document. The attacker takes a genuinely signed assertion, for example for their own low-privilege account, and adds a forged one:
>
> ```xml
> <Response>
>   <Assertion ID="A2">            <!-- forged, unsigned -->
>     <Subject>admin@example.com</Subject>
>   </Assertion>
>   <Assertion ID="A1">            <!-- genuine, signature covers this -->
>     <Subject>user@example.com</Subject>
>   </Assertion>
> </Response>
> ```
>
> The verification code finds the signed A1 and reports success. Separate business code takes "the first Assertion" and logs the attacker in as admin.
>
> The fix is to couple the two: resolve the signature `Reference`, and read identity only from that exact verified element. Also validate against a strict schema, reject multiple assertions or duplicate IDs, disable DTD and external entities, and keep libraries patched.
>
> The general lesson applies beyond SAML: verify and consume the same bytes. Parser differences between two libraries create the same class of bug.
>
> **Follow-up:** *Why is JWT less exposed?* — The signature covers the whole header and payload as one string; there is no subtree selection.

> [!question]- 30. Why is IdP-initiated SSO riskier, and how would you run it safely?
> There is no AuthnRequest, so the SP cannot check `InResponseTo` against something it created. It has to accept an assertion it never asked for.
>
> That removes one independent defence. A captured or stolen assertion is easier to replay, and an attacker can push their own valid assertion into a victim's browser, logging the victim into the attacker's account (login CSRF).
>
> If a customer requires it:
>
> - Enable it per tenant, off by default.
> - Enforce signature, issuer, audience and recipient strictly.
> - Keep the validity window short.
> - Store assertion IDs until expiry and reject repeats.
> - Treat `RelayState` as untrusted; allow only known local paths.
>
> A cleaner option keeps the portal tile and avoids the unsolicited flow: the tile links to the SP's own login-start URL, which immediately creates an AuthnRequest. The user already has an IdP session, so it looks identical to them.
>
> **Follow-up:** *Is IdP-initiated SSO unsafe by definition?* — No. It has one layer fewer, so the remaining checks must have no gaps.

> [!question]- 31. How do you rotate a SAML signing certificate without an outage?
> Make the SP trust both the old and new certificate before the IdP starts signing with the new one, then remove the old.
>
> SAML trust usually relies on each party holding a copy of the other's certificate from metadata. If the IdP switches while the SP only knows the old one, every login through that integration fails at once.
>
> 1. Generate the new certificate on the IdP, not yet active.
> 2. Publish both in IdP metadata.
> 3. Each SP imports the new one alongside the old. SPs that auto-refresh metadata may do this themselves; many are manual.
> 4. Confirm every SP, by configuration check or a test login.
> 5. Activate the new signing key.
> 6. Watch signature errors, then remove the old certificate.
>
> Some SPs accept only one certificate. For those, schedule a coordinated switch with a rollback to the old key.
>
> Operationally: keep an inventory of SP integrations with owners, and alert on certificate expiry at least 60-90 days ahead, because an expired or forgotten certificate is a classic Saturday outage.
>
> **Follow-up:** *Same problem in OIDC?* — Much smaller: verifiers fetch keys from JWKS by `kid`, as long as the new key is published before use and caches refresh.

> [!question]- 32. Where exactly is the security boundary in a CI OIDC trust policy?
> In the `Condition` block. The `Principal` only says which token issuer is trusted; the conditions say which workloads from that issuer may assume the role.
>
> ```json
> {
>   "Effect": "Allow",
>   "Principal": {"Federated": "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"},
>   "Action": "sts:AssumeRoleWithWebIdentity",
>   "Condition": {
>     "StringEquals": {
>       "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
>       "token.actions.githubusercontent.com:sub": "repo:my-org/infra:ref:refs/heads/main"
>     }
>   }
> }
> ```
>
> A shared issuer such as GitHub signs tokens for every repository in the world. `aud` alone is not a restriction, because any workflow can request that audience. AWS now rejects new or updated trust policies for GitHub's provider that do not condition on `sub` or `job_workflow_ref`, but that does not stop a pattern that is too broad, and older roles should still be audited. Match the format the repository emits: ones created after 2026-07-15 use `repo:OWNER@ID/REPO@ID:...`.
>
> `StringLike` with a wildcard is where mistakes happen. Prefer `StringEquals`.
>
> **Follow-up:** *How do you audit at scale?* — Lint trust policies in IaC review and use policy checks that fail on wildcards in `sub`.

> [!question]- 33. Compare `sub` scoping options for a production deploy role.
> Scope to the exact repository plus a protected branch or protected environment. Repository-only scope is usually too broad.
>
> | `sub` condition | Who can assume |
> |---|---|
> | `repo:my-org/*` | Any repository in the organization |
> | `repo:my-org/infra:*` | Any branch or tag in the repo, and pull request runs that can obtain a token |
> | `repo:my-org/infra:ref:refs/heads/main` | Only runs on `main` |
> | `repo:my-org/infra:environment:production` | Only jobs targeting that environment |
>
> With `repo:my-org/infra:*`, anyone who can push a feature branch can change the workflow there and assume the production role, without review or merge.
>
> Note that when a job uses an environment, `sub` contains the environment instead of the branch. So the environment must have deployment branch restrictions and required reviewers, otherwise any branch can name `environment: production`.
>
> The branch option is only as strong as branch protection on `main`.
>
> I also use two roles: a read-only plan role for pull requests and a write role for the protected ref.
>
> **Follow-up:** *Renaming the repository?* — The deploy fails closed; update the policy. Do not widen the wildcard to avoid that.

> [!question]- 34. Why can a typosquatted domain not phish a passkey, even if the user is fooled?
> Because the browser, not the user or the page, decides which credentials may be used, based on the real origin of the page.
>
> Trace it: the user opens `bank-examp1e.com`, a perfect clone. The page calls `navigator.credentials.get()`. The browser only lets a page request an RP ID that matches its own domain or a registrable parent of it. The real passkey is scoped to `bank-example.com`, so no matching credential is offered. If the attacker relays the real site's challenge, any signature produced would carry the wrong origin and RP ID hash, and the real server rejects it.
>
> Compare: a password works wherever it is typed, and a TOTP code can be relayed within its time window. Both depend on the human noticing the fake.
>
> Precision point: scoping is by RP ID, a domain, not strictly by origin. A credential for `example.com` can be used by `login.example.com`, so a compromised or taken-over subdomain matters. The server must verify the exact expected origin.
>
> **Follow-up:** *What can the attacker still do?* — Force a fallback to password or SMS, attack account recovery, or steal the session cookie after login.

> [!question]- 35. Synced passkeys versus hardware security keys: what changes in the trust model?
> Synced passkeys keep phishing resistance but give up the guarantee that the private key exists in only one piece of hardware.
>
> A device-bound credential on a security key is non-exportable. A synced passkey is encrypted and replicated through a platform account or password manager, so its security now also depends on that account, its recovery process and the sync service.
>
> | Property | Synced | Hardware-bound |
> |---|---|---|
> | Phishing resistance | Yes | Yes |
> | Survives device loss | Yes | No, register a second key |
> | Key leaves hardware | Encrypted, yes | No |
> | Attestation for device model | Generally not usable | Commonly available |
>
> For most consumers and employees synced passkeys are a large improvement over passwords and OTP. For cloud root, IdP administrators, production access or regulated high assurance, require device-bound keys, verify them with attestation, and enroll at least two.
>
> Terminology: "passkey" in FIDO usage covers discoverable credentials both synced and device-bound, so say which one you mean.
>
> **Follow-up:** *Weakest link after deployment?* — Recovery. A helpdesk reset by phone undoes the strongest key.

> [!question]- 36. Is `STRICT` mTLS in a service mesh enough for Zero Trust between services?
> No. It gives encryption and authenticated workload identity, but not authorization. With mTLS alone, every workload in the mesh can still call every other.
>
> ```yaml
> apiVersion: security.istio.io/v1
> kind: PeerAuthentication
> metadata:
>   name: default
>   namespace: istio-system   # root namespace: mesh-wide
> spec:
>   mtls:
>     mode: STRICT
> ---
> apiVersion: security.istio.io/v1
> kind: AuthorizationPolicy
> metadata:
>   name: orders-callers
>   namespace: orders
> spec:
>   action: ALLOW
>   rules:
>     - from:
>         - source:
>             principals: ["cluster.local/ns/web/sa/frontend"]
> ```
>
> `PERMISSIVE` accepts plaintext too. It is a migration mode; left indefinitely, anyone who can reach the pod can skip identity completely.
>
> Also check for gaps: workloads without a proxy do not enforce inbound policy, narrower PeerAuthentication resources can override the mesh default, and excluded ports bypass it. You still need user-level authorization in the application and network policy underneath.
>
> **Follow-up:** *Where does the identity come from?* — A short-lived certificate issued by the mesh CA, based on the Kubernetes service account.

> [!question]- 37. What does continuous, context-aware authorization mean?
> Trust is not fixed at login. It is re-evaluated during the session using current signals, and the response can be allow, step-up or deny.
>
> A token stolen an hour after a legitimate login otherwise keeps full access until it expires.
>
> Signals:
>
> - Device posture: managed, patched, disk encrypted.
> - Network and location anomalies, such as impossible travel.
> - Behaviour, such as a sudden bulk export.
> - Sensitivity of the requested resource.
>
> It is not practical to run a full risk evaluation on every request, so do it at meaningful points: token refresh, sensitive actions, a change of signal, and on an interval. Mechanisms include short access tokens, step-up authentication requiring a stronger factor or a recent `auth_time`, session revocation, and event sharing between IdP and applications (the Shared Signals / CAEP standards).
>
> Gotchas: false positives from mobile networks and corporate proxies lock out real users, and users who get prompted constantly approve without reading. Start in report-only mode and tune.
>
> **Follow-up:** *Example of step-up?* — Viewing a dashboard is fine; changing payout details requires touching a security key again.

> [!question]- 38. How would you roll out Zero Trust in an existing organization?
> Incrementally, starting with high-value and tractable pieces. It is an architectural direction, not a product or a project with a finish line.
>
> 1. **Inventory** identities, devices, applications and data flows. Without this you cannot write allow rules.
> 2. **Strengthen identity:** SSO everywhere, phishing-resistant MFA for privileged users, fast offboarding.
> 3. **Remove static credentials:** workload identity for CI and services.
> 4. **Identity-aware proxy** for internal applications, moving them off the VPN one at a time.
> 5. **Service-to-service:** mTLS in permissive mode, measure plaintext, switch to strict, then add authorization policies.
> 6. **Segment the network** with default deny, after observing flows.
> 7. **Context-aware access** and just-in-time privileges.
> 8. Log decisions and measure coverage throughout.
>
> Each enforcement step needs an observe mode, a gradual rollout and a break-glass path, otherwise the first outage caused by a policy will stop the programme.
>
> When someone says they have "fully implemented Zero Trust", they usually mean a subset such as mTLS in one cluster.
>
> **Follow-up:** *How do you show progress?* — Share of apps behind SSO, of traffic on mTLS, of admins on hardware keys, and count of standing privileged accounts.

> [!question]- 39. Show an OPA/Rego policy. What is the main pitfall with multiple rules?
> Multiple rules with the same name are OR'd: any one that matches grants access. So one broad rule widens the whole policy.
>
> ```rego
> package invoice.authz
>
> default allow := false
>
> allow if {
>     input.user.role == "admin"
> }
>
> allow if {
>     input.action == "delete"
>     input.user.role == "finance_manager"
>     input.user.department == input.resource.department
> }
>
> allow if {
>     input.action == "delete"
>     input.user.id == input.resource.created_by
>     input.resource.status == "draft"
> }
> ```
>
> Conditions inside one body are AND'd. Note the `action` check: without it, a finance manager would be allowed every action on their department's invoices, not only delete. The `if` keyword is required from OPA 1.0; older examples omit it.
>
> Review the union of all `allow` rules, not only the new diff. Keep `default allow := false`, model hard prohibitions as separate `deny` rules that the final decision subtracts, and write negative tests.
>
> ```bash
> opa test policies/ -v
> ```
>
> **Follow-up:** *What if input is missing an attribute?* — The condition is undefined, so the rule does not match. Be careful with negations, where missing data can behave unexpectedly.

> [!question]- 40. OPA versus Cedar: how do you choose?
> OPA with Rego is general-purpose and very expressive. Cedar is a narrower authorization language designed to be readable, fast and analyzable.
>
> ```cedar
> permit(principal, action == Action::"delete", resource)
> when {
>     principal.role == "finance_manager" &&
>     principal.department == resource.department
> };
> ```
>
> | | OPA / Rego | Cedar |
> |---|---|---|
> | Scope | Any policy: Kubernetes admission, CI, API authz | Application authorization |
> | Model | Logic queries over arbitrary JSON | `permit` / `forbid` over principal, action, resource |
> | Conflicts | You define them | Default deny, `forbid` overrides `permit` |
> | Analysis | Hard in general | Automated reasoning: compare policy sets, find unreachable rules |
>
> Cedar's core is formally verified, and its restrictions make questions like "is the new policy strictly more permissive than the old one?" answerable by tooling rather than only by tests.
>
> Choose OPA for one engine across infrastructure and complex logic with external data. Choose Cedar for product permissions where auditors want provable statements, for example with a managed service.
>
> **Follow-up:** *Another option?* — Relationship-based access control (Zanzibar style, such as OpenFGA or SpiceDB) for sharing graphs: documents, folders, groups.

> [!question]- 41. Sidecar, central service or embedded library for a policy engine?
> It is a latency, availability and freshness trade-off. I default to a sidecar or library with centrally distributed policy.
>
> | Model | Latency | Failure | Updates |
> |---|---|---|---|
> | Central service | Network hop | Outage blocks every caller | One place, immediate |
> | Sidecar | Local call | Shares the pod's fate | Pulled per instance |
> | Library | In process | No extra component | Bundle loading, or app deploy for engine upgrades |
>
> OPA's bundle mechanism polls a bundle server and caches policy, so authoring is central while evaluation is local. The cost is eventual consistency: different instances may briefly run different versions, and a broken bundle download leaves a stale policy in place.
>
> So monitor bundle revision, last successful activation and download errors, and alert on drift. Decide what a new instance does before it has any policy: it should not be ready.
>
> Ship decision logs centrally, with sensitive fields masked, so you can answer why a request was allowed.
>
> Data is often the harder part than policy: the engine needs current roles and ownership.
>
> **Follow-up:** *Revocation must be instant?* — Check that specific fact live for that specific operation.

> [!question]- 42. The policy engine is unreachable. Fail open or fail closed?
> Fail closed for authorization in almost all cases. It is a security boundary, not a best-effort protection like a rate limiter.
>
> Failing open means that during an incident, when nobody is watching closely, anyone can do anything. Failing closed means an outage, which is visible and recoverable.
>
> The better answer is to make the dilemma rare:
>
> - Evaluate locally (sidecar or library) with cached policy.
> - Keep serving the last known good policy if distribution fails, with an age limit and alerts.
> - Set tight timeouts so a slow engine does not exhaust threads.
> - Run central services redundantly.
>
> Exceptions can be deliberate and per endpoint: public read-only content might stay available, while payments and admin actions always deny. Document it, and never make "allow on error" the default in a shared client.
>
> Gotcha: check the code path, not the diagram. A `catch` block that logs and continues is fail open. In proxies and admission webhooks, look at settings such as `failure_mode_allow` or `failurePolicy`.
>
> **Follow-up:** *Downside of fail-closed admission webhooks?* — They can block the pods needed to recover, including the engine itself, so exclude its namespace.

> [!question]- 43. Explain safe rotation of a shared credential.
> Create the new one while the old one still works, move every consumer, verify, and only then revoke the old one.
>
> 1. Inventory the consumers.
> 2. Provision the new credential; both are valid.
> 3. Propagate it.
> 4. Confirm from server-side evidence that every consumer uses the new one and nobody uses the old one.
> 5. Disable the old, watch, then delete.
>
> Revoking first breaks every consumer for as long as propagation takes.
>
> The system must support overlap: two AWS IAM access keys per user, or two database users with the same grants used alternately, since one database user normally has one password.
>
> "Wait an hour" is not confirmation: a stale config, a pod that did not restart or a job that has not run will still hold the old value. Also remember that open connections survive a password change and fail only on reconnect.
>
> Better still, remove the shared secret: dynamic per-consumer credentials with a short TTL, such as Vault's database engine, need no coordinated swap. Shared rotation remains for vendor API keys, legacy apps and some TLS keys.
>
> **Follow-up:** *Compromised credential: same order?* — Usually not. Revoke immediately and accept the outage if active abuse is worse.

## Scenario

> [!question]- 44. Five days after a successful database password rotation, a weekly batch job fails to authenticate. Diagnose and prevent it.
> The likely cause is a consumer that was missing from the rotation inventory and still uses the revoked credential.
>
> **Check:**
>
> 1. The job's error: authentication failure, not network or TLS.
> 2. Which user it connects as. If it is the old `v1` user, that confirms it.
> 3. The database auth log for failed logins by the old user, which also reveals any other forgotten consumers.
> 4. The change history: when `v1` was revoked and who was on the consumer list.
>
> **Fix:** give the job the new credential through the same secrets manager path and rerun it, after checking the job is safe to rerun. Avoid re-enabling the old password if it can be avoided; if you must, set a short expiry.
>
> **Prevent:**
>
> - Build the inventory from connection logs, over a window longer than the longest job cycle (at least a month; think of quarterly jobs).
> - Gate revocation on zero use of the old credential, and on a successful run or manual test of infrequent consumers.
> - One credential per consumer, so the logs identify owners.
> - Disable before deleting.
>
> Automation does not fix this: a pipeline that sleeps and then revokes repeats the mistake faster.
>
> **Follow-up:** *Why did nobody connect it to the rotation?* — The delay hid the cause, so put rotations on the change timeline.

> [!question]- 45. An audit finds a production deploy role that trusts `repo:my-org/*`. What do you do?
> Treat it as an exposure: any repository in the organization, including a low-review marketing site, could obtain production credentials. Find out whether that happened, then narrow it.
>
> **Assess:**
>
> 1. CloudTrail `AssumeRoleWithWebIdentity` events for this role. The user name field shows the token's `sub`, so list distinct values.
> 2. Any unexpected repository or branch: that is an incident. Review what the session did, rotate anything it could read, and look for new users, roles or keys it created.
> 3. Role permissions, to size the blast radius.
>
> ```bash
> aws cloudtrail lookup-events \
>   --lookup-attributes AttributeKey=EventName,AttributeValue=AssumeRoleWithWebIdentity
> ```
>
> Lookup covers only the last 90 days of one region; use the archived trail for more.
>
> **Fix** through IaC review:
>
> ```json
> "StringEquals": {
>   "token.actions.githubusercontent.com:sub": "repo:my-org/infra:ref:refs/heads/main"
> }
> ```
>
> Verify a deploy from `main` works and a test from another branch is denied. Roll back by reverting the change.
>
> **Prevent:** policy lint in CI that rejects wildcards, separate plan and apply roles, and a periodic review of all federated roles. Nothing alerted because the configuration worked exactly as written.
>
> **Follow-up:** *Active sessions after the fix?* — They live until expiry; revoke older sessions on the role if abuse is suspected.

> [!question]- 46. The IdP is down. What breaks, what keeps working, and what do you do?
> New logins and anything needing fresh IdP interaction break. Existing sessions validated locally keep working until they expire.
>
> | Keeps working | Breaks |
> |---|---|
> | Unexpired JWTs verified with cached keys | New logins and first-day onboarding |
> | Existing application sessions | Password and MFA resets, step-up |
> | | Token refresh, introspection-based APIs |
>
> So failures grow over time as tokens expire.
>
> **During the incident:**
>
> 1. Confirm scope: login, refresh, JWKS endpoint, one region or all.
> 2. Estimate when sessions will start expiring, from token lifetimes.
> 3. Tell users not to log out or clear cookies.
> 4. Freeze risky changes and pod restarts that might drop cached keys.
> 5. Use break-glass only for systems you must administer.
> 6. Do not weaken validation, for example by ignoring `exp`, as an improvised fix.
>
> **Afterwards:** list the flows with no fallback, test break-glass, check JWKS caching (serve cached keys if a refresh fails), and review token lifetimes.
>
> "Most users were fine" is not the same as "access management worked": onboarding and resets may have been fully blocked.
>
> **Follow-up:** *A second IdP as failover?* — Possible, but it doubles integration and provisioning and is rarely exercised.

> [!question]- 47. How would you choose access token lifetime?
> It is a trade between the exploitation window of a stolen token and resilience to an IdP outage. No value optimizes both, so decide per system from its risk.
>
> | | Short (5-15 min) | Long (hours) |
> |---|---|---|
> | Stolen token | Small window | Large window |
> | Permission changes | Take effect quickly | Lag |
> | IdP outage | Users drop within minutes | Users survive longer |
> | IdP load | Higher | Lower |
>
> My approach:
>
> 1. Classify applications. Admin and payment paths get minutes; a low-risk internal wiki can get hours.
> 2. Work out the longest IdP outage I want existing users to survive.
> 3. Check the revocation requirement: "disabled user loses access within N minutes" sets the upper bound unless there is introspection or a deny list.
> 4. Set refresh token idle and absolute lifetimes separately.
> 5. Write the decision down, rather than inheriting the framework default.
>
> If both risks are high: short tokens plus a highly available IdP, or sender-constrained tokens to reduce the value of theft.
>
> **Follow-up:** *Does a short token help if the refresh token is stolen?* — No. That needs rotation, reuse detection and revocation.

> [!question]- 48. Design break-glass access.
> A small number of emergency access paths that do not depend on the primary IdP, heavily protected, alerted and tested.
>
> Without them, an IdP outage can stop you administering the systems you need to fix, possibly during a second incident.
>
> **Design:**
>
> - Local or cloud-native emergency accounts on critical systems, not federated.
> - Phishing-resistant hardware keys, stored physically apart, at least two.
> - Credentials in a safe or a vault with its own authentication, not behind SSO.
> - Two-person access.
> - Every use pages security and is reviewed afterwards.
> - Only the permissions needed to recover.
> - Rotate after each use.
>
> **Test** on a schedule, at least quarterly: log in for real, check the alert fires, check the runbook. Untested break-glass rots: expired certificates, a decommissioned bastion, a safe code nobody remembers.
>
> Check hidden dependencies: the vault, VPN, DNS, chat and the wiki with the runbook may all use SSO. Keep an offline copy of the runbook.
>
> Add the runbook's assets to decommissioning checks so removing a host flags it.
>
> **Follow-up:** *Who has it?* — A few named people across time zones, reviewed when roles change.

> [!question]- 49. An API returns 401 for tokens that "look fine". How do you debug it?
> Decode the token, compare each claim with what the verifier expects, and read the verifier's exact rejection reason.
>
> 1. Server logs and `WWW-Authenticate` header: it often says `invalid_token` with a description.
> 2. Decode locally, never on a public website: `iss`, `aud`, `exp`, `nbf`, `kid`, `alg`.
> 3. **`aud`:** wrong audience, or an ID Token sent instead of an access token.
> 4. **`iss`:** exact string match, watch trailing slashes, internal versus external hostname, wrong environment.
> 5. **Time:** expired, or clock skew. Check NTP.
> 6. **`kid`:** compare with the JWKS. A new signing key with a stale cache causes this right after rotation.
>
> ```bash
> curl -s https://auth.example.com/.well-known/openid-configuration | jq '.issuer, .jwks_uri'
> curl -s "$JWKS_URI" | jq '.keys[].kid'
> ```
>
> 7. Can the service reach the JWKS URL at all: egress policy, DNS, proxy, CA bundle?
> 8. Is the `Authorization` header stripped by a proxy or a redirect?
>
> **Fix** the configuration, never by disabling validation. **Prevent:** metrics by rejection reason and a synthetic authenticated check.
>
> **Follow-up:** *403 instead?* — Authentication passed; look at scopes, roles and policy.

> [!question]- 50. All users of one customer's SAML SSO suddenly cannot log in. Walk through it.
> One tenant failing completely points to that integration: most often a certificate change, then configuration or clock problems.
>
> 1. Scope: only this tenant? All users or only new sessions? Since when?
> 2. SP logs for the validation error. It names the failing check.
> 3. Capture a `SAMLResponse` from a test user with browser developer tools and decode it. Treat it as sensitive data.
>
> ```bash
> echo "$SAML_RESPONSE" | base64 -d | xmllint --format -
> ```
>
> | Error | Cause |
> |---|---|
> | Signature invalid | IdP rotated or its certificate expired |
> | Audience or recipient mismatch | Entity ID or ACS URL changed |
> | Not yet valid / expired | Clock skew |
> | Status not success | User not assigned, or IdP policy rejects |
> | Unknown user | NameID format or attribute mapping changed |
>
> If nothing reaches the ACS URL, the failure is on the IdP side.
>
> **Fix:** import the new certificate, verified with the customer through a trusted channel. Do not copy it out of the failing response, and do not disable signature checks.
>
> **Prevent:** support two certificates, expiry alerts, metadata refresh where safe, and a named contact per tenant.
>
> **Follow-up:** *Admin access meanwhile?* — A protected non-SSO admin account for the tenant.

> [!question]- 51. A user reports repeated MFA push prompts they did not trigger, and then approved one. What now?
> Assume account compromise: the attacker already has the password and now has a session.
>
> **Contain:**
>
> 1. Revoke all sessions and refresh tokens at the IdP, and in applications with their own sessions.
> 2. Block sign-in or reset the password from a trusted device.
> 3. Remove MFA devices and app passwords the attacker may have registered.
>
> **Investigate:**
>
> 4. Sign-in logs: source IP, device, time, and which applications were accessed.
> 5. Changes made: mail forwarding rules, new OAuth consents, API keys, roles.
> 6. Other accounts targeted from the same source.
>
> Remember that already-issued access tokens may stay valid until expiry.
>
> **Recover:** re-enroll with a phishing-resistant factor after verifying identity properly.
>
> **Prevent:** number matching, rate limiting of prompts, alerts on repeated denials, conditional access by device, and passkeys or hardware keys for privileged users. Tell users an unexpected prompt means their password is known and should be reported, without blame.
>
> **Follow-up:** *Would TOTP have stopped this?* — This attack yes, but a phishing proxy would still beat TOTP.

> [!question]- 52. An employee left and was disabled in the IdP, but their access to an internal tool still worked for hours. Why, and how do you fix it?
> Disabling the IdP account stops new authentication. It does not automatically end sessions and tokens that were already issued.
>
> **Check each path:**
>
> 1. The application's own session cookie: how long does it live, and does it ever re-check the IdP?
> 2. Access token lifetime, and whether validation is local.
> 3. Refresh tokens: were they revoked, or only the account disabled?
> 4. Credentials outside SSO: local accounts, personal access tokens, API keys, SSH keys, cloud access keys, database users, shared passwords.
> 5. Audit logs: what was done after the departure time. Escalate if anything was accessed.
>
> **Fix now:** revoke sessions and tokens, remove non-federated credentials, rotate shared secrets they knew.
>
> **Prevent:**
>
> - Define the requirement, for example access ends within 15 minutes.
> - Short access tokens; refresh revoked on disable.
> - SCIM deprovisioning and back-channel logout.
> - Cap application session lifetime.
> - Ban local accounts; inventory the exceptions.
> - An offboarding checklist that is automated and tested.
>
> **Follow-up:** *The tool supports only SAML. Catch?* — SAML sessions are the SP's own and often long; shorten them or use an identity-aware proxy in front.
