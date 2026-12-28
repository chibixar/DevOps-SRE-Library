# Interview: Security

Tap a question to reveal the answer. Say your answer out loud first.

Source: [`security.md`](../11-security/security.md)

---

## Warm-up

> [!question]- 1. What is defense in depth?
> It means no single control is assumed to be sufficient. You stack independent layers so that when one is bypassed, the attacker still has to get through others.
>
> | Layer | Examples |
> |---|---|
> | Network | VPC/subnet isolation, security groups, NACLs, NetworkPolicy |
> | Identity | IAM, RBAC, MFA |
> | Data | TLS in transit, encryption at rest |
> | Runtime | Non-root, dropped capabilities, seccomp, read-only filesystem |
> | Detection | Audit logs, runtime detection, alerting |
>
> The key word is *independent*. Two controls that depend on the same credential or the same team's config are closer to one control than two.
>
> The classic failure is "we are behind a firewall, so we are safe". Once an attacker holds a valid credential, compromises an internal service or ships a malicious dependency, they are already inside and the perimeter offers nothing.
>
> **Follow-up:** *How does zero trust relate?* — Zero trust assumes the perimeter will be breached, so every request is authenticated and authorized regardless of the network it comes from.

> [!question]- 2. What does least privilege mean, and why is it hard to keep?
> Every identity, human or machine, gets only the permissions its function actually needs, on only the resources it needs, ideally only for as long as it needs them.
>
> It is hard because it decays. Someone grants broad access for a one-off task and never removes it, a service changes and no longer needs a permission, or a person changes teams and keeps the old access. This is privilege creep.
>
> Keeping it true takes a process, not a one-time design:
>
> - periodic access reviews with a named owner per role;
> - removing permissions based on usage data (cloud access analyzers, last-accessed reports, audit logs);
> - time-bound, just-in-time elevation instead of standing admin;
> - permissions managed as code, so every grant is reviewed and visible.
>
> The reason it matters is blast radius: after an incident, the compromised credential usually turns out to have had far more access than its job required.
>
> **Follow-up:** *How do you tighten a role without breaking production?* — Collect actual usage over a representative window, including monthly jobs and DR paths, build the narrower policy, test it, and roll out with a fast rollback.

> [!question]- 3. What is the difference between authentication and authorization?
> Authentication answers "who are you". Authorization answers "what are you allowed to do". Authentication happens first, and passing it says nothing about permissions.
>
> Examples:
>
> - Kubernetes: a ServiceAccount token or client certificate authenticates you; RBAC authorizes the request; admission control can then still reject the object.
> - Cloud: signing a request with role credentials authenticates; IAM policies authorize.
> - APIs: a validated JWT authenticates; checking scopes, roles and object ownership authorizes.
>
> A very common production bug is stopping at authentication: "the token is valid, so let it through". That leads to broken object-level authorization, where user A reads user B's record by changing an ID. Another is validating a token's signature and expiry but not its audience, so a token issued for one service works on another.
>
> Accounting or auditing is the third piece: recording who did what, so actions can be attributed later.
>
> **Follow-up:** *What HTTP codes map to these?* — 401 means not authenticated; 403 means authenticated (or identified) but not permitted.

> [!question]- 4. How should secrets be handled, and what are the options?
> Treat them differently from ordinary config: never in plaintext in version control or images, access limited to the identities that need them, rotated regularly and immediately on suspected compromise, and every access audited.
>
> | Option | Trade-off |
> |---|---|
> | Hardcoded or plain env vars in CI/manifests | Weakest: leaks through logs, crash dumps, `inspect`/`describe` output |
> | Secrets manager (Vault, cloud secrets manager) | Central, audited, rotatable, can issue dynamic credentials |
> | KMS envelope encryption | Encrypted values can be stored next to the app; decryption is controlled by IAM on the key |
> | HSM | Keys never leave hardware in plaintext; highest assurance and cost |
>
> Best of all is having no secret: workload identity federation gives short-lived credentials with nothing to store.
>
> When a secret must reach a process, a mounted file from a tmpfs is generally better than an environment variable, because env vars are inherited by child processes and often dumped by debugging tools.
>
> **Follow-up:** *Are Kubernetes Secrets encrypted?* — By default they are only base64-encoded in etcd unless encryption at rest is configured (many managed platforms enable disk or KMS encryption), and anyone with RBAC `get`/`list` on them reads plaintext.

> [!question]- 5. What is the difference between encryption in transit and at rest?
> In transit protects data crossing a network from eavesdropping and man-in-the-middle, usually with TLS. At rest protects stored data against stolen media, direct storage access and exposed backups, using disk, database or object-level encryption backed by a KMS.
>
> Each has a typical gap:
>
> - In transit: TLS terminates at the load balancer and traffic continues in plaintext internally, or clients skip certificate verification. TLS without verification does not stop a man in the middle.
> - At rest: the checkbox is ticked, but anyone with general cloud access can also use the key. Volume encryption is transparent to anyone who logs into the running host or queries the database, so it does nothing against a compromised application credential.
>
> So the real question for at-rest encryption is "who can decrypt, and is that a smaller set than who can reach the storage?" The key policy determines the protection.
>
> **Follow-up:** *And data in use?* — It is plaintext in memory normally; confidential computing (hardware enclaves or encrypted VMs) addresses that for high-sensitivity workloads.

> [!question]- 6. What is an SBOM and why would you want one?
> A Software Bill of Materials is a structured inventory of every component in an artifact, direct and transitive, with versions. Its main value is answering "are we affected by this new CVE, and where?" in minutes instead of auditing every repository.
>
> Two main formats: SPDX, which started in license compliance, and CycloneDX, which started in security tooling. Both are widely supported.
>
> ```bash
> syft myimage:latest -o cyclonedx-json > sbom.json
> grype sbom:sbom.json
> ```
>
> Gotcha: an SBOM is only an inventory. A file generated at build time and archived provides nothing by itself. You need to store SBOMs keyed by artifact digest, know which digests are deployed, and continuously match them against new advisories.
>
> Also, an SBOM is only as complete as the tool that produced it: hand-copied binaries or vendored code can be invisible.
>
> **Follow-up:** *When should you generate it?* — At build time, where dependency information is richest, then attach it to the image as a signed attestation.

> [!question]- 7. Signing versus scanning: what does each prove?
> Signing proves origin and integrity: this artifact was signed by a particular identity and has not changed since. Scanning tells you which *known* vulnerabilities the contents appear to have. Neither replaces the other.
>
> A validly signed image can be full of critical CVEs, or malicious if the legitimate publisher or their pipeline put something bad in it. A clean scan tells you nothing about who built the image or whether it was swapped in the registry.
>
> ```bash
> cosign sign --key cosign.key registry.example.com/app@sha256:<digest>
> cosign verify --key cosign.pub registry.example.com/app@sha256:<digest>
> trivy image registry.example.com/app@sha256:<digest>
> ```
>
> Sign and verify by digest, not tag, because a tag can be moved to different content. And signing without verification at deploy time is only documentation: something has to reject unsigned or untrusted images.
>
> **Follow-up:** *What closes the gap between "signed" and "built correctly"?* — Signed build provenance that records source commit, builder and parameters, verified by policy.

