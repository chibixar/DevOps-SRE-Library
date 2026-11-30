# Deep Dive: Case Study — File Storage & Sync Service

A fully worked case study for a file storage/sync service (a simplified Dropbox/Google Drive). The genuinely hard problem here is efficient delta sync via chunking, and the deduplication/storage-savings this chunking structure enables as a side effect.

---

## Step 1: Clarify Requirements

**Functional**:
- A user uploads files/folders; files sync across all of that user's devices.
- A user can share a file/folder with another user.
- Edits made on one device propagate to others.
- **Explicitly out of scope** — real-time collaborative co-editing within a single open document (a much harder, different problem — operational transforms/CRDTs — distinct from file-level sync) and full version-history UI (mentioned as an extension, not designed here).

**Non-functional**:
- **Large files (multi-GB) handled efficiently** — re-uploading an entire multi-GB file after a tiny edit is unacceptable both for user bandwidth and server storage cost.
- **Intermittent connectivity tolerated** — a laptop going offline mid-sync should resume, not restart.
- **No silent data loss** — conflicting edits made offline on two devices must be resolved without silently losing data.

---

## Step 2: Estimate Scale

```
Assume: 50 million active users, average 15 GB of stored data per user
Total stored data (before any deduplication) = 50,000,000 * 15 GB = 750,000,000 GB
                                              = 750 PB

Assume average file size 2 MB, but a meaningful fraction of total storage is
concentrated in large files (videos, archives, VM images) -- a small fraction
of file COUNT but a large fraction of total BYTES, the same "numbers reveal
what dominates" lesson as the back-of-envelope-estimation deep-dive's storage
worked example.

Sync events: assume each user makes an average of 20 file changes/day
(edits, new files, deletions) -> 50,000,000 * 20 = 1,000,000,000 sync
events/day -> ≈ 11,600 sync events/second average
```

**Why 750 PB of raw storage immediately drives the chunking/dedup design, not merely motivates it as a nice-to-have**: at this scale, even a modest deduplication ratio translates into enormous absolute savings (worked out concretely below) — this is precisely the kind of number that should redirect design effort toward the storage-efficiency mechanism rather than treating it as a secondary optimization layered on afterward.

---

## Step 3: High-Level Design

```
Client <--sync protocol--> Metadata Service <--records chunk manifests-->  Metadata DB
    |                                                                          |
    | (chunk upload/download, content-addressed)                              |
    v                                                                          v
Blob Storage (object store, keyed by chunk hash)  <--------------------  referenced by
                                                                          file manifests
```

**Why metadata and blob storage are deliberately separate services, not one combined store**:

| Service | Workload shape | Fitting store |
|---|---|---|
| Metadata | Small, frequent, latency-sensitive reads/writes — "what chunks make up this file version," "what's the folder structure," "who has access" | Relational/document database — suits its query patterns (joins across file/folder/permission records) |
| Blob storage | Large, infrequent, throughput-sensitive reads/writes of opaque binary chunk data | Commodity object store (S3-style) — cheap, durable, massively scalable binary storage, no need for query capability over the blob content itself |

**Gotcha:** forcing both through one storage system means over-provisioning one dimension to satisfy the other's requirements.

---

## Step 4: Data Model

```
File:  { file_id, owner_id, current_version_id, name, folder_id }
FileVersion: { version_id, file_id, chunk_list[] (ordered list of chunk_hashes),
               created_at, device_id (which device produced this version) }
Chunk: { chunk_hash (PK), size, reference_count }  -- stored in Metadata DB
ChunkBlob: stored in Blob Storage, keyed by chunk_hash directly (content-addressable)
```

Access pattern: "sync client needs to know what changed since it last synced" — resolved in two steps:
1. Compare the client's last-known `version_id` against the file's `current_version_id`.
2. Diff the two versions' `chunk_list[]` arrays to determine exactly which chunks are new (need downloading) versus already present locally (reused unchanged).

> **Key insight:** this diff-by-chunk-list comparison is the entire mechanism that makes delta sync possible — which is why the data model stores an explicit, ordered chunk list per version rather than just a single opaque "file blob" per version.

---

## Step 5: Deep Dive — Chunking for Delta Sync

### Why fixed-size chunking has a critical flaw

```
Naive approach: split every file into fixed-size chunks (e.g. exactly 4MB each),
hash each chunk.

Flaw -- the "insertion shifts everything" problem:
Original file, 4MB chunks: [Chunk1][Chunk2][Chunk3][Chunk4]
User inserts 10 bytes at the very START of the file.
New file, 4MB chunks:      [Chunk1'][Chunk2'][Chunk3'][Chunk4'][Chunk5']

EVERY chunk's byte boundaries shifted by 10 bytes -- every single chunk hash
is now different, even though 99.9999% of the actual file content is
byte-for-byte identical to before. Fixed-size chunking would require
re-uploading the ENTIRE file for even a single-byte insertion anywhere
before the end, completely defeating the purpose of chunking for delta sync.
```

