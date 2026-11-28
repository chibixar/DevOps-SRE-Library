# Identity & Access — Cheatsheet

## AuthN vs AuthZ

| | AuthN | AuthZ |
|---|---|---|
| Question | Who are you? | What can you do? |
| Mechanism | Password, cert, biometric, token | RBAC, ABAC, policy |

---

## OAuth2 Roles

| Role | Description |
|---|---|
| Resource Owner | User who owns the data |
| Client | App requesting access |
| Authorization Server | Authenticates user, issues tokens |
| Resource Server | Hosts protected resource, validates tokens |

---

## OAuth2 Grant Types

| Grant | Use case | Status |
|---|---|---|
| Authorization Code + PKCE | Standard web/mobile login | Current best practice |
| Client Credentials | Service-to-service (M2M) | Current |
| Refresh Token | New access token without re-prompt | Current |
| Implicit | Legacy SPA flow | Deprecated (OAuth 2.1 draft removes) |
| Resource Owner Password Credentials | Client handles password directly | Deprecated |

---

## OAuth2 vs OIDC

OAuth2 = authorization only (no identity). OIDC = OAuth2 + ID Token (JWT) = authentication.

Access Token → for Resource Server. ID Token → for the Client (proves identity).

---

## JWT Validation Checklist

1. Verify signature (explicit algorithm allowlist — never trust token's own `alg` header)
2. Verify `exp` not passed
3. Verify `iss` matches expected authorization server
4. Verify `aud` matches this specific client/resource server
5. Verify `nbf` if present

---

## OAuth2/OIDC vs SAML

| | OAuth2/OIDC | SAML |
|---|---|---|
| Format | JSON (JWT) | XML |
| Use case | Modern web/mobile, API auth | Enterprise SSO, legacy |
| Mobile-friendly | Good | Poor |

---

## SSO Flow Types

| Type | Starts at |
|---|---|
| SP-initiated | Service Provider (cleaner security model) |
| IdP-initiated | Identity Provider portal (more replay-risk-prone) |

---

## MFA Mechanisms by Phishing Resistance

| Mechanism | Phishing-resistant? |
|---|---|
| SMS/voice OTP | No — SIM-swap vulnerable |
| TOTP (authenticator app) | No — real-time relay phishable |
| Push notification | No — MFA fatigue attacks |
| FIDO2/WebAuthn hardware key | Yes — origin-bound cryptographic challenge |

---

## Commands/Config Quick Reference

| Pattern | Purpose |
|---|---|
| `jwt.decode(token, key, algorithms=["RS256"])` | Safe — explicit algorithm allowlist |
| `AssumeRoleWithWebIdentity` | OIDC federation to AWS (workload identity); GitHub job needs `permissions: id-token: write` |

---

## Gotchas (one-liners)

- "Logged in" ≠ "authorized" — missing function-level access control is a real OWASP category.
- OAuth2 alone proves NOTHING about user identity — that's OIDC's ID Token specifically.
- `alg: none` JWT vulnerability — verifier must restrict accepted algorithms explicitly.
- Algorithm confusion attack: public key misused as HS256 shared secret if alg isn't pinned.
- SAML XML Signature Wrapping — signed element present, different element processed.
- IAM trust policy without a `sub`/condition restriction = over-permissive federation. GitHub repos created after 2026-07-15 use `repo:OWNER@ID/REPO@ID:...`.
- Missing `aud` validation = token issued for a different app gets accepted anyway.
- Not all MFA is equally phishing-resistant — specify WHICH kind for critical contexts.
