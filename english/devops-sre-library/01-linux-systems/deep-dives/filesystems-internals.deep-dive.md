# Deep Dive: Filesystem Internals

## The VFS Layer

The Virtual File System (VFS) is the kernel abstraction layer that lets a uniform set of syscalls (`open`, `read`, `write`, `stat`) operate identically regardless of the underlying filesystem (ext4, XFS, NFS, overlayfs, tmpfs). VFS defines core object types:

- **superblock**: per-mounted-filesystem metadata (block size, total/free space, filesystem-specific state).
- **inode**: per-file metadata (permissions, owner, size, timestamps, pointers to data blocks) — notably, the inode does *not* contain the filename.
- **dentry** (directory entry): maps a name to an inode, cached aggressively in the dentry cache to avoid repeated path-to-inode lookups.
- **file object**: per-open-file-descriptor state (current offset, access mode) — distinct from the inode, which is why two processes can have independent read offsets into the same file.

This separation explains several behaviors that otherwise seem surprising:
- A file can have multiple names (hard links) because multiple dentries can point to the same inode — this is also why `rm` on a hard-linked file doesn't free the data until the last link's reference count drops to zero.
- A file open by a process but deleted (`unlink`ed) continues to exist and be writable/readable via the open file descriptor until the descriptor is closed — the dentry is removed but the inode's link/reference count keeps the data alive.

> **Key insight:** this is the mechanism behind the classic "deleted file still filling up disk" incident — `df` shows a full disk, `du` on visible files doesn't add up, because deleted-but-open files aren't visible to `du` but still hold inode references.

```bash
lsof +L1                                    # list open files with link count 0, i.e. deleted but still open (classic disk-full diagnostic)
lsof | grep deleted                          # alternate way to spot deleted-but-open files
du -sh /var/log/* | sort -rh | head          # visible disk usage by directory — won't show the phantom deleted files
```

---

## ext4 Internals

ext4 (successor to ext3) organizes the disk into block groups, each with an inode table, a block bitmap, and an inode bitmap; some groups also hold backup copies of the superblock (for redundancy). Key ext4-specific features over ext3:

- **Extents**: instead of ext2/3's indirect block pointers (requiring multiple indirection levels for large files), ext4 uses extents — a contiguous range descriptor (start block, length) — dramatically reducing metadata overhead and fragmentation for large files.
- **Delayed allocation**: block allocation for writes is deferred until writeback actually occurs, allowing the filesystem to make better extent-contiguity decisions by seeing more of the pending write pattern at once — but this means a `write()` returning successfully does NOT mean data is safely on disk; only `fsync()` provides that guarantee.

**Journaling modes** — the `data=` mount option trades durability against speed:

| Mode | What is journaled | Guarantee | Cost |
|---|---|---|---|
| `data=ordered` (default) | Metadata, with data blocks forced out *before* the journal commit referencing them | No stale/garbage data appears after a crash | Moderate — no overhead of journaling data itself |
| `data=journal` | Both metadata and data | Safest | Slowest |
| `data=writeback` | Metadata only, no ordering guarantee relative to data writes | Weakest — can expose stale data after a crash | Fastest |

```bash
tune2fs -l /dev/sda1 | grep -i "journal\|features"
dumpe2fs -h /dev/sda1                       # superblock summary
debugfs -R 'stat <inode_number>' /dev/sda1  # inspect a specific inode (requires unmounted or careful read-only use)
```

**Journaling ≠ application durability:**

- **What the journal protects** — the filesystem's *own* metadata consistency against crashes: no corrupted directory structures, no orphaned inodes.
- **What it says nothing about** — whether *your application's* data made it to durable storage. That requires the application to call `fsync()`/`fdatasync()` at the right points, which is exactly what a database's WAL mechanism does.
- **Consequence for benchmarks** — database benchmarks on filesystems with `data=writeback` can show misleadingly good "committed" throughput that doesn't survive a power-loss test.

---

## XFS Internals

