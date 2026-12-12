//go:build linux

package witness

import (
 "os"
 "os/exec"
 "path/filepath"
 "syscall"
 "testing"
)

func TestWALLockIsKernelEnforcedAndPersistent(t *testing.T) {
 path := filepath.Join(t.TempDir(), "witness.wal.lock")
 first, err := acquireWALLock(path); if err != nil { t.Fatal(err) }
 if _, err := acquireWALLock(path); err == nil { t.Fatal("second descriptor acquired held WAL lock") }
 if err := first.Close(); err != nil { t.Fatal(err) }
 if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() { t.Fatalf("lock inode must persist: info=%v err=%v", info, err) }
 second, err := acquireWALLock(path); if err != nil { t.Fatalf("kernel lock not released: %v", err) }
 if err := second.Close(); err != nil { t.Fatal(err) }
}

func TestWALLockRejectsSymlinkWithoutTouchingTarget(t *testing.T) {
 dir := t.TempDir(); target := filepath.Join(dir, "target")
 if err := os.WriteFile(target, []byte("safe"), 0600); err != nil { t.Fatal(err) }
 link := filepath.Join(dir, "witness.wal.lock")
 if err := os.Symlink(target, link); err != nil { t.Skipf("symlink unavailable: %v", err) }
 if _, err := acquireWALLock(link); err == nil { t.Fatal("symlink lock accepted") }
 got, err := os.ReadFile(target); if err != nil || string(got) != "safe" { t.Fatalf("target changed: %q %v", got, err) }
}

func TestWALDataOpenRejectsSymlink(t *testing.T) {
 dir := t.TempDir(); target := filepath.Join(dir, "target")
 if err := os.WriteFile(target, []byte("safe"), 0600); err != nil { t.Fatal(err) }
 link := filepath.Join(dir, "witness.wal")
 if err := os.Symlink(target, link); err != nil { t.Skipf("symlink unavailable: %v", err) }
 if _, err := openWALDataFile(link); err == nil { t.Fatal("symlink WAL accepted") }
 got, err := os.ReadFile(target); if err != nil || string(got) != "safe" { t.Fatalf("target changed: %q %v", got, err) }
}

func TestWALRejectsSymlinkedParentDirectory(t *testing.T) {
 root := t.TempDir(); realDir := filepath.Join(root, "real")
 if err := os.Mkdir(realDir, 0700); err != nil { t.Fatal(err) }
 linkDir := filepath.Join(root, "linked")
 if err := os.Symlink(realDir, linkDir); err != nil { t.Skipf("symlink unavailable: %v", err) }
 for _, open := range []func(string) error{
  func(p string) error { f,e:=acquireWALLock(p); if e==nil { _=f.Close() }; return e },
  func(p string) error { f,e:=openWALDataFile(p); if e==nil { _=f.Close() }; return e },
 } { if err:=open(filepath.Join(linkDir,"witness.wal")); err==nil { t.Fatal("accepted symlinked parent") } }
 entries,err:=os.ReadDir(realDir); if err!=nil { t.Fatal(err) }; if len(entries)!=0 { t.Fatalf("target directory modified: %v",entries) }
}

func TestWALRejectsParentTraversal(t *testing.T) {
 if _,err:=openWALDataFile(filepath.Join("..","outside.wal")); err==nil { t.Fatal("accepted parent traversal") }
}

func TestBlockStoreUsesPersistentKernelLock(t *testing.T) {
 path:=filepath.Join(t.TempDir(),"blocks.wal")
 first,err:=OpenBlockStore(path,"snn-machine-test",testAuthorizationVerifier{}); if err!=nil { t.Fatal(err) }
 if _,err:=OpenBlockStore(path,"snn-machine-test",testAuthorizationVerifier{}); err==nil { t.Fatal("second store opened concurrently") }
 if err:=first.Close(); err!=nil { t.Fatal(err) }
 if info,err:=os.Lstat(path+".lock"); err!=nil || !info.Mode().IsRegular() { t.Fatalf("lock inode not persistent: %v %v",info,err) }
 second,err:=OpenBlockStore(path,"snn-machine-test",testAuthorizationVerifier{}); if err!=nil { t.Fatal(err) }
 if err:=second.Close(); err!=nil { t.Fatal(err) }
}

func TestBlockStoreRejectsLockAndDataSymlinks(t *testing.T) {
 dir:=t.TempDir(); lockTarget:=filepath.Join(dir,"lock-target"); dataTarget:=filepath.Join(dir,"data-target")
 if err:=os.WriteFile(lockTarget,[]byte("lock"),0600); err!=nil { t.Fatal(err) }
 if err:=os.WriteFile(dataTarget,[]byte("data"),0600); err!=nil { t.Fatal(err) }
 lockPath:=filepath.Join(dir,"locked.wal.lock"); if err:=os.Symlink(lockTarget,lockPath); err!=nil { t.Skipf("symlink unavailable: %v",err) }
 if _,err:=OpenBlockStore(filepath.Join(dir,"locked.wal"),"snn-machine-test",testAuthorizationVerifier{}); err==nil { t.Fatal("accepted lock symlink") }
 if err:=os.Remove(lockPath); err!=nil { t.Fatal(err) }
 dataPath:=filepath.Join(dir,"linked.wal"); if err:=os.Symlink(dataTarget,dataPath); err!=nil { t.Skipf("symlink unavailable: %v",err) }
 if _,err:=OpenBlockStore(dataPath,"snn-machine-test",testAuthorizationVerifier{}); err==nil { t.Fatal("accepted data symlink") }
 for p,w:=range map[string]string{lockTarget:"lock",dataTarget:"data"} { got,err:=os.ReadFile(p); if err!=nil || string(got)!=w { t.Fatalf("target changed: %s %v",got,err) } }
}

