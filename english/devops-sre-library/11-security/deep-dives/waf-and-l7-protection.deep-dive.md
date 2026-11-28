# Deep Dive: Web Application Firewalls & L7 Protection

(Tier 1 `11-security/security.md` covers network security layering at the VPC/NACL/NetworkPolicy/mesh-mTLS granularity — a WAF operates one layer up, inspecting L7 HTTP content itself, not just connection-level metadata. See `02-networking` for TLS termination placement, which a WAF typically sits alongside.)

---

## Signature-Based vs Anomaly-Based Detection

A WAF decides whether to block a request using one (or both, in combination) of two fundamentally different detection strategies:

```
Signature-based: match request content (URL, headers, body) against a library of known
  attack patterns -- regexes/rules specifically written to recognize SQL injection syntax,
  XSS payload patterns, known exploit strings for specific CVEs, directory traversal
  sequences, etc. Fast, explainable (you can point at exactly which rule matched), but
  structurally limited to recognizing what's already been seen and encoded as a signature.

Anomaly-based: build a statistical/behavioral baseline of "normal" traffic for this
  specific application (typical request size, typical parameter value character
  distributions, typical request rate per client), then flag deviations from that
  baseline. Can catch genuinely novel attack patterns a signature library has never
  seen, but requires a learning/baselining period and is inherently more prone to both
  false positives (legitimate but unusual traffic) and false negatives (an attack that
  stays within normal-looking statistical bounds).
```

**Gotcha:** signature-based detection is reactive by construction.
- **Evasion** — a genuinely novel technique, or a known technique with creative encoding/obfuscation (double URL-encoding, comment-injection to break up a SQL keyword, case-variation), can evade a signature written for the "obvious" form while remaining fully exploitable against the application.
- **Maintenance** — signature libraries require continuous updates because attackers continuously probe for encodings that slip past existing signatures.
- **Nature of the control** — a cat-and-mouse dynamic inherent to the approach, not a one-time setup-and-forget control.

---

## The OWASP Core Rule Set as a Common Signature Baseline

The OWASP CRS (Core Rule Set, used by ModSecurity and widely ported to other WAF engines) is the de facto standard generic signature baseline — thousands of rules organized into categories (SQLi, XSS, protocol violations, scanner/bot detection, PHP/Java-specific injection patterns) with a tunable "paranoia level" controlling how aggressively ambiguous patterns are flagged:

```
Paranoia Level 1 (default): catches clear-cut, unambiguous attack patterns, low false-positive rate
Paranoia Level 2-4: progressively more aggressive pattern matching, catching more obfuscated/
  subtle variants, but with a correspondingly higher false-positive rate against legitimate
  traffic that happens to superficially resemble attack patterns
```

```
# Example ModSecurity/CRS rule structure (conceptual)
SecRule ARGS "@detectSQLi" \
    "id:942100,phase:2,block,msg:'SQL Injection Attack Detected'"
```

**Gotcha:** CRS is explicitly a generic baseline, written to apply across arbitrary, unknown applications — it has no knowledge of *this specific application's* legitimate payload shapes.
- That's why it's a common source of false positives for APIs with unusual-but-valid payloads.
- Example: a JSON field legitimately containing `SELECT` as a literal string value (a saved search query feature, for instance) can trigger a SQLi signature rule written with HTML-form-style injection in mind, not JSON API bodies containing arbitrary user text.

---

## The False-Positive Tax

An overly aggressive WAF ruleset doesn't fail safely:
- A false positive blocks a legitimate user or legitimate API integration outright — a very visible, often urgent "why is this request being rejected" incident.
- The response is frequently a confusing generic "403 Forbidden" or "406 Not Acceptable", giving the caller (and the engineer debugging it) no indication that a WAF rule, rather than an application bug, is the cause.

```
Operational cost of false positives:
- Legitimate customer traffic blocked -> support escalation, revenue/trust impact
- Engineers debugging a "mystery 403" with no application-level error to go on, often
  burning significant time before even identifying the WAF as the actual source
- Pressure to simply disable the offending rule category entirely (rather than tune it
  narrowly) once the business impact of the false positive is felt -- which silently
  reopens the exact vulnerability class that rule category was meant to catch
```

**Gotcha:** the "just disable the rule" response to a false positive is the single most common way WAF protection erodes over time in practice.
- Each individual disabling decision feels locally reasonable (unblock this one legitimate customer, right now).
- The cumulative effect, made under incident pressure without a systematic tuning process, is a configuration progressively hollowed out of the rule categories that generate the most false positives.
- Those categories are often correlated with the attack categories that are hardest to signature-match precisely in the first place.

---

## WAF Placement Options

