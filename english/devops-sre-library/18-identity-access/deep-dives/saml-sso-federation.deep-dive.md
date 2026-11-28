# Deep Dive: SAML & SSO Federation

---

## The Full SP-Initiated SAML Flow, Message by Message

```
1. User navigates to https://sp.example.com/protected-resource (unauthenticated)

2. SP generates a SAML AuthnRequest and redirects the user's browser to the IdP:
   GET https://idp.example.com/sso?SAMLRequest=<base64-encoded-deflated-XML>&RelayState=<opaque-value>

   The AuthnRequest XML (before encoding) looks roughly like:
   <samlp:AuthnRequest
       ID="_a1b2c3d4" Version="2.0" IssueInstant="2026-10-31T10:00:00Z"
       Destination="https://idp.example.com/sso"
       AssertionConsumerServiceURL="https://sp.example.com/acs">
     <saml:Issuer>https://sp.example.com</saml:Issuer>
   </samlp:AuthnRequest>

3. User authenticates at the IdP (username/password, MFA, or an existing IdP session
   if already logged in elsewhere under the same IdP).

4. IdP generates a signed SAML Response containing an Assertion, and auto-submits
   it back to the SP's AssertionConsumerServiceURL via an HTML form with JavaScript
   auto-submit (SAML responses are typically too large for a URL-based redirect,
   hence the form-POST binding rather than a redirect binding for this step):

   <form method="POST" action="https://sp.example.com/acs">
     <input type="hidden" name="SAMLResponse" value="<base64-encoded-XML>">
     <input type="hidden" name="RelayState" value="<the original opaque value>">
   </form>
   <script>document.forms[0].submit();</script>

5. SP's Assertion Consumer Service (ACS) endpoint receives the POST, validates the
   SAMLResponse's signature and the Assertion's conditions (validity window, intended
   audience), extracts the authenticated user's identity/attributes, and establishes
   a local session -- then redirects the user to the original resource using the
   RelayState value to know where they were originally trying to go.
```

**`RelayState`'s actual purpose**:
- **What it is** — an opaque value, often simply the originally-requested URL, though it can be any SP-defined state.
- **Why it is round-tripped** — to let the SP redirect the user back to where they originally intended to go, rather than always landing on some generic post-login page regardless of what resource they were actually trying to access.
- **Usability, not security** — it should not be relied upon as any kind of integrity-protected state; an attacker could potentially manipulate it, so the SP should treat it as an untrusted hint about where to redirect, not as data to trust for any security decision.

---

## SAML Assertion Structure and the Elements That Matter for Security

```xml
<saml:Assertion ID="_assertion123" IssueInstant="2026-10-31T10:00:05Z">
  <saml:Issuer>https://idp.example.com</saml:Issuer>
  <ds:Signature>...</ds:Signature>  <!-- XML-DSig signature over this assertion -->
  <saml:Subject>
    <saml:NameID Format="...persistent">user@example.com</saml:NameID>
    <saml:SubjectConfirmation Method="...bearer">
      <saml:SubjectConfirmationData
          NotOnOrAfter="2026-10-31T10:05:00Z"
          Recipient="https://sp.example.com/acs"
          InResponseTo="_a1b2c3d4"/>
    </saml:SubjectConfirmation>
  </saml:Subject>
  <saml:Conditions NotBefore="2026-10-31T10:00:00Z" NotOnOrAfter="2026-10-31T10:05:00Z">
    <saml:AudienceRestriction>
      <saml:Audience>https://sp.example.com</saml:Audience>
    </saml:AudienceRestriction>
  </saml:Conditions>
  <saml:AttributeStatement>
    <saml:Attribute Name="email"><saml:AttributeValue>user@example.com</saml:AttributeValue></saml:Attribute>
    <saml:Attribute Name="role"><saml:AttributeValue>admin</saml:AttributeValue></saml:Attribute>
  </saml:AttributeStatement>
</saml:Assertion>
```

**Every one of these elements is a required security check a correct SP implementation must perform** — and historically, incomplete implementations skipping one or more of these checks have been a recurring source of real vulnerabilities.

**Gotcha:** a valid XML signature proves only that the IdP issued the assertion — not that it was issued for this SP, for this request, or recently; the checks below supply those guarantees:

- **`SubjectConfirmationData/@Recipient`**: must match this specific SP's ACS URL — without this check, an assertion genuinely issued by the IdP for a *different* SP could potentially be replayed against this SP (if the SP doesn't verify the assertion was actually intended for it).
- **`SubjectConfirmationData/@NotOnOrAfter`**: a short validity window (often just a few minutes) — without strict enforcement, a captured assertion could be replayed well after its intended, brief validity window.
- **`SubjectConfirmationData/@InResponseTo`**: must match the `ID` of the original `AuthnRequest` this SP actually sent — without this check, an unsolicited assertion (one the SP never actually requested) could potentially be injected, depending on the broader flow's other protections.
- **`Conditions/AudienceRestriction`**: must list this specific SP as the intended audience — the SAML equivalent of OIDC's `aud` claim check, and just as essential; skipping it allows an assertion intended for a different SP to be accepted here.

---

## XML Signature Wrapping (XSW) Attacks: The Mechanics

This is SAML's most distinctive, protocol-specific vulnerability class, worth understanding at a mechanical level since it illustrates a general lesson about the danger of validating one part of a document while processing a different part.