> [!question]- 8. Does being SOC 2 or ISO 27001 compliant mean you are secure?
> No. Compliance shows that a defined set of controls existed, and in audits covering a period, operated, within a defined scope. It does not guarantee that a capable attacker cannot get in.
>
> | Framework | Focus |
> |---|---|
> | SOC 2 | Trust services criteria: security, availability, confidentiality, processing integrity, privacy |
> | ISO 27001 | Information security management system |
> | PCI DSS | Payment card data |
> | HIPAA | US health information |
> | GDPR | EU personal data protection (a law, not a certification) |
>
> Things to keep in mind: the audit scope may exclude systems that matter, auditors sample rather than inspect everything, and a control can pass while being weak in practice, such as encryption at rest with a key everyone can use.
>
> As an SRE I treat compliance as a floor and a useful forcing function for evidence, access reviews and change control, and use threat modeling and testing to judge actual risk. Legal interpretation of obligations belongs to legal and compliance teams.
>
> **Follow-up:** *SOC 2 Type I vs Type II?* — Type I assesses control design at a point in time; Type II assesses operating effectiveness over a period.

## Core

> [!question]- 9. A developer committed a secret, then removed it in the next commit. Is it fixed?
> No. It is still in Git history, and in every clone, fork, CI cache and possibly merge request view. The only reliable fix is rotation.
>
> Order of work:
>
> 1. Revoke and reissue the credential.
> 2. Check audit logs for use of the old credential since the commit time.
> 3. Update consumers with the new value through a secrets manager.
> 4. Optionally rewrite history to reduce further exposure.
>
> ```bash
> git filter-repo --invert-paths --path config/secrets.env   # run in a fresh clone
> git remote add origin <repo-url>                           # filter-repo removes origin on purpose
> git push --force --mirror origin
> ```
>
> History rewriting is disruptive, needs everyone to re-clone, and hosting platforms may keep unreferenced commits reachable by SHA until support or housekeeping removes them. It is cleanup, not remediation.
>
> Prevention: pre-commit secret scanning (gitleaks or similar), server-side push protection, CI scanning, and preferably no long-lived secrets to leak at all.
>
> **Follow-up:** *The repo is private. Still rotate?* — Yes. Everyone with repo access, every integration and every laptop clone now has it.

> [!question]- 10. A Dockerfile copies a secret, uses it, then deletes it. Is that safe?
> No. Each instruction that changes the filesystem creates a layer. Deleting in a later layer only adds a whiteout that hides the file; the earlier layer still contains it, and anyone who can pull the image can extract it.
>
> `ARG` and `ENV` are not safe either: values can show up in image history or config.
>
> Use build secrets, which are mounted only for the duration of one `RUN` and are not written into a layer:
>
> ```dockerfile
> # syntax=docker/dockerfile:1
> RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci
> ```
>
> ```bash
> docker build --secret id=npmrc,src=$HOME/.npmrc .
> ```
>
> The command itself must still not copy the secret into an output file or cache that ends up in a layer.
>
> A multi-stage build helps if the final stage does not copy the secret, but intermediate stages may remain in exported build caches. Build secrets are the cleaner answer. If a secret already shipped in an image: rotate it, then delete the image.
>
> **Follow-up:** *How would you detect this?* — Scan images with a secret scanner that inspects all layers, and check `docker history --no-trunc`.

> [!question]- 11. What are the main software supply chain attack patterns?
> The supply chain is everything between source and running artifact: dependencies, build tools, CI runners, base images, registries. Any link can be compromised.
>
> | Pattern | Mechanism | Main defense |
> |---|---|---|
> | Dependency confusion | Public package with the same name as an internal one wins resolution | Scoped names, single controlled registry, no public fallback |
> | Typosquatting | Name resembles a popular package | Review new dependencies, allowlists |
> | Compromised maintainer | Real package, real name, malicious release | Lock files with hashes, delayed upgrades, behavior review |
> | Compromised build | CI runner or plugin tampers with output | Isolated ephemeral builders, provenance |
> | Tampered artifact/registry | Image or tag replaced | Signing, deploy by digest |
>
> The compromised maintainer case is the nasty one because naming checks do nothing: everything about the package looks legitimate. Pinning helps because you do not automatically pick up the new release, and a short cooldown before adopting fresh versions gives the community time to notice.
>
> Also pin CI actions and plugins to immutable commit SHAs, since they run with your pipeline's credentials.
>
> **Follow-up:** *Why are install scripts a concern?* — Package managers can execute code at install time, so the build host is compromised before your app ever runs.

> [!question]- 12. How does dependency confusion work and how do you actually close it?
> You have an internal package, say `acme-utils`. An attacker publishes `acme-utils` with a very high version to a public registry. If the build tool consults both registries and picks the highest version, it installs the attacker's code.
>
> The fix is to control resolution, not rely on names being secret.
>
> npm: bind the scope to the internal registry.
>
> ```ini
> @acme:registry=https://npm.internal.example.com/
> ```
>
> pip: `--extra-index-url` is the dangerous option, because pip treats all indexes as equal candidates. Use one `--index-url` pointing at an internal proxy that decides where each package comes from, and pin hashes.
>
> ```bash
> pip install --require-hashes -r requirements.txt --index-url https://pypi.internal.example.com/simple/
> ```
>
> Pointing the tool explicitly at the public registry does not help with this at all.
>
> Further layers: reserve your names and scopes publicly, configure the proxy to never fetch internal names upstream, commit lock files, and block direct egress from build runners to public registries.
>
> **Follow-up:** *Do lock files solve it?* — They protect reproducible installs, but not the moment someone adds or updates a dependency.

> [!question]- 13. At which stages do you run vulnerability and security scanning?
> At several, because each catches something different.
>
> | Stage | What | Why |
> |---|---|---|
> | Pre-commit/IDE | Secrets, obvious misconfig | Cheapest fix; advisory because it can be skipped |
> | CI / merge request | Dependencies, image, IaC policies | Enforced gate before merge or publish |
> | Registry and admission | Block unsigned or policy-violating images | Last gate before running |
> | Runtime / periodic | Re-scan what is deployed | New CVEs appear after build |
>
> ```bash
> trivy image --severity CRITICAL,HIGH --ignore-unfixed --exit-code 1 myimage:tag
> trivy fs .
> checkov -d ./terraform
> ```
>
> The important gotcha: an image that was clean yesterday can be vulnerable today without changing. Build-time-only scanning structurally cannot see that.
>
> Gate design matters too. Failing every build on any CVE, including ones with no fix, gets the gate disabled. Block on fixable critical issues, give the rest an SLA, and make exceptions explicit with an owner and expiry.
>
> **Follow-up:** *Should admission block on fresh CVE results?* — Be careful: a new CVE could then stop a restart or rollback of a running service. Usually enforce on signatures and attestations and alert on new CVEs.