### Content-defined chunking: the actual fix

```
Instead of fixed byte offsets, chunk boundaries are determined by the CONTENT
itself, using a rolling hash (e.g. a Rabin fingerprint) evaluated over a sliding
window as the file is scanned byte-by-byte -- a boundary is placed wherever the
rolling hash's value matches a specific pattern (e.g. "last 13 bits are all zero"),
which happens, on average, once every ~8KB for a well-tuned pattern probability,
but at a position determined by local content, NOT by a fixed byte count from
the file start.

Effect of the same insertion with content-defined chunking:
Original: [ChunkA][ChunkB][ChunkC][ChunkD]
After inserting 10 bytes near the start: [ChunkA'][ChunkB][ChunkC][ChunkD]
                                           ^^^^^^^ only the chunk CONTAINING
                                           the insertion point changes --
                                           every chunk boundary AFTER the
                                           insertion realigns with the original
                                           content, since boundaries are
                                           content-determined, not offset-determined
```

**Why this is the single mechanism that makes efficient delta sync possible at all**:
- **Bounded blast radius** — content-defined chunking bounds a small edit to roughly one or two chunks (the one(s) actually touched, plus possibly a boundary chunk immediately adjacent), regardless of where in the file the edit occurs or how the edit shifts subsequent byte offsets.
- **Qualitatively different** — fixed-size chunking provides no such guarantee.
- **Direct analogy** — consistent hashing (see `17-system-design/deep-dives/consistent-hashing-sharding.deep-dive.md`) bounds the "blast radius" of adding one shard to roughly `1/N` of the keyspace rather than reshuffling everything.

> **Key insight:** both techniques share the same underlying principle — make a small input change cause a correspondingly small, localized output change, not a cascading one.

### Content-addressable storage and the deduplication it enables for free

Because each chunk is stored keyed by its own content hash (not by any file-specific identifier), two completely unrelated files — or the same file stored by two different users — that happen to share an identical chunk of bytes are automatically stored only **once** in Blob Storage; both files' `chunk_list[]` manifests simply reference the same `chunk_hash`.

```
User A uploads File X, producing chunks: [h1, h2, h3, h4]
User B uploads File Y, a slightly different version of a similar large document,
producing chunks: [h1, h2, h5, h4]  -- h1, h2, h4 are IDENTICAL to User A's chunks
                                        (same underlying content in those regions),
                                        only h5 differs (the edited region)

Blob Storage physically stores: h1, h2, h3, h4, h5 -- exactly 5 unique chunks,
NOT 8 (4 for A + 4 for B), because h1/h2/h4 are stored once and referenced
by BOTH users' file manifests via reference_count.
```

**Gotcha — this cross-user deduplication is a genuine privacy/security consideration, not just a storage optimization detail**:
- **The signal** — content-addressable dedup across different users' data means the storage layer can, in principle, detect that two different users possess byte-identical content; systems implementing this must be deliberate about what that similarity signal is allowed to leak.
- **Convergent encryption** — chunks are encrypted using a key derived from the chunk's own plaintext hash; this preserves dedup-ability while still encrypting content at rest.
- **"Confirmation of file" attack** — convergent encryption is itself vulnerable: an attacker who already knows a candidate plaintext can check whether that exact content exists elsewhere in the system by deriving the same chunk hash and checking for its presence.
- **Decision** — this trade-off should be an explicit, disclosed design decision, not an incidental side effect assumed to be automatically fine.

---

## Worked Numeric Example: Deduplication Savings for Similar Large Files

```
Scenario: a company's 10,000 employees each save a local copy of the same
500 MB onboarding bundle (installers, videos, documents) to their company
storage account, with ~50 employees each adding about 10 MB of their own notes
and screenshots to their copy, without re-encoding any of the original files.

WITHOUT deduplication:
10,000 copies * 500 MB = 5,000,000 MB = 5,000 GB = 5 TB stored

WITH content-defined chunking + content-addressable dedup:
- The 9,950 byte-identical, unedited copies: after the FIRST upload, every
  subsequent identical copy's chunks ALL already exist in Blob Storage --
  each of these 9,950 uploads costs effectively ZERO additional blob storage
  (just a new manifest record referencing the same existing chunk_hashes).
- The 50 edited copies: each adds ~10 MB (2% of 500 MB) and leaves the
  original bytes untouched, so only the added material produces new chunks:
  ~10 MB of genuinely NEW, unique chunk data per edited copy. (Re-encoding a
  video, e.g. to trim it or burn in an overlay, would rewrite nearly all of its
  bytes, and deduplication would then save almost nothing for that file.)

Total actual storage:
  1 * 500 MB (the first/base copy, all chunks)
  + 50 * 10 MB (new chunks unique to each edited copy)
  = 500 MB + 500 MB = 1,000 MB = 1 GB

Savings: 5 TB reduced to ~1 GB -- roughly a 5,000:1 reduction for this
specific scenario (an intentionally extreme illustrative case -- many
real-world files share far less content -- but it demonstrates the mechanism's
ceiling when files genuinely are near-duplicates, which is common for
company-wide shared documents, software build artifacts, and VM/container images).
```