XFS was designed from the outset for parallelism and large-scale storage, using allocation groups (similar concept to ext4's block groups but designed to allow concurrent allocation across groups without contention) and B+tree-based free space and extent management rather than ext4's simpler bitmap approach.

- XFS journals metadata only (not data) — comparable to ext4's `data=ordered` safety profile but with B+tree structures that scale better to very large filesystems and directories with millions of entries.
- XFS does not support shrinking a filesystem after creation (ext4 does, with caveats) — a real operational constraint when provisioning XFS volumes, since under-provisioning means recreating the filesystem rather than resizing down.
- XFS historically had an advantage for workloads with many large files and high concurrent I/O (video, big-data, database workloads) due to its allocation-group parallelism avoiding the single-threaded bottlenecks older ext implementations had — this gap has narrowed with ext4 improvements but XFS remains the common default for large-scale Linux storage servers.

```bash
xfs_info /mountpoint                         # allocation group count, block size, etc.
xfs_growfs /mountpoint                       # online grow (no shrink equivalent)
xfs_repair /dev/sda1                         # filesystem check/repair (must be unmounted)
```

---

## Copy-on-Write Filesystems: Btrfs and ZFS Concepts

Both use copy-on-write semantics: modifying a block never overwrites it in place — a new block is written and metadata pointers are atomically updated to reference it. This gives:

- **Cheap, instant snapshots**: a snapshot is just a reference to the current tree of block pointers; no data copying occurs until something actually changes (then only the changed blocks are duplicated).
- **Checksumming**: every block has a checksum, enabling detection (and, with redundancy, correction) of silent data corruption ("bit rot") that traditional filesystems and RAID controllers cannot detect on their own.
- **No fsck-style repair needed in the traditional sense**: because writes are atomic (either the new block tree is fully committed or the old one remains valid), crash consistency doesn't require a lengthy consistency-check pass — though scrubbing (background integrity verification) is still a recommended maintenance operation.

ZFS additionally integrates volume management (pools spanning multiple disks) and the filesystem layer, eliminating the traditional separate LVM step, with built-in RAID-Z (parity-based redundancy avoiding the RAID 5/6 "write hole" problem through its COW transaction model).

```bash
zpool status                       # pool health, redundancy state
zfs list -t snapshot                # list snapshots
btrfs subvolume snapshot /data /data/.snapshots/2026-10-31
btrfs scrub start /mountpoint       # background integrity check
```

**Gotcha**: COW filesystems can suffer significant write amplification and fragmentation under random-write database workloads (the "COW penalty") because small overwrites to a large file never reuse the original blocks — database vendors often recommend disabling COW for their data directories specifically (`chattr +C` on Btrfs) or using a dedicated non-COW volume.

---

## overlayfs: The Container Image Layer Mechanism

overlayfs merges a stack of read-only "lower" directories with one writable "upper" directory into a single unified view — this is the mechanism underlying every container image's layered filesystem.

```
merged/   <- what the container sees
  upper/  <- writable layer, container's actual changes
  lower/  <- image layers, read-only, can be a stack of multiple
```

Mount example:

```bash
mount -t overlay overlay -o lowerdir=/img/layer1:/img/layer2,upperdir=/container/upper,workdir=/container/work /container/merged
```

- Reading a file: overlayfs checks the upper layer first, falling through to lower layers in order until found.
- Writing a file that exists in a lower layer: triggers **copy-up** — the entire file is copied to the upper layer before the write proceeds (even for a single-byte modification to a multi-gigabyte file). This is a frequently-missed performance/storage gotcha for containers that modify large files inherited from the base image.
- Deleting a file that exists in a lower layer: overlayfs creates a "whiteout" marker in the upper layer (a character device with device number 0/0) rather than actually deleting anything from the read-only lower layer — this is why deleting large files from a base image inside a running container does not reduce the container's effective disk footprint; the data still exists in the lower (image) layer, just hidden from view.

```bash
mount | grep overlay                         # confirm overlay mount and its layer paths
find /container/upper -type c                # whiteouts: 0/0 char devices (.wh. names exist only in image tarballs)
```

**Why image layer count/size matters operationally:**

- **Copy-up cost depends on where the write happens** — a `RUN` that modifies a file from an earlier layer pays copy-up during the build and stores a full copy in the new layer (image bloat); a running container pays it on its first write to an image file.
- **Lookup cost scales with layer depth** — every layer is a distinct read-only directory overlayfs must traverse on lookups that fall through to lower layers, so extremely deep layer stacks add (small but nonzero) directory lookup overhead on cache misses.

---

## Advisory vs Mandatory Locking, and flock vs fcntl

Linux file locking is primarily **advisory**: the kernel does not prevent a process without a lock from reading/writing a file another process has locked — cooperating processes must all check for and respect locks voluntarily. This surprises engineers coming from systems where locks are enforced unconditionally.

```bash
flock /var/lock/myapp.lock -c 'command'    # shell-level advisory lock wrapper
```

- `flock()` locks are associated with the open file description (shared across `fork()`'d children sharing that descriptor) and whole-file only.
- `fcntl()` locks (`F_SETLK`) support byte-range locking (lock only part of a file) but are associated with the (process, inode) pair.

| | `flock()` | `fcntl()` (`F_SETLK`) |
|---|---|---|
| Granularity | Whole file only | Byte-range |
| Associated with | The open file description — shared across `fork()`'d children sharing that descriptor | The (process, inode) pair |
| Release surprise | — | Closing *any* descriptor referring to that inode in that process releases *all* fcntl locks the process holds on it, even locks acquired through a different descriptor |

> **Gotcha:** the fcntl release-on-any-close behavior has caused real production bugs in software that assumes closing one descriptor doesn't affect locks held via another.

---

## inode and Disk Space Exhaustion: Two Distinct Failure Modes

```bash
df -h     # disk space usage
df -i     # inode usage — SEPARATE finite resource
```

- **Inodes are a fixed allocation on ext4** — the count is set at creation time. XFS can dynamically allocate more inode space as needed up to a configured maximum, somewhat mitigating this specific failure mode.
- **Space and inodes exhaust independently** — a filesystem can report abundant free *space* while being completely unable to create new files because all inodes are consumed.
- **Typical offenders** — workloads creating huge numbers of tiny files: mail spools, session cache directories, build artifact directories with many small intermediate files.

```bash
find / -xdev -printf '%h\n' | sort | uniq -c | sort -rn | head   # directories with the most files (inode-heavy)
```

Recovery requires either increasing inode count (requires reformatting on ext4 — inode count is fixed at `mkfs` time, tunable via `-N` or bytes-per-inode ratio `-i`) or reducing file count. This is a frequently-missed root cause when "disk full" alerts fire despite `df -h` showing available space, because engineers check space before checking inodes out of habit.