| Placement | Characteristics |
|---|---|
| CDN-edge (Cloudflare, CloudFront + AWS WAF) | Inspects traffic at the network edge, closest to the attacker, before it reaches origin infrastructure at all — lowest latency overhead for legitimate traffic (parallel to CDN caching), but limited visibility into post-TLS-termination internal request structure if the CDN doesn't forward full context |
| Load-balancer-integrated (ALB + AWS WAF, F5) | Inspects after TLS termination at the LB layer, with full visibility into decrypted request content, typically before traffic reaches any backend | 
| Sidecar/reverse-proxy (ModSecurity alongside nginx/Envoy, per-service) | Inspects per-service, closest to the actual application — enables per-service rule tuning (an API service and a traditional web app can have meaningfully different legitimate-payload shapes) at the cost of a WAF instance/config to manage per service rather than one centralized point |

**Gotcha:** CDN-edge WAF placement is attractive for its low operational overhead but creates a specific blind spot — traffic reaching the origin via any path that bypasses the CDN receives zero WAF inspection.
- **Bypass paths** — a misconfigured DNS record pointing directly at origin IPs; an internal service-to-service call that doesn't route through the CDN layer at all.
- **False belief** — the organization still believes "we have a WAF" as a blanket true statement.
- **Check** — verify the *actual* traffic path, not just the intended one, to know what's genuinely covered.

---

## Rate Limiting and Bot Mitigation as Adjacent L7 Controls

Rate limiting and bot mitigation operate at the same L7 layer as signature-based WAF rules but address a different threat category — volumetric/automated abuse rather than payload-content-based exploitation:
- **Rate limiting** — requests per IP/API-key/session within a window.
- **Bot mitigation** — fingerprinting, CAPTCHA challenges, behavioral analysis to distinguish automated clients from humans.

```
WAF signature rules: "is THIS request's content malicious" (per-request content inspection)
Rate limiting: "is this SOURCE sending requests too fast" (aggregate behavior over time)
Bot mitigation: "is this client plausibly a human-driven browser, or an automated script/bot"
```

These are complementary, not substitutable — a credential-stuffing attack (many login attempts with different password guesses, each individually syntactically valid, containing no malicious *payload* at all) is invisible to signature-based WAF rules entirely but is exactly what rate limiting and bot mitigation are designed to catch.

---

## Worked Example: A Legitimate API Request Blocked by an Overly Broad SQLi Rule

A SaaS product's internal reporting API accepts a POST body with a user-defined "saved filter" feature, letting customers save and name arbitrary filter expressions:

```json
POST /api/v2/reports/filters
{
  "name": "Q3 analysis",
  "expression": "status = 'active' OR status = 'pending'"
}
```

**What happens:**
- **Match** — the CRS SQLi detection rule 942100 (libinjection-based, paranoia level 1) flags the `expression` field: it contains `OR` combined with quoted string comparisons, structurally identical to a classic SQLi payload (`' OR '1'='1`).
- **Reality** — it's a legitimate, user-authored filter expression that the application safely parses and converts into a parameterized query internally, never concatenating it into raw SQL.
- **Symptom** — the request is blocked with a 403; the customer reports "saving a filter with OR in it doesn't work" — initially indistinguishable from an application bug.

**Diagnostic sequence**:
```bash
# 1. Confirm it's the WAF, not the application, by checking WAF logs for a block event
#    correlated with the request timestamp/client IP (most WAFs log blocked requests
#    with the specific matched rule ID even when the client only sees a generic 403)
aws wafv2 get-sampled-requests --web-acl-arn <arn> --rule-metric-name SQLiRule --scope REGIONAL --time-window StartTime=<utc>,EndTime=<utc> --max-items 100
# -> shows requests blocked by the SQLi rule (last 3 hours only); the matched field needs full WAF logs
```

**The tuning process — narrow the exception, don't disable the category**:
```
# Scope a specific exclusion to the specific field/endpoint, NOT a blanket rule disable (place before the CRS rules):
SecRule REQUEST_URI "@streq /api/v2/reports/filters" \
    "id:1000,phase:1,pass,nolog,\
     ctl:ruleRemoveTargetById=942100;ARGS:json.expression"
# ARGS:json.expression is how the JSON body processor names that field
```

This exclusion tells the WAF: "for this specific field, on this specific endpoint only, do not apply SQLi rule 942100" — every other endpoint, and every other field on this same endpoint, remains fully covered by that rule.

**Why this specifically avoids reopening the vulnerability class:**
- **Real mitigation** — the SQL-injection risk this rule exists to catch is mitigated at the *application* layer here by parameterized queries (verified separately, not assumed).
- **Role of the WAF rule** — a defense-in-depth layer catching *unintentional* SQLi in endpoints that might not handle input safely.
- **Scope of the exclusion** — narrowed to exactly the one field/endpoint combination confirmed safe, rather than disabling the SQLi rule category WAF-wide, or even for the whole endpoint's other fields.

> **Key insight:** narrow exclusions preserve full signature coverage everywhere else the actual risk still exists — including any other endpoint added later without the same parameterized-query discipline.