**Why this worked example's assumptions matter and should be stated explicitly when presenting it**:
- **Load-bearing premise** — the dramatic ratio depends entirely on many users storing *highly similar* large files.
- **Counter-case** — a dataset of genuinely unrelated files (unique photos, personal documents) would show close to zero deduplication benefit from cross-user chunk sharing, since there's no actual byte-level content overlap to exploit.
- **Honesty rule** — presenting this kind of estimate without naming its load-bearing assumption (high content similarity across stored files) would overstate the general-case benefit — the same estimation-honesty principle covered in `17-system-design/deep-dives/estimation-pitfalls-and-sanity-checks.deep-dive.md`.

---

## Step 5 (continued) — Conflict Resolution for Concurrent Edits

```
Scenario: User edits File X on Laptop while offline; separately edits the SAME
file on Phone while also offline; both devices come back online and attempt
to sync their respective changes.

Metadata service detects the conflict: both devices' sync requests reference
the SAME prior version_id as their base, but each proposes a DIFFERENT new
version built from it -- this is a classic concurrent-write-on-same-base
conflict, not resolvable by simply taking "whichever arrived at the server first"
without data loss, since that would silently discard the other device's changes.

Resolution approaches:
1. Last-write-wins (by timestamp): simplest, but silently loses the losing
   device's changes entirely -- acceptable only for low-stakes data, risky
   as a default for user file content.
2. Keep-both (conflict copy): the server accepts the first-arriving version
   as canonical, and creates the second device's conflicting version as a
   SEPARATE file (e.g. "File X (conflicted copy from Phone, 2026-11-20).docx"),
   preserving BOTH versions' content without attempting automatic merge --
   the common, safer default for general-purpose file sync services, since
   it never silently discards user data, at the cost of requiring the user
   to manually reconcile the conflict afterward.
3. Content-aware merge: for specific, well-understood file formats (e.g.
   structured text), attempt an automatic three-way merge (common base +
   two divergent versions) -- powerful when applicable, but requires
   format-specific merge logic and still needs a fallback to option 2 for
   genuinely irreconcilable overlapping edits.
```

**Why keep-both is the correct general-purpose default despite being less "elegant" than attempting automatic merge**:
- A file sync service handles arbitrary, opaque binary content (photos, videos, proprietary document formats) for which a generically correct automatic merge is often simply impossible to implement safely.
- Defaulting to "never silently lose data, surface the conflict explicitly to the user" is the conservative, trust-preserving choice for a general-purpose system.
- Content-aware automatic merge is reserved as an enhancement layered on top for specific, well-understood formats where it's actually safe to implement, rather than as the universal default mechanism.

---

## Step 6: Trade-offs & Bottlenecks

- **What we traded away**: real-time collaborative editing within a single open document.
  - The chunk-and-sync model operates at the granularity of "a device finishes an edit session and syncs," not "every keystroke is instantly visible to other viewers."
  - That is a fundamentally different, much harder problem (requiring operational transforms or CRDTs), explicitly out of scope per Step 1.
- **Bottleneck at extreme scale**: the Metadata Service's chunk-list diffing (comparing two versions' chunk arrays to determine what changed) becomes expensive for files with enormous chunk counts — a multi-GB file at ~8KB average chunk size has hundreds of thousands of chunks.
  - Production systems typically add a secondary, coarser-grained "block-level" index (grouping contiguous chunks) specifically to bound the diff computation's cost for very large files, rather than always diffing at the finest chunk granularity.
- **Single point of failure consideration**: the Metadata Service's database is the authoritative source of "which version is current."
  - Its availability directly bounds sync availability — Blob Storage being available but the Metadata Service being down still blocks clients from knowing what to sync.
  - That makes it, not the comparatively simpler and more horizontally scalable Blob Storage layer, the component deserving the most operational scrutiny (replication strategy, backup/restore per `12-databases-storage`'s coverage) in a production deployment of this design.