> [!question]- 14. What network security layers would you expect in a cloud-native stack?
> Several, at different granularity:
>
> | Control | Granularity | Notes |
> |---|---|---|
> | VPC/subnet isolation and routing | Coarse | Keeps data tiers unreachable from the internet |
> | Security groups | Instance/interface | Stateful, allow-only |
> | NACLs | Subnet | Stateless, allow and deny |
> | NetworkPolicy | Pod | Needs a CNI that enforces it |
> | Service mesh mTLS and authorization | Service identity | Encrypts and authorizes by workload identity |
> | WAF | HTTP content | Edge or load balancer |
>
> The layers do not cover for each other. A tight security group says nothing about pod-to-pod traffic inside the node group. Kubernetes allows all pod traffic by default, so start with default-deny and allow explicitly, including DNS egress.
>
> Egress control is often neglected, yet it is what limits exfiltration and command-and-control after a compromise.
>
> **Follow-up:** *Does mTLS replace NetworkPolicy?* — No. Mesh enforcement happens in a proxy that some traffic may bypass; NetworkPolicy is enforced by the network layer. Use both.

> [!question]- 15. Explain the Kubernetes RBAC evaluation model.
> It is purely additive. The authorizer collects every RoleBinding and ClusterRoleBinding that applies to the user, ServiceAccount or their groups, and allows the request if any rule grants that verb on that resource in that scope. If nothing matches, RBAC does not allow it. There is no deny rule and no precedence.
>
> Consequences:
>
> - You cannot grant broad access and then carve out an exception with a second binding.
> - To restrict, you have to not grant it in the first place.
> - For conditional denial, use admission control (ValidatingAdmissionPolicy, Gatekeeper, Kyverno).
>
> One subtlety: admission only sees create, update, delete and connect. It cannot block `get`, `list` or `watch`, so read access can only be controlled by authorization.
>
> Also, with several authorizers configured, a webhook authorizer can deny a request before RBAC is consulted; the "no deny" statement is about RBAC itself.
>
> **Follow-up:** *How do you check effective permissions?*
>
> ```bash
> kubectl auth can-i --list --as=system:serviceaccount:billing:ci-deployer -n billing
> ```

> [!question]- 16. What are the four combinations of Role/ClusterRole and binding types?
> The role kind defines a set of rules; the binding kind decides where they apply.
>
> | Role | Binding | Effective scope |
> |---|---|---|
> | Role | RoleBinding | That namespace |
> | Role | ClusterRoleBinding | Invalid, cannot be referenced |
> | ClusterRole | RoleBinding in namespace N | ClusterRole rules, only in N |
> | ClusterRole | ClusterRoleBinding | All namespaces and cluster-scoped resources |
>
> So seeing `ClusterRole` in a manifest does not mean cluster-wide access; seeing `ClusterRoleBinding` does. ClusterRole plus RoleBinding is the standard way to define a permission set once and reuse it per team.
>
> Cluster-scoped resources such as nodes or PersistentVolumes can only be granted through a ClusterRoleBinding; listing them in a ClusterRole bound by a RoleBinding has no effect. The exception is `namespaces`: a RoleBinding can grant `get`, `patch`, `update` or `delete` on its own Namespace object.
>
> **Follow-up:** *Can you change `roleRef` on an existing binding?* — No, it is immutable. Delete and recreate the binding, or use `kubectl auth reconcile`, which handles that.

> [!question]- 17. Why is `verbs: ["*"], resources: ["*"]` so dangerous?
> With `apiGroups: ["*"]` and a ClusterRoleBinding it is cluster-admin in practice. In a RoleBinding it is full control of one namespace, which is still every Secret and workload there. And it silently includes resources and verbs that do not exist yet, such as new CRDs.
>
> Read access to Secrets alone is very powerful: database passwords, API tokens, TLS keys. `list` and `watch` return Secret contents too, not just names.
>
> RBAC has no "everything except secrets". You must enumerate the resources you want to grant and leave `secrets` out.
>
> Other permissions that quietly escalate:
>
> - `create pods` or any workload: mount any Secret or ServiceAccount in that namespace;
> - `pods/exec`: use the identity of a running pod;
> - `bind`, `escalate`: get around RBAC's self-escalation protection;
> - `impersonate`: act as another user;
> - `nodes/proxy`: reach the kubelet API.
>
> **Follow-up:** *What do you give a CI deployer?* — Explicit resources and verbs, namespaced RoleBinding, no Secret read unless truly needed, and short-lived credentials.

> [!question]- 18. What is envelope encryption?
> You encrypt data with a data key, and encrypt the data key with a master key held in a KMS. The master key never leaves the KMS in plaintext.
>
> 1. Call KMS `GenerateDataKey`; you get a plaintext data key and the same key encrypted under the master key.
> 2. Encrypt the data locally, typically with AES-GCM.
> 3. Drop the plaintext key from memory.
> 4. Store the ciphertext together with the encrypted data key.
> 5. To read, call KMS `Decrypt` on the encrypted key, then decrypt locally.
>
> ```bash
> aws kms generate-data-key --key-id alias/app --key-spec AES_256
> ```
>
> Benefits: no payload size limit, the bulk data never travels to the KMS, few API calls, and access is controlled and audited centrally on the master key.
>
> The mistake that destroys the scheme is persisting the plaintext data key next to the ciphertext, or logging the KMS response.
>
> **Follow-up:** *Why store the encrypted key with the data?* — It is useless without KMS permission, and it travels with the object, so there is no separate key database to keep in sync.

> [!question]- 19. Why not encrypt everything directly with the KMS key?
> Three reasons. Size: AWS KMS `Encrypt` accepts at most 4 KB of plaintext, and other services have similar limits. Performance: every operation becomes a network call subject to latency and API rate limits. Cost and availability: requests are billed, and a busy data path becomes directly dependent on the KMS.
>
> With envelope encryption, a 10 GB file needs one KMS call to get a data key; the actual encryption runs locally at CPU speed.
>
> For very high volumes of small objects, even one key per object can be too many calls. Libraries such as the AWS Encryption SDK can cache data keys, and some storage services offer a bucket-level key. That is a trade-off: fewer KMS calls, but a larger blast radius per data key and coarser audit trail.
>
> Direct `Encrypt` is still fine for small, rare values such as a single password in a config file.
>
> **Follow-up:** *What does authenticated encryption add?* — AES-GCM detects tampering as well as hiding content. It requires that a nonce is never reused with the same key.

> [!question]- 20. What are dynamic secrets?
> Instead of storing a static password and handing it out, the secrets manager creates a unique, short-lived credential on demand and revokes it when the lease ends.
>
> ```bash
> vault read database/creds/my-role
> ```
>
> Vault runs the configured SQL against the database, returns a new username and password, and drops the user at expiry.
>
> | | Dynamic | Static |
> |---|---|---|
> | Leak window | Bounded by TTL | Until someone notices and rotates |
> | Attribution | One user per consumer | Shared identity |
> | Revocation | One lease | Affects every consumer |
>
> Trade-offs: applications must renew leases or reconnect with new credentials (connection pools need care), and Vault becomes a critical dependency, so it needs HA, backups and monitoring. Churning many database users can also cause its own problems. Object ownership needs planning, typically by granting a stable group role.
>
> **Follow-up:** *What happens to open connections at expiry?* — Database-dependent; dropping or expiring a user does not necessarily kill existing sessions, so revocation statements should terminate them if that matters.

