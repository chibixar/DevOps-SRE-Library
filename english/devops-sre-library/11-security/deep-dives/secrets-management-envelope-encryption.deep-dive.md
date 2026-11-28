# Deep Dive: Secrets Management & Envelope Encryption

---

## Why Encrypt Data Directly With a KMS Key Doesn't Scale

A naive approach to using a cloud KMS (Key Management Service) would encrypt application data directly with a KMS-managed key via a `kms:Encrypt` API call — unsuitable for anything beyond small, infrequent payloads:

| Constraint | Effect |
|---|---|
| Payload size limit | AWS KMS, for instance, limits direct `Encrypt` calls to 4KB |
| Network round-trip per operation | Every encryption/decryption hits the API — a meaningful latency and API rate-limit concern for high-throughput workloads |
| Coupling of data volume to API volume | KMS API calls are billed per-request, so data volume drives KMS call volume and therefore cost |

---

## The Envelope Encryption Pattern

Envelope encryption introduces an intermediate layer:
- **Data key** — a symmetric key, generated fresh, often per-object or per-session; encrypts the actual data **locally**, using fast, unlimited-size, no-network-round-trip symmetric encryption (AES-GCM, typically).
- **Master key** — the actual KMS-managed key, which never leaves KMS's boundary in plaintext form; encrypts only the comparatively tiny data key, not the bulk data.

```
1. Request a data key from KMS:
   kms:GenerateDataKey --> returns BOTH a plaintext data key AND that same key encrypted under the master key

2. Use the PLAINTEXT data key to encrypt the actual bulk data locally (AES-GCM, in application memory)

3. Discard the plaintext data key from memory immediately after use

4. Store: the ENCRYPTED data (from step 2) + the ENCRYPTED data key (from step 1) together
   -- the plaintext data key is NEVER stored anywhere, only ever held transiently in memory

5. To decrypt later:
   kms:Decrypt(encrypted data key) --> KMS returns the plaintext data key
   Use the plaintext data key to decrypt the actual bulk data locally
```

```bash
aws kms generate-data-key --key-id alias/my-master-key --key-spec AES_256
# Returns: { "CiphertextBlob": "<encrypted data key, base64>", "Plaintext": "<plaintext data key, base64>" }
```

**Why this is strictly better than direct KMS encryption of bulk data:**
- The expensive, network-bound, size-limited KMS operation (`GenerateDataKey`/`Decrypt`) happens exactly **once per data key** — not once per byte or once per encryption operation on the bulk payload.
- Encrypting a 10GB file requires exactly one KMS API call (to generate the data key).
- The 10GB of AES-GCM encryption happens entirely locally at memory/CPU speed, with no size limit and no additional network round trips.

**Gotcha:** the plaintext data key must only ever live transiently in memory — storing it next to the ciphertext collapses the whole scheme to unencrypted-with-extra-steps.

---

## Master Key Rotation Without Re-Encrypting Data

A critical practical benefit of this layered structure: rotating the **master key** does not require re-encrypting the actual bulk data. AWS KMS automatic rotation does not re-wrap existing data keys either; re-wrapping is a separate, explicit step (`ReEncrypt`) that touches only the small data keys:

```
Before rotation: encrypted_data_key = Encrypt(plaintext_data_key, key_material_v1)
After rotation:  unchanged -- still decrypts with v1 material, which KMS retains
After ReEncrypt: encrypted_data_key = Encrypt(plaintext_data_key, key_material_v2)
                 (the bulk encrypted_data is UNCHANGED at every step: same data key,
                  which ReEncrypt only re-wraps)
```

- **Transparent decrypt** — most cloud KMS implementations let `kms:Decrypt` decrypt a ciphertext encrypted under any still-valid prior key version without the caller tracking which version was used; the KMS service maintains the mapping.
- **Why rotation is cheap** — master key "rotation" (in the AWS KMS automatic annual rotation sense) is low-risk despite needing to decrypt data encrypted years earlier under an older version: neither the bulk data nor the existing wrapped data keys are touched; only new encryptions use the new key material.
- **Old material retained** — old key material is kept (not discarded) specifically to keep old ciphertexts decryptable.

---

## Key Hierarchies in Practice: A Worked Multi-Tenant Example

A multi-tenant SaaS system wanting per-tenant encryption isolation (so that a key compromise or an access-control bug affecting one tenant's data cannot expose another tenant's data) can extend envelope encryption into a deeper hierarchy:

