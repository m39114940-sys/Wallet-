//go:build linux

package witness

import (
 "errors"
 "fmt"
 "os"
 "path/filepath"
 "strings"
 "syscall"
)

func requireWALFileOwner(info os.FileInfo, label string) error {
 stat, ok := info.Sys().(*syscall.Stat_t)
 if !ok || stat.Uid != uint32(os.Geteuid()) {
  return fmt.Errorf("%s must be owned by the effective user", label)
 }
 return nil
}

func openWALParentDir(path string) (*os.File, string, error) {
 if path == "" { return nil, "", errors.New("WAL path is required") }
 clean := filepath.Clean(path)
 base := filepath.Base(clean)
 if base == "." || base == string(filepath.Separator) || base == ".." { return nil, "", errors.New("WAL path must name a file") }
 for _, part := range strings.Split(path, string(filepath.Separator)) { if part == ".." { return nil, "", errors.New("WAL path must not contain parent traversal") } }
 start := "."
 if filepath.IsAbs(clean) { start = string(filepath.Separator) }
 fd, err := syscall.Open(start, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
 if err != nil { return nil, "", fmt.Errorf("open WAL directory root: %w", err) }
 current := os.NewFile(uintptr(fd), start)
 parent := filepath.Dir(clean)
 if filepath.IsAbs(clean) { parent = strings.TrimPrefix(parent, string(filepath.Separator)) }
 if parent != "." && parent != "" {
  for _, part := range strings.Split(parent, string(filepath.Separator)) {
   if part == "" || part == "." { continue }
   nextFD, openErr := syscall.Openat(int(current.Fd()), part, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
   if openErr != nil { _ = current.Close(); return nil, "", fmt.Errorf("open WAL parent component %q without following symlinks: %w", part, openErr) }
   next := os.NewFile(uintptr(nextFD), part)
   if closeErr := current.Close(); closeErr != nil { _ = next.Close(); return nil, "", closeErr }
   current = next
  }
 }
 return current, base, nil
}

func acquireWALLock(path string) (*os.File, error) {
 dir, base, err := openWALParentDir(path)
 if err != nil { return nil, err }
 defer dir.Close()
 fd, err := syscall.Openat(int(dir.Fd()), base, syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0600)
 if err != nil { return nil, fmt.Errorf("open lock without following symlinks: %w", err) }
 file := os.NewFile(uintptr(fd), path)
 fail := func(e error) (*os.File, error) { _ = file.Close(); return nil, e }
 info, err := file.Stat()
 if err != nil { return fail(err) }
 if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 { return fail(errors.New("WAL lock must be a private regular file")) }
 if err := requireWALFileOwner(info, "WAL lock"); err != nil { return fail(err) }
 if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil { return fail(fmt.Errorf("WAL is already locked: %w", err)) }
 if err := file.Sync(); err != nil { return fail(err) }
 if err := dir.Sync(); err != nil { return fail(err) }
 return file, nil
}

func openWALDataFile(path string) (*os.File, error) {
 dir, base, err := openWALParentDir(path)
 if err != nil { return nil, err }
 defer dir.Close()
 fd, err := syscall.Openat(int(dir.Fd()), base, syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0600)
 if err != nil { return nil, fmt.Errorf("open WAL without following symlinks: %w", err) }
 file := os.NewFile(uintptr(fd), path)
 info, err := file.Stat()
 if err != nil { _ = file.Close(); return nil, err }
 if !info.Mode().IsRegular() { _ = file.Close(); return nil, errors.New("WAL must be a regular file") }
 if info.Mode().Perm()&0077 != 0 { _ = file.Close(); return nil, errors.New("WAL permissions must not grant group or other access") }
 if err := requireWALFileOwner(info, "WAL"); err != nil { _ = file.Close(); return nil, err }
 return file, nil
}

func syncWALParentDir(path string) error {
 dir, _, err := openWALParentDir(path)
 if err != nil { return err }
 defer dir.Close()
 return dir.Sync()
}


// openWALFiles acquires the lock and opens the data file relative to the same
// already-open parent directory descriptor. Resolving the pathname separately
// for the lock and data file would allow a rename/replacement between opens to
// split the lock and WAL across different directories.
func openWALFiles(path string) (dataFile, lockFile *os.File, err error) {
 dir, base, err := openWALParentDir(path)
 if err != nil { return nil, nil, err }
 defer func() {
  closeErr := dir.Close()
  if err == nil && closeErr != nil {
   if dataFile != nil { _ = dataFile.Close(); dataFile = nil }
   if lockFile != nil { _ = lockFile.Close(); lockFile = nil }
   err = closeErr
  }
 }()
 dirInfo, err := dir.Stat()
 if err != nil { return nil, nil, err }
 if !dirInfo.IsDir() || dirInfo.Mode().Perm()&0022 != 0 {
  return nil, nil, errors.New("WAL parent directory must not be group- or world-writable")
 }
 owner, ok := dirInfo.Sys().(*syscall.Stat_t)
 if !ok || owner.Uid != uint32(os.Geteuid()) {
  return nil, nil, errors.New("WAL parent directory must be owned by the effective user")
 }

 lockFD, err := syscall.Openat(int(dir.Fd()), base+".lock",
  syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0600)
 if err != nil { return nil, nil, fmt.Errorf("open WAL lock without following symlinks: %w", err) }
 lockFile = os.NewFile(uintptr(lockFD), path+".lock")
 fail := func(cause error) (*os.File, *os.File, error) {
  _ = lockFile.Close()
  return nil, nil, cause
 }
 lockInfo, err := lockFile.Stat()
 if err != nil { return fail(err) }
 if !lockInfo.Mode().IsRegular() || lockInfo.Mode().Perm()&0077 != 0 {
  return fail(errors.New("WAL lock must be a private regular file"))
 }
 if err := requireWALFileOwner(lockInfo, "WAL lock"); err != nil { return fail(err) }
 if err := syscall.Flock(lockFD, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
  return fail(fmt.Errorf("WAL is already locked: %w", err))
 }
 if err := lockFile.Sync(); err != nil { return fail(err) }

 dataFD, err := syscall.Openat(int(dir.Fd()), base,
  syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0600)
 if err != nil { return fail(fmt.Errorf("open WAL without following symlinks: %w", err)) }
 dataFile = os.NewFile(uintptr(dataFD), path)
 dataInfo, err := dataFile.Stat()
 if err != nil { _ = dataFile.Close(); return fail(err) }
 if !dataInfo.Mode().IsRegular() || dataInfo.Mode().Perm()&0077 != 0 {
  _ = dataFile.Close()
  return fail(errors.New("WAL must be a private regular file"))
 }
 if err := requireWALFileOwner(dataInfo, "WAL"); err != nil { _ = dataFile.Close(); return fail(err) }
 if err := dir.Sync(); err != nil { _ = dataFile.Close(); return fail(err) }
 return dataFile, lockFile, nil
}