> [!question]- 21. What is the "secret zero" problem?
> To fetch secrets from a secrets manager, the application must authenticate to it. If that needs a static credential, you now have to distribute and protect that one, and it unlocks the others.
>
> The solution is to bootstrap from an identity the platform already provides:
>
> - cloud workload identity (IRSA, EKS Pod Identity, GKE Workload Identity, instance profiles);
> - Vault's Kubernetes auth method, which verifies the pod's ServiceAccount token;
> - OIDC federation for CI jobs;
> - TPM or hardware attestation on bare metal.
>
> No long-lived secret is distributed; the workload gets short-lived credentials.
>
> It moves trust rather than removing it: you now trust the platform's identity system, so the trust policy must be tight. For OIDC, restrict issuer, audience and subject. A trust policy that accepts any repository or any ServiceAccount is as bad as a leaked password.
>
> **Follow-up:** *Can these still be stolen?* — Yes. A compromised pod can use or copy its short-lived token until expiry, so least privilege still applies.

> [!question]- 22. What is STRIDE and how do you use it?
> It is a framework for systematically asking what can go wrong. Each letter violates a security property.
>
> | Threat | Violates |
> |---|---|
> | Spoofing | Authentication |
> | Tampering | Integrity |
> | Repudiation | Non-repudiation |
> | Information disclosure | Confidentiality |
> | Denial of service | Availability |
> | Elevation of privilege | Authorization |
>
> I draw a data flow diagram with processes, data stores, external entities, flows and trust boundaries, then walk STRIDE at the places where data crosses a boundary. Output is a list of concrete threats with a decision for each: mitigate, accept, transfer or remove, with an owner.
>
> The trap is filling in one generic line per letter ("spoofing: mitigated by auth") and calling it done. The categories are prompts to investigate what exactly is checked.
>
> **Follow-up:** *Why is it better than brainstorming?* — Brainstorming skews toward whatever people read about recently; STRIDE forces coverage.

> [!question]- 23. What is a trust boundary and why does it matter?
> It is a line where data or control passes from one trust level to another: internet to edge, unauthenticated to authenticated, application to data store, a low-privilege service calling a high-privilege one, or one tenant to another.
>
> Most serious design flaws sit at these crossings, where the receiving side assumes something that was never verified. At each crossing I ask:
>
> - Who is the caller and how is that proven?
> - Is this caller allowed to do this to this object?
> - Is the input validated?
> - Is the channel protected?
> - Is the action logged and rate limited?
>
> Drawing flows without marking boundaries spreads review effort evenly, when it should be concentrated where trust increases.
>
> Network location is a weak boundary by itself. "It is only reachable over VPN" still leaves every compromised laptop and internal service able to reach it.
>
> **Follow-up:** *Where are hidden boundaries?* — CI pipelines, third-party webhooks, message queues consuming untrusted data, and admin tools writing to shared databases.

> [!question]- 24. Signature-based versus anomaly-based WAF detection?
> Signature-based matches requests against known attack patterns. It is fast and explainable, since you can point to the rule, but it only catches what someone encoded and can be evaded by encoding tricks, inserted comments or case variation.
>
> Anomaly-based (behavioral) detection learns what normal looks like for the application and flags deviations. It can catch new techniques, but needs a baseline, is harder to explain, and has both false positives for unusual legitimate traffic and false negatives for attacks that look normal.
>
> Note a naming trap: the OWASP Core Rule Set uses "anomaly scoring", which is not statistical learning. Matching signature rules add to a score, and the request is blocked when the score crosses a threshold.
>
> CRS also has paranoia levels 1 to 4: higher levels catch more obfuscated input and cause more false positives.
>
> A WAF is a compensating layer. The real fix for injection is parameterized queries; for XSS, context-aware output encoding.
>
> **Follow-up:** *When is a WAF especially useful?* — Virtual patching: blocking exploitation of a fresh CVE while the real patch is rolled out.

> [!question]- 25. How do rate limiting and bot mitigation differ from WAF signature rules?
> They answer different questions:
>
> - WAF signatures: is the content of this request malicious?
> - Rate limiting: is this source or account doing something too often?
> - Bot mitigation: is this client plausibly a human or an automated tool?
>
> Credential stuffing shows the difference. Each login attempt is perfectly well-formed, so signature rules see nothing. Only behavior over time reveals it.
>
> Per-IP limits alone are weak against distributed attacks and can punish many users behind one NAT. Combine keys: per account, per API key, per IP, per endpoint, with stricter limits on login, password reset and expensive queries. For credential stuffing, MFA and breached-password checks matter more than any limit.
>
> Operational points: return 429 with `Retry-After`, make sure you derive the client IP from a trusted proxy header only, and decide whether the limiter fails open or closed if its backing store is down.
>
> **Follow-up:** *Does this stop volumetric DDoS?* — Not network-layer floods; those need upstream DDoS protection or CDN capacity.

## Deep

> [!question]- 26. How does a container image scanner decide an image is vulnerable?
> Two steps. First it builds a package inventory from the image; then it matches `(package, version)` pairs against advisory databases.
>
> The inventory comes from package metadata, not from recognizing arbitrary files:
>
> | Ecosystem | Source |
> |---|---|
> | dpkg | `/var/lib/dpkg/status` (distroless uses `status.d/`) |
> | apk | `/lib/apk/db/installed` |
> | rpm | RPM database (SQLite, ndb or Berkeley DB depending on distro version) |
> | Python | `.dist-info` metadata |
> | Node | installed `package.json` files and lock files |
> | Go | build info embedded in the binary (`go version -m`) |
> | Java | JAR manifests and Maven metadata |
>
> The result reflects the merged filesystem, with layer attribution so you know which instruction added a package.
>
> Blind spot: software compiled from source or copied in as a binary has no package record, so it can be genuinely vulnerable and not reported.
>
> Also check coverage: OS packages and language libraries are parsed differently. A tool or flag that covers only OS packages can report a clean image full of vulnerable npm or pip dependencies.
>
> **Follow-up:** *Does "present" mean exploitable?* — No. Reachability and configuration matter; VEX documents record such assessments.

> [!question]- 27. Two scanners report different CVEs for the same image. Why?
> Because matching is heuristic, not a lookup. The usual causes:
>
> - **Database freshness:** one synced hours ago, the other days ago.
> - **Data source choice:** one uses the distro's advisories, another falls back to generic NVD version ranges.
> - **Backports:** distros patch an old version without adopting the upstream version number.
> - **Inventory differences:** different support for binaries, JARs or vendored code.
> - **Applicability:** some CVEs apply only to certain build flags or components.
> - **Severity and defaults:** vendor severity versus NVD CVSS, and whether unfixed or "won't fix" findings are shown.
>
> So "which scanner is right" often has no single answer. To resolve a specific finding, check the distro security tracker for that release and package, and the installed version in the image.
>
> Practically: standardize on one primary scanner for gating so results are consistent, pin its behavior, keep its database fresh, and evaluate its false-positive rate on your own base images. A second scanner is useful for spot checks.
>
> **Follow-up:** *Which findings do you trust most?* — Ones with a distro-confirmed fixed version, because upgrading and rescanning verifies them.