```
Master Key (KMS, one per environment/region, rarely touched directly)
  └── Tenant Key (one data key per tenant, generated via GenerateDataKey, wrapped by Master Key)
        └── Object Key (one data key per object/record, generated fresh, wrapped by that tenant's Tenant Key)
              └── Actual encrypted data
```

| Compromised key | Exposure |
|---|---|
| Single Object Key | Only that one object |
| Tenant Key (if ever extracted in plaintext — well-designed systems avoid this by keeping it in memory only transiently, like the data key above) | That one tenant's data, not others' |
| Master Key (protected by KMS's own strong access controls, never leaves KMS's boundary in plaintext) | Everything — but only with access to every tenant's and object's wrapped keys too; the master key alone, without the wrapped data keys, decrypts nothing |

**Why this matters for blast-radius reasoning in a security review:**
- Articulating "a compromise of component X exposes exactly what, and nothing more" for each layer is a concrete demonstration of defense-in-depth applied to cryptographic key management, not just an abstract principle.
- Interviewers probing security depth frequently ask for exactly this kind of blast-radius walkthrough.

---

## Dynamic Secrets: HashiCorp Vault's Alternative Model

Rather than encrypting and storing static secret values (even well-encrypted), Vault's dynamic secrets model generates **short-lived, unique credentials on demand**, per request, that are automatically revoked after a configured TTL:

```bash
vault read database/creds/my-role
# Returns a freshly-generated database username/password, valid for a limited TTL,
# with Vault having ALREADY created this specific user in the actual database via a
# plugin that executes the real CREATE USER statement against the database itself
```

**Why this is a fundamentally different (and in many ways stronger) security model than encrypted static secrets:**

| | Leaked dynamic secret | Leaked static secret |
|---|---|---|
| Exposure window | Bounded, short — expires and is revoked automatically, often within minutes to hours | Valid indefinitely, even if it was "securely" stored encrypted-at-rest before the leak |
| Ends when | TTL expires | Someone notices the leak and manually rotates it |
| Security model | "Make any individual leaked secret matter very little — it's about to expire and was narrowly scoped" | "Protect the stored secret value extremely well" |

> **Key insight:** a materially different risk posture — particularly valuable for database credentials and cloud API credentials, where the backend system supports the on-demand credential creation/revocation the dynamic secrets model requires.

```hcl
# Vault database secrets engine role configuration
resource "vault_database_secret_backend_role" "my_role" {
  name    = "my-role"
  backend = vault_database_secret_backend_connection.postgres.backend
  db_name = "postgres"
  creation_statements = [
    "CREATE ROLE \"{{name}}\" WITH LOGIN PASSWORD '{{password}}' VALID UNTIL '{{expiration}}';",
    "GRANT SELECT ON ALL TABLES IN SCHEMA public TO \"{{name}}\";"
  ]
  default_ttl = 3600
  max_ttl     = 86400
}
```

---

## Secret Zero: The Bootstrapping Problem

Every secrets management system has a "secret zero" problem — something must authenticate the application to the secrets manager itself in the first place, and that initial credential can't itself be fetched from the secrets manager (circular dependency). Common solutions:

- **Platform-native identity federation**: AWS IRSA/EKS Pod Identity (see `03-cloud-aws`), GCP Workload Identity — the cloud platform's own identity primitive (which the workload already has by virtue of running in that environment) is used to authenticate to the secrets manager, with no separate "secret zero" credential needing to be distributed at all.
- **Vault's Kubernetes auth method**: a pod's own Kubernetes ServiceAccount token (automatically mounted by Kubernetes into every pod, requiring no separate secret distribution) is presented to Vault, which verifies it against the Kubernetes API and issues a Vault token in return — bootstrapping trust from an identity the platform already provides rather than a manually-distributed static credential.
- **TPM/hardware-based attestation**: for non-cloud/bare-metal scenarios, hardware-rooted attestation (proving "this is genuinely the expected physical/virtual machine") can serve as the bootstrapping trust anchor.

**Why platform-native federation is preferred wherever available:**
- It eliminates the secret-zero problem entirely rather than just making it "more secure" — there's no credential to leak, rotate, or distribute at all.
- Trust is rooted in something the platform already guarantees (this pod's ServiceAccount identity, this EC2 instance's IAM instance profile) rather than a secret value that could itself be exfiltrated.
- This is precisely the reasoning behind IRSA/Workload Identity's design, and why they're broadly recommended over static long-lived service credentials wherever the platform supports it.
