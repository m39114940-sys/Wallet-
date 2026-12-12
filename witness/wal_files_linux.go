//go:build linux

package witness

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// acquireWALLock keeps a kernel advisory lock on a persistent inode for the
// entire store lifetime. The lock path is never unlinked: unlinking a held
// lock file can let another process lock a replacement inode concurrently.
func acquireWALLock(path string) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0600)
	if err != nil { return nil, fmt.Errorf("open lock without following symlinks: %w", err) }
	file := os.NewFile(uintptr(fd), path)
	fail := func(e error) (*os.File, error) { _ = file.Close(); return nil, e }
	info, err := file.Stat()
	if err != nil { return fail(err) }
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return fail(errors.New("WAL lock must be a private regular file"))
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fail(fmt.Errorf("WAL is already locked: %w", err))
	}
	if err := file.Sync(); err != nil { return fail(err) }
	dir, err := os.Open(filepath.Dir(path))
	if err != nil { return fail(err) }
	syncErr, closeErr := dir.Sync(), dir.Close()
	if syncErr != nil { return fail(syncErr) }
	if closeErr != nil { return fail(closeErr) }
	return file, nil
}

// openWALDataFile rejects symlink substitution at the kernel open boundary;
// an Lstat followed by OpenFile would leave a TOCTOU window.
func openWALDataFile(path string) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0600)
	if err != nil { return nil, fmt.Errorf("open WAL without following symlinks: %w", err) }
	file := os.NewFile(uintptr(fd), path)
	info, err := file.Stat()
	if err != nil { _ = file.Close(); return nil, err }
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, errors.New("WAL must be a regular file")
	}
	if info.Mode().Perm()&0077 != 0 {
		_ = file.Close()
		return nil, errors.New("WAL permissions must not grant group or other access")
	}
	return file, nil
}