> [!question]- 28. What is the backport problem in vulnerability matching?
> A CVE record says something like "package X before 2.3.1 is vulnerable". A distribution often does not upgrade to 2.3.1; it applies just the security patch to its existing version and releases it as something like `2.1.4-3+deb11u2`.
>
> A naive version comparison sees 2.1.4 < 2.3.1 and reports it vulnerable, even though the fix is present. A scanner that uses the distro's own advisories knows the fixed package revision and suppresses it. This is one of the most common sources of "we already patched this" disputes.
>
> How to verify:
>
> ```bash
> docker run --rm --entrypoint dpkg-query myimage -W -f='${Version}\n' libexpat1
> docker run --rm --entrypoint sh myimage -c "zcat /usr/share/doc/libexpat1/changelog.Debian.gz | grep CVE-"
> ```
>
> Slim images may strip changelogs, so the distro security tracker is the authoritative source.
>
> Do not "fix" it by installing an upstream version over the distro package; you lose distro security updates.
>
> **Follow-up:** *Can backports be missed in the other direction?* — Yes. Upstream binaries or repackaged builds inside a distro image are not covered by distro advisories and need their own source.

> [!question]- 29. A CVE is found in a base image used by dozens of services. What makes remediation slow?
> Derived images inherit the vulnerable layer. Publishing a fixed base image does not change anything already built; each downstream image must be rebuilt on the new base and then **redeployed**.
>
> So there are separate milestones: fix available upstream, base rebuilt internally, each service rebuilt, each service deployed. Fleet remediation time is set by the slowest service, typically one that deploys rarely and nobody owns actively.
>
> What helps:
>
> - a small set of maintained base images;
> - pinning base images by digest, with a bot (Renovate or similar) raising bump merge requests;
> - a dependency graph of which images build on which base, from SBOMs or provenance;
> - automated rebuild and deploy with tests;
> - scheduled rebuilds even without code changes, to pick up patches;
> - minimal or distroless bases to shrink the surface.
>
> Thirty-four findings from one base CVE are one problem seen thirty-four times; report it that way.
>
> Gotcha: rebuilding with a cached `apt-get upgrade` layer can produce a "new" image with the old package. Verify the version after rebuild.
>
> **Follow-up:** *Why pin by digest if it blocks automatic updates?* — Builds stay reproducible and updates become explicit, reviewable changes, provided automation raises them.

> [!question]- 30. How does keyless signing with Sigstore work?
> There is no long-lived signing key to store. The flow:
>
> 1. The signer (often a CI job) obtains an OIDC identity token.
> 2. It generates an ephemeral key pair.
> 3. Fulcio, the certificate authority, verifies the token and issues a short-lived certificate binding the public key to that identity.
> 4. The artifact digest is signed, and the event is recorded in Rekor, a transparency log.
> 5. The private key is discarded.
>
> Verification checks the signature, the certificate chain, and the log entry or timestamp proving the signature was made while the certificate was valid.
>
> ```bash
> cosign sign registry.example.com/app@sha256:<digest>
> cosign verify \
>   --certificate-oidc-issuer https://token.actions.githubusercontent.com \
>   --certificate-identity https://github.com/acme/app/.github/workflows/release.yml@refs/heads/main \
>   registry.example.com/app@sha256:<digest>
> ```
>
> Always constrain identity and issuer. "Signed by somebody through Sigstore" is meaningless, since anyone can get a certificate for their own identity.
>
> Trade-offs: the public log exposes identities and repository names, and private or air-gapped setups need their own Sigstore deployment or key-based signing.

> [!question]- 31. What is a transparency log and what does it add beyond a signature?
> It is an append-only log backed by a Merkle tree. Inclusion proofs show that an entry is in the log; consistency proofs show the log has only been appended to, not rewritten.
>
> A signature alone can be made quietly with a stolen identity. If verifiers require a log entry, any signature that will be accepted must be publicly recorded, so misuse is **detectable**. It does not prevent it.
>
> Certificate Transparency applies this to TLS: mis-issued certificates become visible. Rekor applies it to artifact signing.
>
> ```bash
> rekor-cli search --artifact app.tar.gz
> rekor-cli get --uuid <entry-uuid>
> ```
>
> The catch: detection only happens if someone watches. You need monitoring for entries under your identities that do not correspond to a real release, and a response plan.
>
> The log operator does not have to be blindly trusted, but someone must check consistency proofs, which is the role of monitors and witnesses.
>
> **Follow-up:** *What would you alert on?* — Signatures from your release identity with no matching pipeline run or release tag.

> [!question]- 32. What is SLSA and what does provenance give you?
> SLSA (Supply-chain Levels for Software Artifacts) is a graduated framework for build integrity. Provenance is a signed statement of how an artifact was built: source revision, builder, parameters and inputs.
>
> Current SLSA (v1.0 onward) has a Build track:
>
> | Level | Meaning | Protects against |
> |---|---|---|
> | L0 | Nothing | — |
> | L1 | Provenance exists | Mistakes, unknown build origin |
> | L2 | Signed provenance from a hosted build platform | Tampering after the build |
> | L3 | Hardened, isolated builds; signing material unreachable by build steps | Tampering during the build, forged provenance |
>
> Older material describes four levels, with L4 adding two-person review and hermetic builds; that was the v0.1 draft.
>
> Why it matters: a compromised pipeline can sign a malicious artifact with the genuine key. Provenance generated by the build platform, outside the job's control, lets you verify that the artifact came from the expected repository and builder.
>
> ```bash
> slsa-verifier verify-artifact app.tar.gz --provenance-path provenance.intoto.jsonl --source-uri github.com/acme/app
> ```
>
> **Follow-up:** *What can it not catch?* — Malicious code that was properly committed to the expected source. That needs code review and branch protection.

> [!question]- 33. What does in-toto add?
> It attests to the whole chain of steps, not just the final artifact. You define a layout: which steps must happen (checkout, build, test, package), who is authorized to perform and sign each, and how materials and products connect from one step to the next.
>
> Each step produces a signed link or attestation recording its inputs and outputs by hash. The verifier checks that all required steps happened, were signed by authorized parties, and that the output of one matches the input of the next.
>
> That detects a skipped test or scan stage, or an artifact modified between build and packaging, which a single final signature cannot show.
>
> The in-toto attestation format is also the common envelope used for SLSA provenance and SBOM attestations.
>
> Limits: a signed attestation proves what the signer claimed. If the signer itself is compromised, it can lie, so the signing should be done by an isolated, trusted component. The operational cost of maintaining layouts is real; many organizations start with provenance plus a few attestation policies.
>
> **Follow-up:** *Example policy?* — Deploy only if the image has provenance from our builder and a passing scan attestation.

> [!question]- 34. What are reproducible builds and why are they hard?
> The same source, instructions and build environment produce bit-for-bit identical output, on any machine at any time. Then an independent party can rebuild and compare hashes, verifying that a binary matches its source without trusting the original builder.
>
> Common sources of non-determinism:
>
> - embedded timestamps and file modification times;
> - unordered iteration when generating files;
> - absolute build paths in debug info;
> - randomness and parallelism affecting output order;
> - floating dependency or toolchain versions.
>
> Fixes: pin every input by digest, set `SOURCE_DATE_EPOCH`, sort inputs, use path-trimming flags (for Go, `-trimpath`), and normalize archive metadata.
>
> ```bash
> diffoscope build1.tar build2.tar
> ```
>
> `diffoscope` recursively shows why two outputs differ.
>
> It takes deliberate engineering, especially for container images with package installs. It verifies the build, not the source: a backdoor in the source reproduces perfectly.
>
> **Follow-up:** *Hermetic versus reproducible?* — Hermetic means the build uses only declared inputs, with no network fetches; it helps reproducibility but does not guarantee it.

