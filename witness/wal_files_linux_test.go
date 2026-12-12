//go:build linux

package witness

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWALLockIsKernelEnforcedAndPersistent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal.lock")
	first, err := acquireWALLock(path)
	if err != nil { t.Fatal(err) }
	if _, err := acquireWALLock(path); err == nil {
		t.Fatal("second descriptor acquired an already-held WAL lock")
	}
	if err := first.Close(); err != nil { t.Fatal(err) }
	if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("lock inode must remain after release: info=%v err=%v", info, err)
	}
	second, err := acquireWALLock(path)
	if err != nil { t.Fatalf("kernel lock was not released when owner closed: %v", err) }
	if err := second.Close(); err != nil { t.Fatal(err) }
}

func TestWALLockRejectsSymlinkWithoutTouchingTarget(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "attacker-controlled")
	if err := os.WriteFile(target, []byte("do not modify"), 0600); err != nil { t.Fatal(err) }
	link := filepath.Join(dir, "witness.wal.lock")
	if err := os.Symlink(target, link); err != nil { t.Skipf("symlinks unavailable: %v", err) }
	if _, err := acquireWALLock(link); err == nil { t.Fatal("symlink lock path was accepted") }
	got, err := os.ReadFile(target)
	if err != nil { t.Fatal(err) }
	if string(got) != "do not modify" { t.Fatal("symlink target was modified") }
}

func TestWALDataOpenRejectsSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "attacker-controlled")
	if err := os.WriteFile(target, []byte("do not modify"), 0600); err != nil { t.Fatal(err) }
	link := filepath.Join(dir, "witness.wal")
	if err := os.Symlink(target, link); err != nil { t.Skipf("symlinks unavailable: %v", err) }
	if _, err := openWALDataFile(link); err == nil { t.Fatal("symlink WAL path was accepted") }
	got, err := os.ReadFile(target)
	if err != nil { t.Fatal(err) }
	if string(got) != "do not modify" { t.Fatal("symlink target was modified") }
}
