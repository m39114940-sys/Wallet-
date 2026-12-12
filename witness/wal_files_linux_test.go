//go:build linux

package witness

import (
	"os"
	"os/exec"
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

func TestBlockStoreUsesPersistentKernelLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	first, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	if _, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
		t.Fatal("second block store opened the same WAL concurrently")
	}
	if err := first.Close(); err != nil { t.Fatal(err) }
	if info, err := os.Lstat(path + ".lock"); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("block-store lock inode must persist after close: info=%v err=%v", info, err)
	}
	second, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatalf("block-store kernel lock was not released: %v", err) }
	if err := second.Close(); err != nil { t.Fatal(err) }
}

func TestBlockStoreRejectsLockAndDataSymlinks(t *testing.T) {
	dir := t.TempDir()
	lockTarget := filepath.Join(dir, "lock-target")
	dataTarget := filepath.Join(dir, "data-target")
	if err := os.WriteFile(lockTarget, []byte("lock target"), 0600); err != nil { t.Fatal(err) }
	if err := os.WriteFile(dataTarget, []byte("data target"), 0600); err != nil { t.Fatal(err) }
	lockPath := filepath.Join(dir, "locked.wal.lock")
	if err := os.Symlink(lockTarget, lockPath); err != nil { t.Skipf("symlinks unavailable: %v", err) }
	if _, err := OpenBlockStore(filepath.Join(dir, "locked.wal"), "snn-machine-test", testAuthorizationVerifier{}); err == nil {
		t.Fatal("block store accepted a symlink lock path")
	}
	if err := os.Remove(lockPath); err != nil { t.Fatal(err) }
	dataPath := filepath.Join(dir, "linked.wal")
	if err := os.Symlink(dataTarget, dataPath); err != nil { t.Skipf("symlinks unavailable: %v", err) }
	if _, err := OpenBlockStore(dataPath, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
		t.Fatal("block store accepted a symlink data path")
	}
	for path, want := range map[string]string{lockTarget: "lock target", dataTarget: "data target"} {
		got, err := os.ReadFile(path)
		if err != nil { t.Fatal(err) }
		if string(got) != want { t.Fatalf("symlink target %s was modified", path) }
	}
}

func TestWALCrashHelper(t *testing.T) {
	path := os.Getenv("SNN_WAL_CRASH_HELPER_PATH")
	if path == "" { return }
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	_ = store // Deliberately abandon the descriptor: os.Exit simulates process death.
	os.Exit(0)
}

func TestWALKernelLockReleasedAfterProcessCrash(t *testing.T) {
	path := filepath.Join(t.TempDir(), "crash.wal")
	cmd := exec.Command(os.Args[0], "-test.run=^TestWALCrashHelper$")
	cmd.Env = append(os.Environ(), "SNN_WAL_CRASH_HELPER_PATH="+path)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("crash helper failed: %v: %s", err, output)
	}
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatalf("kernel lock remained held after process exit: %v", err) }
	if err := store.Close(); err != nil { t.Fatal(err) }
}