> [!question]- 35. How do you turn SBOMs into action?
> Treat them as a queryable inventory joined with deployment data.
>
> 1. Every build produces an SBOM stored centrally, keyed by artifact digest.
> 2. Track which digests are actually running in each environment.
> 3. Continuously match stored SBOMs against new advisories (NVD, OSV, distro and vendor feeds).
> 4. Prioritize by exploitation evidence (CISA KEV, EPSS), severity, exposure and data sensitivity.
> 5. Open tickets to owners with an SLA, and track until the fixed digest is deployed.
>
> ```bash
> grype sbom:stored-sbom.json --only-fixed
> ```
>
> The key point is to check everything **deployed**, not only the latest build. Old versions still running in one region or a batch job that runs monthly are where exposure often lives.
>
> `--only-fixed` is useful for an actionable queue, but unfixed critical issues still need a decision: mitigate, isolate or accept. Record "not affected" conclusions as VEX so they are not re-triaged by every team.
>
> **Follow-up:** *CVSS alone for priority?* — No. It measures severity, not likelihood or your exposure.

> [!question]- 36. How do you enforce signatures at deploy time, and what is the risk?
> With admission control: a policy engine verifies the signature or attestation before the pod is admitted.
>
> ```yaml
> apiVersion: policies.kyverno.io/v1
> kind: ImageValidatingPolicy
> metadata:
>   name: verify-image-signatures
> spec:
>   validationActions: [Deny]          # [Audit] while rolling out
>   matchConstraints:
>     resourceRules:
>       - apiGroups: [""]
>         apiVersions: ["v1"]
>         operations: ["CREATE", "UPDATE"]
>         resources: ["pods"]
>   matchImageReferences:
>     - glob: "registry.example.com/*"
>   attestors:
>     - name: cosign
>       cosign:
>         key:
>           data: |
>             -----BEGIN PUBLIC KEY-----
>             ...
>             -----END PUBLIC KEY-----
>   validations:
>     - expression: >-
>         images.containers.all(i, verifyImageSignatures(i, [attestors.cosign]) > 0) &&
>         images.initContainers.all(i, verifyImageSignatures(i, [attestors.cosign]) > 0) &&
>         images.ephemeralContainers.all(i, verifyImageSignatures(i, [attestors.cosign]) > 0)
>       message: "image signature verification failed"
> ```
>
> Older material uses `ClusterPolicy` with `verifyImages`; it is deprecated, and Kyverno 1.20 blocks creating or updating it.
>
> This turns signing from detective into preventive. Note that this rule only covers images matching the pattern, so also restrict allowed registries.
>
> The risk is availability: if the webhook or registry is down with `failurePolicy: Fail`, pods cannot be created, including during recovery. Run it highly available, scope exclusions carefully, roll out in audit mode first, and have a documented, audited break-glass.
>
> **Follow-up:** *Fail open instead?* — Then an attacker who can disrupt the webhook bypasses it. Choose per risk and alert either way.

> [!question]- 37. How do aggregated ClusterRoles work, and what is the audit trap?
> A ClusterRole can declare an `aggregationRule` with label selectors. A controller fills its rules with the union of all matching ClusterRoles. The built-in `admin`, `edit` and `view` roles use this so CRD authors can extend them.
>
> ```yaml
> apiVersion: rbac.authorization.k8s.io/v1
> kind: ClusterRole
> metadata:
>   name: aggregate-widgets-edit
>   labels:
>     rbac.authorization.k8s.io/aggregate-to-edit: "true"
> rules:
>   - apiGroups: ["example.com"]
>     resources: ["widgets"]
>     verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
> ```
>
> The trap: applying this immediately expands the permissions of everyone already bound to `edit`, in every namespace where they are bound. Nobody edits `edit` itself and nobody is notified. An operator's install chart can do this.
>
> To audit, look at the computed rules (`kubectl get clusterrole edit -o yaml`), not the original definition, and list the roles carrying aggregation labels. Add a policy or review gate on those labels.
>
> Remember the built-in `edit` role already includes reading Secrets and creating pods.
>
> **Follow-up:** *Can you hand-edit rules on an aggregated role?* — The controller overwrites them.

> [!question]- 38. How do you audit RBAC in a cluster?
> Start from bindings, because they determine who gets what and where.
>
> ```bash
> kubectl get clusterrolebindings -o wide
> kubectl get rolebindings,clusterrolebindings -A -o json \
>   | jq '.items[] | select(.subjects[]? | .kind=="ServiceAccount" and .name=="ci-deployer" and .namespace=="billing")'
> kubectl auth can-i --list --as=system:serviceaccount:billing:ci-deployer -n billing
> kubectl auth can-i get secrets --as=system:serviceaccount:billing:ci-deployer -n payments
> ```
>
> Gotchas:
>
> - `can-i` answers for one namespace and one question; `--list` also covers only one namespace.
> - `--as` does not add groups unless you pass `--as-group`, so group-based grants can be missed.
> - Searching by ServiceAccount name misses grants to `system:serviceaccounts` or `system:authenticated`.
>
> Tools such as `kubectl-who-can`, `rbac-lookup` or `rakkess` answer the reverse question and give broader views.
>
> Look specifically for application ServiceAccounts in ClusterRoleBindings, wildcards, Secret read, workload creation, `bind`/`escalate`/`impersonate`, and bindings whose subjects no longer exist. Audit logs show which grants are actually used.
>
> **Follow-up:** *Is RBAC the whole picture?* — No: other authorizers, cloud IAM mappings and node access also matter.

> [!question]- 39. Explain blast radius in a multi-tenant key hierarchy.
> Extend envelope encryption with a level per tenant:
>
> ```
> Master key (KMS)
>   └── Tenant key (wrapped by master)
>         └── Object key (wrapped by tenant key)
>               └── Encrypted data
> ```
>
> | Compromised | Exposed |
> |---|---|
> | One object key | That object |
> | A tenant key in plaintext | That tenant's objects |
> | Ability to use the master key | Every tenant, given access to the wrapped keys and data |
>
> Plaintext tenant and object keys live only briefly in memory. The master key never leaves the KMS, so the realistic threat is not stealing it but gaining `Decrypt` permission on it.
>
> The hierarchy isolates tenants only if access is isolated too. If one application role can unwrap any tenant key, a bug in that application crosses tenants. Bind the tenant ID into the encryption context, restrict it in key policy where possible, or use per-tenant KMS keys for high-value tenants.
>
> A bonus: destroying a tenant's key makes its data, including backups, unreadable (crypto-shredding), provided no other copies of the key exist.
>
> **Follow-up:** *What is encryption context?* — Authenticated, non-secret data that must match on decrypt and appears in audit logs.

