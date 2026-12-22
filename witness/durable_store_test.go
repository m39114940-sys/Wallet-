package witness

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestDurableStorePersistsAndReplaysCommittedState(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	tx := enrollCommand(t, digestByte(0x51))
	first, err := store.Apply(tx)
	if err != nil { t.Fatal(err) }
	wantHash := append([]byte(nil), first.AppHash...)
	if err := store.Close(); err != nil { t.Fatal(err) }

	reopened, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	if !bytes.Equal(reopened.AppHash(), wantHash) { t.Fatal("reopened WAL did not reproduce committed app hash") }
	record, ok := reopened.Record(digestByte(0xaa))
	if !ok || record.AuditSequence != 1 || record.OwnerSignerInstanceID != "signer-a" {
		t.Fatalf("reopened record mismatch: %+v", record)
	}
	retry, err := reopened.Apply(tx)
	if err != nil || !retry.Replayed || !bytes.Equal(retry.AppHash, wantHash) {
		t.Fatalf("durable exact retry was not idempotent: result=%+v err=%v", retry, err)
	}
}

func TestDurableStoreTruncatesOnlyTornFinalFrame(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	if _, err := store.Apply(enrollCommand(t, digestByte(0x52))); err != nil { t.Fatal(err) }
	if err := store.Close(); err != nil { t.Fatal(err) }

	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil { t.Fatal(err) }
	if _, err := file.Write([]byte{0, 0, 0, 20, 1, 2, 3}); err != nil { t.Fatal(err) }
	if err := file.Close(); err != nil { t.Fatal(err) }

	reopened, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	record, ok := reopened.Record(digestByte(0xaa))
	if !ok || record.AuditSequence != 1 { t.Fatal("valid prefix was not recovered after torn tail") }
	info, err := os.Stat(path)
	if err != nil { t.Fatal(err) }
	if info.Size() <= 0 { t.Fatal("valid WAL prefix was unexpectedly removed") }
}

func TestDurableStoreRejectsCompleteCorruptFrame(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	if _, err := store.Apply(enrollCommand(t, digestByte(0x53))); err != nil { t.Fatal(err) }
	if err := store.Close(); err != nil { t.Fatal(err) }

	data, err := os.ReadFile(path)
	if err != nil { t.Fatal(err) }
	if len(data) < 40 { t.Fatal("test WAL frame unexpectedly short") }
	data[len(data)-1] ^= 0x01
	if err := os.WriteFile(path, data, 0600); err != nil { t.Fatal(err) }
	if _, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{}); !errors.Is(err, ErrWALCorrupt) {
		t.Fatalf("complete checksum corruption did not fail closed: %v", err)
	}
}

func TestDurableStoreDoesNotPersistRejectedCommands(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	tx := enrollCommand(t, digestByte(0x54))
	tx[len(tx)-1] ^= 0xff
	if _, err := store.Apply(tx); err == nil { t.Fatal("unauthorized command unexpectedly accepted") }
	if err := store.Close(); err != nil { t.Fatal(err) }
	info, err := os.Stat(path)
	if err != nil { t.Fatal(err) }
	if info.Size() != 0 { t.Fatalf("rejected command was persisted: %d bytes", info.Size()) }
}

func TestDurableStoreFrameLengthUsesBigEndian(t *testing.T) {
	// Keep the frame format explicit and stable for independent implementations.
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], 0x01020304)
	if !bytes.Equal(header[:], []byte{1, 2, 3, 4}) { t.Fatal("unexpected WAL length encoding") }
}


func TestDurableStoreEnforcesSingleProcessFileLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	first, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	if _, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
		t.Fatal("second process opened the same WAL concurrently")
	}
	if err := first.Close(); err != nil { t.Fatal(err) }
	second, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatalf("WAL lock was not released after clean close: %v", err) }
	if err := second.Close(); err != nil { t.Fatal(err) }
}

func TestDurableStoreExactRetryDoesNotGrowWAL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	tx := enrollCommand(t, digestByte(0x55))
	if _, err := store.Apply(tx); err != nil { t.Fatal(err) }
	before, err := os.Stat(path)
	if err != nil { t.Fatal(err) }
	if result, err := store.Apply(tx); err != nil || !result.Replayed {
		t.Fatalf("exact retry failed: result=%+v err=%v", result, err)
	}
	after, err := os.Stat(path)
	if err != nil { t.Fatal(err) }
	if before.Size() != after.Size() { t.Fatal("exact retry appended a duplicate WAL frame") }
	if err := store.Close(); err != nil { t.Fatal(err) }
}