```
Legitimate assertion structure:
<Response>
  <Assertion ID="A1" Signature="[valid signature over Assertion A1's content]">
    <Subject>legitimate-user@example.com</Subject>
  </Assertion>
</Response>

XSW attack: attacker takes a LEGITIMATELY SIGNED assertion (perhaps one they obtained
for their own, genuinely authenticated low-privilege account) and wraps/relocates it
within a modified document structure, inserting a FORGED, unsigned (or differently-
signed) assertion elsewhere in the document that claims a different identity:

<Response>
  <Assertion ID="A2">  <!-- FORGED, no valid signature, or copied signature block
                            that doesn't actually correspond to THIS content -->
    <Subject>admin@example.com</Subject>  <!-- attacker wants to be processed as THIS -->
  </Assertion>
  <Assertion ID="A1" Signature="[valid signature, originally over Assertion A1]">
    <Subject>legitimate-user@example.com</Subject>  <!-- the genuinely signed content -->
  </Assertion>
</Response>

If the SP's XML processing logic SIGNATURE-VALIDATES by searching the document for
ANY validly-signed Assertion element (finding A1, confirming the signature IS
cryptographically valid for A1's content), but then separately, by a DIFFERENT code
path, extracts the actual user identity to act upon from the FIRST Assertion element
in document order (A2, the forged one) -- the SP ends up authenticating the request
as "admin@example.com" despite only ever validating a signature that corresponds to
"legitimate-user@example.com"'s assertion.
```

**Why this specific class of bug is so persistent and hard to fully eliminate**: it arises from a structural mismatch between two code paths.

| Code path | What it operates on |
|---|---|
| XML signature validation | A specific, referenced subtree of the document, identified by an ID reference within the signature itself |
| Business logic processing "the" assertion | Different traversal/selection logic — e.g. "take the first Assertion element," or "take the Assertion element with a specific expected tag name regardless of its position" |

- **The gap** — if signature verification and identity extraction don't operate on the *exact same* element, a sufficiently creative document restructuring can exploit the gap between them.
- **Correct mitigation** — tightly couple the two: verify the signature, then extract identity *specifically and only* from the exact element the signature's own `Reference` actually covers, never from a separately-located element identified by independent traversal logic.

---

## IdP-Initiated SSO: The Deep Mechanics of Why It's Riskier

In IdP-initiated SSO, the flow begins without any prior `AuthnRequest` from the SP — the IdP simply generates and POSTs an assertion to the SP's ACS endpoint, unprompted by any specific SP-originated request.

**The specific risk this creates**:
- **Lost check** — there's no original `AuthnRequest` for the SP to correlate against (no `InResponseTo` value to validate, since nothing was ever "responded to" — the flow didn't start with an SP request), so the SP loses one of the security checks available in the SP-initiated flow: validating `InResponseTo` against a request it actually generated and is tracking.
- **Attacker path** — an attacker who can somehow obtain or trigger generation of a legitimately-signed assertion (e.g. through a social engineering attack getting a victim to visit an IdP-initiated SSO link crafted by the attacker, or in more severe scenarios, through other SAML implementation weaknesses).
- **Effect** — a correspondingly easier time attempting replay, since the SP has one fewer independent verification anchor (the self-generated request ID) available to cross-check against.

**Why this doesn't mean IdP-initiated SSO is unconditionally unsafe**:
- With the *other* checks still rigorously enforced — short assertion validity window, strict audience/recipient checks, one-time-use assertion tracking to prevent replay within that validity window — IdP-initiated SSO can be implemented safely.
- The point is specifically that it has one fewer layer of defense available by its very nature, making rigorous enforcement of the *remaining* checks even more important — not optional, as they might be more forgivingly treated in a design with the extra `InResponseTo` layer providing some additional margin for error elsewhere.

---

## SAML Metadata and Trust Establishment

Both IdP and SP publish XML **metadata documents** describing their endpoints, supported bindings, and (critically) their signing certificates.
- **Trust establishment** — each party obtains and configures the other's metadata.
- **Exchange** — often a manual process, though some federations support dynamic metadata discovery/aggregation for larger-scale federations.

```xml
<!-- SP metadata excerpt -->
<EntityDescriptor entityID="https://sp.example.com">
  <SPSSODescriptor>
    <KeyDescriptor use="signing">
      <ds:X509Certificate>MIIC...base64-encoded-cert...</ds:X509Certificate>
    </KeyDescriptor>
    <AssertionConsumerService Binding="...HTTP-POST" Location="https://sp.example.com/acs" index="0"/>
  </SPSSODescriptor>
</EntityDescriptor>
```

**Gotcha — certificate rotation is an operationally fraught event in SAML federations**:
- **Why** — trust is established via each party's manually-configured copy of the other's certificate (embedded in their respective metadata).
- **Requirement** — rotating an IdP's signing certificate requires every federated SP to update their stored copy of that certificate *before* (or very close to) the actual rotation.
- **Failure** — a mismatch (SP still has the old certificate configured, IdP has already rotated to a new one) causes authentication to fail entirely for every user of that specific SP integration, with no graceful fallback, until the SP's configuration is manually updated.
- **Mitigation** — mature SAML deployments often support a brief dual-certificate validity overlap window specifically to allow this coordination to happen without a hard cutover.
- **Caveat** — this requires deliberate planning on both sides, not something that "just works" automatically the way, say, TLS certificate rotation with a well-automated ACME setup might.