> [!question]- 40. What actually happens when a KMS master key is rotated?
> With AWS KMS automatic rotation, the key ID and ARN stay the same and KMS creates new key material. New encrypt operations use the new material. Old material is retained, and `Decrypt` picks the right one from metadata in the ciphertext.
>
> Nothing is re-encrypted: not your bulk data and not your existing wrapped data keys. They remain under the old material until you explicitly re-wrap them:
>
> ```bash
> aws kms re-encrypt --ciphertext-blob fileb://data-key.enc --destination-key-id alias/app --query CiphertextBlob --output text
> ```
>
> Re-wrapping touches only the small data keys, so it is cheap compared with re-encrypting data.
>
> The important consequence: rotation is not remediation for a compromise. If a plaintext data key leaked, you must generate a new data key and re-encrypt the data. If someone had `Decrypt` permission, fix the permission, since it applies to all versions.
>
> Automatic rotation is off by default for customer managed keys; the default period is one year and is configurable.
>
> **Follow-up:** *When would you need a new key rather than rotation?* — Changing region, key type or ownership, or retiring a key; then you must re-wrap before deleting the old one.

## Scenario

> [!question]- 41. A CI ServiceAccount meant for one namespace turns out to read Secrets everywhere. Walk through it.
> **Confirm** without reading any secret:
>
> ```bash
> kubectl auth can-i get secrets --as=system:serviceaccount:billing:ci-deployer -n payments
> ```
>
> **Find the grant:** list bindings for the subject and its groups. A typical cause is a correctly written ClusterRole bound with a ClusterRoleBinding where a RoleBinding was intended.
>
> **Fix:** create a RoleBinding in `billing` referencing the same ClusterRole, then delete the ClusterRoleBinding. Creating first avoids an outage of the pipeline. A RoleBinding is a different kind, so both can coexist.
>
> **Verify:** `can-i` returns `no` for `payments` and `yes` for `billing`.
>
> **Assess exposure:** check API audit logs for `get`/`list`/`watch` on secrets by this account in other namespaces, and check where its token is stored and who can run jobs with it. If there is unexpected use, treat it as an incident. If you cannot rule out use (no audit logs), rotate the exposed secrets.
>
> **Prevent:** manage RBAC in Git with review, add a policy that restricts who may be bound by ClusterRoleBindings, and run periodic binding audits. Also ask whether CI needs Secret access at all.

> [!question]- 42. A container in production is making connections to an unknown external IP. What do you do?
> Declare a security incident, and do not delete or restart the pod: that destroys memory, processes and connections.
>
> 1. **Triage:** is the destination really unexpected? Check DNS, deploy history and known dependencies.
> 2. **Contain quietly:** deny its egress. NetworkPolicies are additive, so adding a deny policy does not override existing allows; you must also remove the labels that match those allow policies. Removing the Deployment's selector labels takes the pod out of the ReplicaSet and Service, so a clean replacement starts while this one stays. Confirm the CNI enforces policy and cuts established connections.
> 3. **Preserve volatile state first:** processes, sockets, open files, then memory if possible (node-level tooling or kubelet checkpoint). Then filesystem and node disk snapshot, and logs. Hash and record everything.
> 4. **Scope:** flow logs for other internal peers, cloud audit logs for the pod's identity, Kubernetes audit logs for exec or config changes, image digest versus what CI built.
> 5. **Eradicate:** rebuild from a known-good source, fix the entry point, rotate every credential the pod could reach, remove persistence.
> 6. **Review:** timeline, detection gaps, egress default-deny.
>
> Loop in the security team and, if data may be involved, legal and compliance early.
>
> **Follow-up:** *Distroless pod?* — Use node-level tools or an ephemeral debug container, noting that this itself alters the environment.

> [!question]- 43. Why is security incident response different from an availability incident, and what evidence do you collect first?
> In an outage, waiting costs uptime, so you mitigate fast: roll back, restart, fail over. In a compromise those same actions can destroy the evidence of what the attacker did, what they took and where else they are.
>
> Collect in order of volatility:
>
> 1. Running processes, network connections, open files.
> 2. Memory image.
> 3. Disk or volume snapshot.
> 4. Logs, which may be less urgent if already shipped centrally, but check their retention.
>
> ```bash
> aws ec2 create-snapshot --volume-id <id> --description "forensic INC-123"
> docker commit <container> forensic/inc-123
> docker inspect <container> > inc-123-inspect.json
> ```
>
> Note the limits: a disk snapshot has no memory, and `docker commit` captures the writable filesystem only, not memory or mounted volumes, and pauses the container by default. With containerd use `ctr` or node-level export.
>
> This does not mean letting damage continue: contain while preserving. If data is actively leaving, stopping it wins, and you record that decision.
>
> **Follow-up:** *Who decides?* — The incident commander with the security lead; the runbook should have an explicit "do not restart" branch.

> [!question]- 44. You found one compromised credential. Do you revoke it immediately?
> It depends on whether it is being actively abused and how well you understand the scope.
>
> - **Containment** limits damage: isolate a host, restrict a role, block egress.
> - **Eradication** removes the attacker everywhere: accounts, keys, backdoors, persistence.
>
> Acting visibly on a partial picture can leave a second foothold untouched and warn the attacker, who may then speed up exfiltration, destroy logs or switch to dormant access. So I would quickly check the credential's audit trail: what it did, from where, what it created (new users, keys, roles, functions, cron jobs).
>
> But this must be time-boxed. If there is ongoing data theft, destructive activity, or the key is public, revoke now. Harm outweighs stealth.
>
> When revoking, remember that sessions already issued from a key or role can outlive it: deny sessions issued before now, and remove everything the attacker created. Do it in one coordinated step where possible.
>
> **Follow-up:** *What do you record?* — Timestamps, actions, who decided and why, for the postmortem and any external reporting.

> [!question]- 45. What is chain of custody, and when does it matter?
> It is a documented, unbroken record of evidence: when it was collected, by whom, with which tool or command, its hash, where it was stored, and every later access or transfer.
>
> ```bash
> sha256sum memory.raw disk.img > evidence.sha256
> ```
>
> It matters when an incident may lead to prosecution, litigation, regulatory reporting or an external audit, because evidence you cannot account for can be challenged.
>
> The practical problem is that in the first hour you often do not know which kind of incident it is. A routine compromise can turn out to involve personal data. Custody cannot be reconstructed afterwards, so I apply a lightweight baseline to any suspected compromise: timestamps in UTC, hashes, restricted write-once storage and an access log.
>
> Check clock synchronization too, or timelines across hosts will not line up.
>
> Whether there are legal or notification obligations is for legal and compliance to determine; engineers should escalate early and preserve evidence, not decide that question.
>
> **Follow-up:** *Where should evidence go?* — A separate account or system the compromised environment cannot modify.

