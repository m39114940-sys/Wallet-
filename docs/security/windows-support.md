# Windows support

This document records which filesystem protections are enforced on Windows.
Linux behaviour is unchanged.

## Enforced on Windows

- Symlink/reparse-point rejection uses `lstat` and `isSymbolicLink()` for files and ancestors.
- Exclusive lock creation uses `O_CREAT | O_EXCL`; a second writer is refused.
- Atomic writes use an exclusive temp file and rename; temp files are removed on failure.
- Oversized and corrupt inputs are rejected by the same size and JSON checks.

## Skipped on Windows

- POSIX mode bits (`0o600`, `0o700`) are not enforced. Windows has no POSIX mode.
- File ownership (`uid`) checks are not enforced. Windows has no POSIX uid.
- `O_NOFOLLOW` is not available; symlink rejection relies on `lstat`.
- `fchmod` is not called.
- Directory fsync is skipped.
- File identity (`dev`/`ino`) checks are not enforced. Windows does not provide stable inode numbers.
- Signer evidence store tests are skipped on `win32` because the store needs POSIX ownership, mode bits, `O_DIRECTORY`, and descriptor filesystems.
- Trust-anchor mode and ownership checks are skipped on `win32`; basic loading still works.
- Signer lock-inode replacement test is skipped on `win32` (no stable inode).
- Storage lock stale cleanup on `win32` removes a lock whose owner pid is no longer alive.

## Not supported on Windows

- `signer-evidence-file-store` refuses to construct on platforms without POSIX metadata and descriptor filesystems.

## Test notes

- Child-process tests use `SIGTERM`; on Windows Node terminates the process and the test accepts the resulting exit.
- Temp paths use `path.join` and `tmpdir()`.
