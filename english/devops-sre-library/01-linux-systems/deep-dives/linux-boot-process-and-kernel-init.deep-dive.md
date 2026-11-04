# Deep Dive: Linux Boot Process and Kernel Init

## The Full Chain, Stage by Stage

```
Firmware (BIOS/UEFI)
    -> Bootloader (GRUB2 / systemd-boot)
        -> Kernel image loaded + decompressed
            -> Early kernel init (architecture setup, memory detection)
                -> initramfs mounted as temporary root
                    -> initramfs finds and mounts the REAL root filesystem
                        -> switch_root to the real root (pivot_root in the legacy initrd flow)
                            -> /sbin/init executed (systemd, as PID 1)
                                -> systemd reaches default.target
```

Each stage exists to solve a specific bootstrapping problem the previous stage couldn't, and each is a distinct place a hang or failure can occur with its own diagnostic approach.

---

## Firmware: BIOS vs UEFI

| | Legacy BIOS | UEFI |
|---|---|---|
| Where it reads from | Master Boot Record — first 512 bytes of the boot disk | Dedicated EFI System Partition (ESP), FAT32-formatted |
| What it executes | Whatever bootloader stub is in the MBR | Actual bootloader executable files (`.efi` binaries) loaded directly by firmware |
| Filesystem awareness | None — the bootloader itself has to understand enough of the filesystem to locate its next stage | Firmware reads FAT32 natively |
| Boot selection | Implicit in the MBR stub | NVRAM-stored boot entries describing which `.efi` file to run and in what order to try alternatives |

```bash
efibootmgr -v                      # list UEFI boot entries, boot order, and their target .efi paths
ls /boot/efi/EFI/                  # ESP contents — distro-named directories each holding a bootloader
```

**Gotcha:** a corrupted or missing UEFI boot entry — common after certain dual-boot installs, or a cloud image migration that didn't preserve NVRAM boot variables.

- **What happens** — firmware silently falls through to whatever default/fallback entry exists (often `\EFI\BOOT\BOOTX64.EFI`), or straight to a firmware setup screen.
- **Why it misleads** — from a remote console with no video output captured this looks identical to "the disk is dead", when the actual disk and its filesystem are completely intact.
- **The fix** — re-register the correct boot entry (`efibootmgr -c`); nothing touching the disk's data is needed.

---

## GRUB2: Locating and Loading the Kernel

GRUB2 reads its own configuration (`/boot/grub2/grub.cfg`, typically generated from `/etc/default/grub` and `/etc/grub.d/` scripts rather than hand-edited directly) to find the kernel image and initramfs to load, plus the kernel command-line parameters to pass.

```bash
cat /proc/cmdline                          # exact kernel command line the running system was booted with
grub2-mkconfig -o /boot/grub2/grub.cfg     # regenerate grub.cfg from current kernels/config
grubby --default-kernel                    # which kernel entry is currently the default
```

**Gotcha:** editing `grub.cfg` directly is a common mistake — it is a generated file, and the next `grub2-mkconfig` run (triggered automatically by many package manager kernel updates) silently discards manual edits. Persistent changes belong in `/etc/default/grub` (then regenerate) or a custom script under `/etc/grub.d/`.

---

## Kernel Decompression and Early Init

The kernel image loaded by the bootloader is typically compressed (`vmlinuz`); a small embedded decompression stub unpacks it into memory before real kernel code runs. Early kernel init detects CPU features, sets up initial page tables, initializes the console (so subsequent boot messages become visible at all), and probes essential hardware (PCI bus enumeration) — all before any filesystem, including initramfs, is mounted.

```bash
dmesg | head -50                 # earliest kernel messages, from right after this stage
cat /proc/version                # exact kernel version and build info of the running kernel
```

---

## initramfs: What It's Actually For

initramfs (initial RAM filesystem, a cpio archive decompressed directly into RAM, distinct from the older initrd block-device-image approach) exists to solve a bootstrapping problem: the kernel needs to mount the real root filesystem, but mounting it might require drivers, tools, or logic that can't reasonably live baked into the kernel image itself or can't run until some runtime decision is made.