> [!question]- 46. You are asked to investigate an incident and the logs are not there. How should you have prepared?
> Forensic readiness has to be decided before the incident.
>
> | Source | Answers |
> |---|---|
> | Cloud API audit logs | Which identity changed what, from where |
> | Kubernetes audit logs | API requests, exec, RBAC changes |
> | Process/runtime events (auditd, eBPF tools like Falco) | What executed, including short-lived processes |
> | Network flow logs | Who talked to whom, how much |
> | Application and auth logs | User actions, logins |
>
> Common gaps: cloud event history kept only for a limited period (CloudTrail's built-in history is 90 days of management events) with no durable trail; data access events not enabled; control plane audit logging off; flow logs disabled; logs only on an ephemeral node.
>
> Ship logs to a central store in a separate account with immutability (object lock), restrict deletion, set retention by risk and legal requirement, and alert when a source goes silent or logging is disabled.
>
> During the current incident: preserve whatever still exists, look for indirect sources (load balancer logs, DNS logs, billing), and state clearly what cannot be determined.
>
> **Follow-up:** *How do you test readiness?* — Run exercises that require answering concrete questions from the logs.

> [!question]- 47. Threat-model an internal admin API that lets support staff suspend customer accounts. It is VPN-only, uses SSO JWTs, and writes to the production database.
> Draw the flow: engineer's browser → (boundary 1) admin API → (boundary 2) shared customer database. Then walk STRIDE at the boundaries.
>
> - **Spoofing:** is the JWT fully validated: signature, allowed algorithm, expiry, issuer and **audience**? If `aud` is not checked, a token issued for any other internal tool is accepted.
> - **Elevation of privilege:** is there a role check? A valid employee token is not permission to suspend accounts.
> - **Tampering:** is the API's database user limited to the needed columns, with parameterized queries?
> - **Repudiation:** is there an append-only audit record of actor, account, old and new state, time and reason?
> - **Information disclosure:** does lookup return more personal or payment data than the task needs?
> - **Denial of service:** no rate limit on a tool sharing the customer database means one looping script can hurt production.
>
> Output: prioritized fixes. Audience and role checks first, then audit logging, field minimization, limits, and possibly approval for bulk actions.
>
> The lesson: "do we have authentication? yes" passes a checklist while the audience gap stays. VPN reachability is not authorization.

> [!question]- 48. How do you keep a threat model from going stale?
> Make it a living document tied to change, with explicit triggers, because "update it when the architecture changes" relies on someone noticing that a change is significant.
>
> Triggers that require a threat model update in the design or merge request:
>
> - a new externally reachable endpoint;
> - a new or moved trust boundary;
> - a new data store or new class of sensitive data;
> - a new third-party integration;
> - changes to authentication or authorization;
> - an internal service becoming public.
>
> Enforce what can be detected: CI flags changes to ingress, IAM, network policy or public DNS and requires a security reviewer. Keep the diagram next to the code so it is reviewed in the same diff, and update only the affected part.
>
> Also revisit after incidents and pentest findings: ask why the model missed it.
>
> Trade-off: a heavy process gets skipped. A short checklist in the design template for most changes, and a full session for high-risk ones, works better than a mandatory workshop for everything.
>
> **Follow-up:** *Who attends?* — The people who build and run the system, with security facilitating; they know the real data flows.

> [!question]- 49. A customer reports that saving a filter containing `OR` returns 403. How do you diagnose and fix it?
> Suspect the WAF when the app has no log of the request and the 403 page is generic.
>
> 1. Reproduce and get timestamp, path, client IP and request ID.
> 2. Search WAF logs for the block: matched rule ID and field. On AWS, use full WAF logs; sampled requests only cover recent hours.
> 3. Confirm the application handles that field safely (parameterized queries, parsed grammar). Verify, do not assume.
> 4. Add a narrow exclusion: that rule, that field, that endpoint.
>
> ```
> SecRule REQUEST_URI "@beginsWith /api/v2/reports/filters" \
>   "id:1000,phase:1,pass,nolog,ctl:ruleRemoveTargetById=942100;ARGS:json.expression"
> ```
>
> Place it before the CRS rules. Managed cloud WAFs use different mechanics, such as setting the rule to count and re-blocking by label except for that path.
>
> 5. Test that the legitimate request passes and the same payload elsewhere is still blocked.
>
> Do not disable the SQLi category. Repeated "just turn it off" decisions under pressure hollow out the WAF.
>
> Prevention: run new rules in detection or count mode first, keep exclusions in Git with a reason and owner, and return a request ID on block pages.

> [!question]- 50. "We have a WAF at the CDN." An attack reached the application anyway. What do you check?
> First, the actual path of the malicious request, from origin and load balancer logs compared with CDN logs.
>
> - **Bypass:** is the origin reachable directly by IP or an old DNS record? Are there other hostnames, ports or load balancers? Internal calls never cross the CDN.
> - **Mode:** is the rule blocking, or only counting/logging?
> - **Scope:** is the WAF attached to this distribution and route? Is there an exclusion?
> - **Coverage:** is it an encoding or technique the signatures miss, a body larger than the inspection limit, or a protocol such as WebSocket messages that is not inspected?
> - **Type of attack:** credential stuffing or broken authorization has no malicious payload at all.
>
> Fixes: restrict the origin to accept only the CDN (private origin, origin IP allowlist plus a secret header or mTLS), add rate limiting and bot controls, tune rules, and above all fix the vulnerability in the application.
>
> Placement trade-offs: edge WAF stops traffic earliest; load balancer WAF is closer to the origin; a per-service proxy allows tailored rules at more operational cost.
>
> **Follow-up:** *Is an IP allowlist of the CDN enough?* — Not on a shared CDN: another customer's distribution uses the same ranges, so authenticate your own.

> [!question]- 51. A critical CVE is announced in a widely used library. What do you do in the first day?
> 1. **Understand it:** affected versions, preconditions, whether exploitation is observed, available fix or workaround.
> 2. **Find it:** query stored SBOMs against what is deployed; scan images and hosts where SBOMs are missing. Consider shaded or vendored copies that scanners may miss.
> 3. **Prioritize:** internet-facing services processing attacker-controlled input first, then those holding sensitive data.
> 4. **Mitigate:** configuration switch, WAF virtual patch, egress restriction, or disabling the feature.
> 5. **Patch:** update the dependency or base image, rebuild, deploy by digest, verify the running version.
> 6. **Hunt:** check logs for exploitation attempts from before the disclosure. Patching does not evict an attacker already inside; if you find signs, switch to incident response.
> 7. **Communicate:** one owner, a status list, regular updates, and documented exceptions with expiry.
>
> Afterwards, measure time to identify and time to remediate, and fix what slowed you down: missing inventory, unowned services or manual rebuilds.
>
> **Follow-up:** *No fix yet?* — Reduce exposure and add detection; record the accepted risk and watch for the release.

> [!question]- 52. A cloud access key was pushed to a public repository ten minutes ago. What now?
> Assume it has already been harvested; automated scanners find public keys within minutes.
>
> 1. **Deactivate the key immediately.** Deactivate rather than delete at first, so you keep the reference for investigation.
> 2. **Revoke derived sessions:** temporary credentials obtained with it may still work. Deny sessions issued before now for affected roles and users.
> 3. **Investigate:** audit logs for that key and anything it created, across all regions: users, keys, roles, trust policies, compute, functions, storage policies, snapshots shared externally.
> 4. **Eradicate** what was created, and check billing for unexpected resources.
> 5. **Restore service** using a new credential, preferably a role or workload federation instead of another static key.
> 6. **Notify** security, and legal or compliance if data may have been accessed.
> 7. Clean the repository history afterwards.
>
> Prevention: no long-lived keys, push protection and secret scanning, organization-level guardrails restricting regions and dangerous actions, and alerts on anomalous credential use.
>
> **Follow-up:** *The logs show no use. Done?* — Check that logging covered all regions and data events, and allow for delivery delay before concluding.