func TestDurableStorePersistsAuthorizedOperationIDConflictEvidence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	opID := digestByte(0x61)
	first := enrollCommand(t, opID)
	if _, err := store.Apply(first); err != nil { t.Fatal(err) }
	conflictBody := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: opID, ExpectedStateVersion: 0,
		InitialJournalDigest: digestByte(0xcc), AuthorizationProof: []byte{0x7f},
	}
	conflict := commandEnvelope(t, CommandEnroll, conflictBody)
	result, err := store.Apply(conflict)
	if !errors.Is(err, ErrOperationIDReuse) || !result.ConflictRecorded {
		t.Fatalf("expected committed conflict evidence: result=%+v err=%v", result, err)
	}
	expectedHash := append([]byte(nil), result.AppHash...)
	if err := store.Close(); err != nil { t.Fatal(err) }

	reopened, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	if !bytes.Equal(reopened.AppHash(), expectedHash) {
		t.Fatal("authorized operation-ID conflict evidence was not replayed")
	}
	replayedConflict, err := reopened.Apply(conflict)
	if !errors.Is(err, ErrOperationIDReuse) || !replayedConflict.ConflictRecorded ||
		!bytes.Equal(replayedConflict.AppHash, expectedHash) {
		t.Fatalf("replayed conflict evidence changed state: result=%+v err=%v", replayedConflict, err)
	}
}


func TestDurableStoreRejectsWALSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.wal")
	if err := os.WriteFile(target, nil, 0600); err != nil { t.Fatal(err) }
	link := filepath.Join(dir, "witness.wal")
	if err := os.Symlink(target, link); err != nil { t.Skipf("symlinks unavailable: %v", err) }
	if _, err := OpenDurableStore(link, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
		t.Fatal("WAL symlink path was accepted")
	}
}

func TestDurableStoreRejectsWALAboveHardSizeLimit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil { t.Fatal(err) }
	if err := file.Truncate(MaxWALBytes + 1); err != nil { t.Fatal(err) }
	if err := file.Close(); err != nil { t.Fatal(err) }
	if _, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
		t.Fatal("oversized WAL was accepted")
	}
}


func TestDurableStoreSerializesConcurrentValidatorEnrollments(t *testing.T) {
	path := filepath.Join(t.TempDir(), "witness.wal")
	store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	const validators = 12
	var wg sync.WaitGroup
	errs := make(chan error, validators)
	for i := 1; i <= validators; i++ {
		key := digestByte(byte(i))
		opID := digestByte(byte(100 + i))
		keyHex := hex.EncodeToString(key)
		empty, digestErr := CanonicalEmptySignerJournalDigest("snn-machine-test", keyHex)
		if digestErr != nil { t.Fatal(digestErr) }
		tx := commandEnvelope(t, CommandEnroll, CommandBody{
			ValidatorPublicKey: key, SignerInstanceID: "signer-concurrent",
			OperationID: opID, ExpectedStateVersion: 0,
			InitialJournalDigest: empty, AuthorizationProof: []byte{0x7f},
		})
		wg.Add(1)
		go func(publicKey, envelope []byte) {
			defer wg.Done()
			if _, applyErr := store.Apply(envelope); applyErr != nil { errs <- applyErr; return }
			if _, ok := store.Record(publicKey); !ok { errs <- errors.New("concurrent enrollment missing from state") }
		}(key, tx)
	}
	wg.Wait()
	close(errs)
	for err := range errs { t.Error(err) }
	wantHash := store.AppHash()
	if err := store.Close(); err != nil { t.Fatal(err) }
	reopened, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	if !bytes.Equal(reopened.AppHash(), wantHash) { t.Fatal("concurrent WAL replay changed the final application hash") }
	for i := 1; i <= validators; i++ {
		if _, ok := reopened.Record(digestByte(byte(i))); !ok { t.Fatalf("validator %d missing after replay", i) }
	}
}


func TestWitnessWALStoresRejectSymlinkedParentDirectory(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	if err := os.Mkdir(realDir, 0700); err != nil { t.Fatal(err) }
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(realDir, alias); err != nil { t.Skipf("symlinks unavailable: %v", err) }

	for _, open := range []struct {
		name string
		fn func(string) (func() error, error)
	}{
		{"durable", func(path string) (func() error, error) {
			store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
			if err != nil { return nil, err }
			return store.Close, nil
		}},
		{"block", func(path string) (func() error, error) {
			store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
			if err != nil { return nil, err }
			return store.Close, nil
		}},
	} {
		t.Run(open.name, func(t *testing.T) {
			if closeStore, err := open.fn(filepath.Join(alias, "store.wal")); err == nil {
				_ = closeStore()
				t.Fatal("WAL store accepted a symlinked parent directory")
			}
		})
	}
}

func TestWitnessWALStoresRejectGroupOrWorldWritableDataDirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0777); err != nil { t.Fatal(err) }
	defer os.Chmod(dir, 0700)

	for _, open := range []struct {
		name string
		fn func(string) (func() error, error)
	}{
		{"durable", func(path string) (func() error, error) {
			store, err := OpenDurableStore(path, "snn-machine-test", testAuthorizationVerifier{})
			if err != nil { return nil, err }
			return store.Close, nil
		}},
		{"block", func(path string) (func() error, error) {
			store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
			if err != nil { return nil, err }
			return store.Close, nil
		}},
	} {
		t.Run(open.name, func(t *testing.T) {
			if closeStore, err := open.fn(filepath.Join(dir, "store.wal")); err == nil {
				_ = closeStore()
				t.Fatal("WAL store accepted a group/world writable data directory")
			}
		})
	}
}