func TestWALRejectsFilesOwnedByAnotherUser(t *testing.T) {
 if os.Geteuid() != 0 {
  t.Skip("changing file ownership requires root; exercised in privileged Linux CI")
 }
 otherUID := 65534
 if uint32(otherUID) == uint32(os.Geteuid()) { otherUID = 65533 }

 t.Run("lock", func(t *testing.T) {
  dir := t.TempDir()
  path := filepath.Join(dir, "foreign-lock.wal")
  if err := os.WriteFile(path+".lock", nil, 0600); err != nil { t.Fatal(err) }
  if err := os.Chown(path+".lock", otherUID, -1); err != nil { t.Skipf("chown unavailable: %v", err) }
  if _, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
   t.Fatal("accepted WAL lock owned by another user")
  }
 })

 t.Run("data", func(t *testing.T) {
  dir := t.TempDir()
  path := filepath.Join(dir, "foreign-data.wal")
  if err := os.WriteFile(path, nil, 0600); err != nil { t.Fatal(err) }
  if err := os.Chown(path, otherUID, -1); err != nil { t.Skipf("chown unavailable: %v", err) }
  if _, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
   t.Fatal("accepted WAL data file owned by another user")
  }
 })
}

func TestWALCrashHelper(t *testing.T) {
 path:=os.Getenv("SNN_WAL_CRASH_HELPER_PATH"); if path=="" { return }
 store,err:=OpenDurableStore(path,"snn-machine-test",testAuthorizationVerifier{}); if err!=nil { t.Fatal(err) }
 _=store; os.Exit(0)
}

func TestWALKernelLockReleasedAfterProcessCrash(t *testing.T) {
 path:=filepath.Join(t.TempDir(),"crash.wal")
 cmd:=exec.Command(os.Args[0],"-test.run=^TestWALCrashHelper$")
 cmd.Env=append(os.Environ(),"SNN_WAL_CRASH_HELPER_PATH="+path)
 if output,err:=cmd.CombinedOutput(); err!=nil { t.Fatalf("crash helper failed: %v: %s",err,output) }
 store,err:=OpenDurableStore(path,"snn-machine-test",testAuthorizationVerifier{}); if err!=nil { t.Fatalf("lock held after process exit: %v",err) }
 if err:=store.Close(); err!=nil { t.Fatal(err) }
}


// A parent directory descriptor must continue to refer to the opened directory
// even if its pathname is concurrently renamed and replaced by another directory.
func TestWALParentDescriptorRemainsAnchoredAcrossDirectoryRename(t *testing.T) {
 root := t.TempDir()
 original := filepath.Join(root, "wal")
 moved := filepath.Join(root, "wal-moved")
 if err := os.Mkdir(original, 0700); err != nil { t.Fatal(err) }

 dir, base, err := openWALParentDir(filepath.Join(original, "state.wal"))
 if err != nil { t.Fatal(err) }
 defer dir.Close()

 if err := os.Rename(original, moved); err != nil { t.Fatal(err) }
 if err := os.Mkdir(original, 0700); err != nil { t.Fatal(err) }

 fd, err := syscall.Openat(int(dir.Fd()), base,
  syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0600)
 if err != nil { t.Fatalf("open relative to pinned directory: %v", err) }
 if err := syscall.Close(fd); err != nil { t.Fatal(err) }

 if _, err := os.Stat(filepath.Join(moved, "state.wal")); err != nil {
  t.Fatalf("file was not created in originally opened directory: %v", err)
 }
 if _, err := os.Stat(filepath.Join(original, "state.wal")); !os.IsNotExist(err) {
  t.Fatalf("file followed replaced pathname into attacker-controlled directory: err=%v", err)
 }
}


// The lock and data entries must be opened relative to one pinned parent
// descriptor; renaming/replacing the pathname afterwards must not split them.
func TestWALLockAndDataStayInSameOpenedParentAfterRename(t *testing.T) {
 root := t.TempDir()
 original := filepath.Join(root, "wal")
 moved := filepath.Join(root, "wal-moved")
 if err := os.Mkdir(original, 0700); err != nil { t.Fatal(err) }

 data, lock, err := openWALFiles(filepath.Join(original, "state.wal"))
 if err != nil { t.Fatal(err) }
 defer data.Close()
 defer lock.Close()

 if err := os.Rename(original, moved); err != nil { t.Fatal(err) }
 if err := os.Mkdir(original, 0700); err != nil { t.Fatal(err) }

 for _, name := range []string{"state.wal", "state.wal.lock"} {
  if _, err := os.Stat(filepath.Join(moved, name)); err != nil {
   t.Fatalf("%s missing from originally opened directory: %v", name, err)
  }
  if _, err := os.Stat(filepath.Join(original, name)); !os.IsNotExist(err) {
   t.Fatalf("%s unexpectedly followed replaced pathname: err=%v", name, err)
  }
 }
}


func TestWALCombinedOpenRejectsWritableParentDirectory(t *testing.T) {
 root := t.TempDir()
 dir := filepath.Join(root, "shared")
 if err := os.Mkdir(dir, 0700); err != nil { t.Fatal(err) }
 if err := os.Chmod(dir, 0770); err != nil { t.Fatal(err) }
 if _, _, err := openWALFiles(filepath.Join(dir, "state.wal")); err == nil {
  t.Fatal("accepted group-writable WAL parent directory")
 }
 entries, err := os.ReadDir(dir)
 if err != nil { t.Fatal(err) }
 if len(entries) != 0 { t.Fatalf("rejected directory was modified: %v", entries) }
}