Concretely, initramfs typically needs to:
- Load storage controller/driver modules not compiled directly into the kernel (common when a generic distro kernel supports dozens of possible disk controllers and only loads the ones actually detected on this specific machine).
- Assemble software RAID (`mdadm`) arrays or activate LVM volume groups, both of which require userspace tooling to run before the logical root device even exists as a block device.
- Prompt for and derive a decryption key for an encrypted root filesystem (LUKS) — the kernel cannot mount an encrypted volume without first decrypting it, and decryption requires either an interactive passphrase prompt or a key retrieved from a TPM/network source, neither of which the kernel does on its own.
- Handle exotic root locations: root-over-NFS, root-over-iSCSI, or a root filesystem that needs to be assembled from an overlay of a read-only base image plus a writable layer (common in some immutable/appliance-style distros).

```bash
lsinitrd /boot/initramfs-$(uname -r).img         # list contents of the current initramfs (dracut-based systems)
dracut --list-modules                             # dracut modules available to include
dracut -f --add-drivers "nvme" /boot/initramfs-$(uname -r).img $(uname -r)   # rebuild, forcing a driver module in
```

**Why this matters:**

- **initramfs disappears after the handover** — once the real root is mounted, userspace (dracut/systemd) performs `switch_root`, which clears the initramfs contents and moves to the real root; `pivot_root` belongs to the legacy initrd flow, since it traditionally cannot be used on the initramfs rootfs.
- **Consequence for diagnosis** — a correctly-booted system shows no trace of initramfs-stage problems even if the initramfs itself was subtly misconfigured.
- **Where the only evidence lives** — the dmesg ring buffer from that early window; or nowhere at all, if the issue caused an outright hang before any logging mechanism was available.

---

## Worked Example: Diagnosing a Boot Hung in initramfs

Scenario: a server fails to come back up after a kernel package upgrade, serial console shows boot progress stopping at a `dracut` prompt with no further output, and the system never reaches a login screen.

1. **Recognize the stage from the symptom**: a `dracut:/#` emergency shell prompt — rather than a login prompt, and definitely before any `systemd` unit activity appears — means the hang is happening *inside initramfs*, before the real root was ever successfully mounted.
   - **Ruled out immediately** — none of that code has run yet: systemd unit failures, application-level issues, filesystem corruption on a *mounted* root.
2. **Read the actual error** printed just before the prompt, which in this scenario reads:
   ```
   dracut-initqueue[612]: Warning: dracut-initqueue timeout - starting timeout scripts
   dracut-initqueue[612]: Warning: Could not boot.
   dracut-initqueue[612]: Warning: /dev/mapper/vg_root-lv_root does not exist
   ```
   This tells us the expected root device (an LVM logical volume) never appeared — the problem is upstream of mounting, in device/volume activation.
3. **Check what's actually visible from the emergency shell**:
   ```bash
   dracut:/# ls /dev/mapper/
   control
   dracut:/# lvm pvscan
   No matching physical volumes found
   dracut:/# lsmod | grep nvme
   (no output)
   ```
   No `nvme` module loaded, and no physical volumes visible — on this specific server, root lives on an NVMe-attached volume, and `lvm pvscan` can't find the underlying physical volume because the kernel driver needed to even see the NVMe device isn't present in this initramfs.
4. **Root cause**: the kernel package upgrade changed the default dracut driver inclusion list, and the regenerated initramfs for the new kernel version didn't include the `nvme` module — a regression introduced specifically by the upgrade, not a hardware fault (the previous kernel's initramfs, still present as a fallback boot entry, boots fine).
5. **Immediate recovery**: boot the previous kernel entry from the GRUB menu (confirming the hypothesis and restoring service immediately) while a permanent fix is prepared.
6. **Permanent fix**: rebuild the new kernel's initramfs with the driver forced in:
   ```bash
   dracut -f --add-drivers "nvme" /boot/initramfs-<new-kernel-version>.img <new-kernel-version>
   ```
   - **Verify** — reboot into the new kernel to confirm initramfs now locates and activates the volume correctly.
   - **Investigate the miss** — `dracut`'s `hostonly` mode normally auto-includes modules needed for the *currently running* hardware.
   - **Common cause** — the regeneration happened in a context where dracut's hardware detection didn't see the real storage controller: a chroot, or a different initrd generation path in a golden-image build pipeline.

**Why this matters:**

- **A known failure category** — a kernel/driver update regressing initramfs driver inclusion for storage, breaking boot specifically on the subset of fleet hardware using that storage controller. The signature is "the previous kernel boots fine, the new one hangs at a dracut prompt."
- **The diagnostic shortcut** — recognize the hang is pre-root-mount from the prompt itself, then check `lsmod`/`pvscan`/`ls /dev` from the emergency shell *before* assuming a hardware failure.
- **Payoff** — turns what looks like an opaque hang into a two-command confirmation and a one-command fix.
