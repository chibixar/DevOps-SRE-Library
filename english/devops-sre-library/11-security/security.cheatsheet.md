# Security — Cheatsheet

## Defense in Depth Layers

| Layer | Examples |
|---|---|
| Network | VPC/subnet isolation, security groups, NACLs |
| Identity | IAM, RBAC |
| Encryption | In transit (TLS), at rest (KMS/disk) |
| Runtime | Container isolation, least-privilege execution |
| Monitoring | Audit logs, intrusion detection |

## Secrets Management Options

| Approach | Characteristic |
|---|---|
| Env vars (hardcoded) | Weakest — leaks via logs/process listings |
| Secrets manager (Vault, AWS SM) | Centralized, audited, rotatable |
| KMS envelope encryption | Data key + master key layering |
| HSM | Highest assurance, keys never leave boundary |

## Supply Chain Attack Patterns

| Pattern | Mechanism |
|---|---|
| Dependency confusion | Malicious public package shadows internal package name |
| Typosquatting | Malicious package name similar to popular legit one |
| Compromised maintainer | Legit package, legit name, malicious update |

## SBOM Formats

| Format | Origin |
|---|---|
| SPDX | License compliance tracking |
| CycloneDX | Security use cases |

## Signing vs Scanning

| | Signing | Scanning |
|---|---|---|
| Proves | Provenance/integrity (came from X, untampered) | Known vulnerabilities present |
| Does NOT prove | Safety/absence of vulnerabilities | Authenticity/origin |

## Scanning Stages

| Stage | Timing |
|---|---|
| Pre-commit/IDE | Before code leaves machine |
| CI pipeline | Every build/MR |
| Registry/admission | Deploy-time gate |
| Runtime | Continuous, post-deployment |

## Encryption: In Transit vs At Rest

| | In transit | At rest |
|---|---|---|
| Protects against | Eavesdropping, MITM | Physical theft, unauthorized storage access |
| Mechanism | TLS | Disk/DB/KMS encryption |

## Compliance Frameworks

| Framework | Focus |
|---|---|
| SOC 2 | Trust criteria, common for B2B SaaS |
| ISO 27001 | ISMS standard |
| PCI-DSS | Payment card data |
| HIPAA | US healthcare data |
| GDPR | EU data protection |

## Commands Quick Reference

| Command | Purpose |
|---|---|
| `syft <image> -o cyclonedx-json` | Generate SBOM |
| `grype sbom:<file>` | Scan SBOM for vulnerabilities |
| `cosign sign/verify` | Artifact signing (keyless via OIDC+Rekor) |
| `trivy image <img>` | Container CVE scan |
| `checkov -d <dir>` | IaC misconfiguration scan |

## Gotchas (one-liners)

- "Behind a firewall" ≠ secure — perimeter-only security fails once an attacker is inside.
- Secrets in an intermediate Docker layer remain recoverable even if removed later.
- Committed secrets require ROTATION, not just deletion — Git history (and clones) retain them.
- Least privilege erodes over time without periodic access review — privilege creep is real.
- SBOM generated once goes stale the moment a new CVE drops for an existing component.
- Build-time-only scanning misses vulnerabilities disclosed AFTER deployment.
- Signing proves origin, not safety — scanning and signing are complementary, not substitutes.
- "Encrypted at rest" with overly broad key access provides minimal real protection.
- Compliance certification ≠ actual security — different, only partially overlapping goals.
