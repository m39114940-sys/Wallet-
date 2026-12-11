package witness

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestBlockStoreCommitsWholeBatchAndReplaysExactRetry(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	blockID := digestByte(0x31)
	tx := enrollCommand(t, digestByte(0x32))
	commit, err := store.CommitBlock(1, blockID, [][]byte{tx})
	if err != nil { t.Fatal(err) }
	if commit.Height != 1 || len(commit.AppHash) != 32 || len(commit.PreviousAppHash) != 32 || len(commit.Results) != 1 || commit.Results[0].Code != 0 {
		t.Fatalf("unexpected commit result: %+v", commit)
	}
	retry, err := store.CommitBlock(1, blockID, [][]byte{tx})
	if err != nil { t.Fatal(err) }
	if !bytes.Equal(retry.AppHash, commit.AppHash) { t.Fatal("exact block retry changed app hash") }
	if _, err := store.CommitBlock(1, digestByte(0x33), [][]byte{tx}); !errors.Is(err, ErrBlockConflict) {
		t.Fatalf("expected conflicting same-height block rejection, got %v", err)
	}
	if err := store.Close(); err != nil { t.Fatal(err) }

	reopened, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	height, appHash := reopened.Info()
	if height != 1 || !bytes.Equal(appHash, commit.AppHash) { t.Fatalf("replay mismatch: height=%d hash=%x", height, appHash) }
	replayed, err := reopened.CommitBlock(1, blockID, [][]byte{tx})
	if err != nil || !bytes.Equal(replayed.AppHash, commit.AppHash) { t.Fatalf("post-restart exact retry failed: %v", err) }
}

func TestBlockStoreRejectsHeightGapAndRecordsDeterministicRejection(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	if _, err := store.CommitBlock(2, digestByte(0x41), nil); !errors.Is(err, ErrBlockHeight) {
		t.Fatalf("expected height gap rejection, got %v", err)
	}
	commit, err := store.CommitBlock(1, digestByte(0x42), [][]byte{{0x00}})
	if err != nil { t.Fatal(err) }
	if len(commit.Results) != 1 || commit.Results[0].Code != 1 { t.Fatalf("invalid command was not rejected deterministically: %+v", commit.Results) }
	height, hash := store.Info()
	if height != 1 || !bytes.Equal(hash, commit.AppHash) { t.Fatal("rejected transaction unexpectedly broke block commit") }
}

func TestBlockStoreTruncatesOnlyTornFinalFrame(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	commit, err := store.CommitBlock(1, digestByte(0x51), [][]byte{enrollCommand(t, digestByte(0x52))})
	if err != nil { t.Fatal(err) }
	if err := store.Close(); err != nil { t.Fatal(err) }
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil { t.Fatal(err) }
	if _, err := f.Write([]byte{0, 0}); err != nil { t.Fatal(err) }
	if err := f.Close(); err != nil { t.Fatal(err) }
	reopened, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	height, hash := reopened.Info()
	if height != 1 || !bytes.Equal(hash, commit.AppHash) { t.Fatal("torn tail recovery changed committed state") }
}

func TestBlockStoreCompleteChecksumCorruptionFailsClosed(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	_, err = store.CommitBlock(1, digestByte(0x61), [][]byte{enrollCommand(t, digestByte(0x62))})
	if err != nil { t.Fatal(err) }
	if err := store.Close(); err != nil { t.Fatal(err) }
	data, err := os.ReadFile(path)
	if err != nil { t.Fatal(err) }
	data[len(data)-1] ^= 0x01
	if err := os.WriteFile(path, data, 0600); err != nil { t.Fatal(err) }
	if reopened, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{}); err == nil {
		reopened.Close()
		t.Fatal("complete checksum-invalid frame was accepted")
	}
}

func TestBlockStoreStagesAppHashBeforeCommitAndPublishesOnlyAfterFsyncPath(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	beforeHeight, beforeHash := store.Info()
	staged, err := store.StageBlock(1, digestByte(0x71), [][]byte{enrollCommand(t, digestByte(0x72))})
	if err != nil { t.Fatal(err) }
	if staged.Height != 1 || len(staged.AppHash) != 32 || bytes.Equal(staged.AppHash, beforeHash) {
		t.Fatal("FinalizeBlock candidate did not produce a distinct candidate app hash")
	}
	afterStageHeight, afterStageHash := store.Info()
	if afterStageHeight != beforeHeight || !bytes.Equal(afterStageHash, beforeHash) {
		t.Fatal("StageBlock published uncommitted state")
	}
	committed, err := store.CommitPending()
	if err != nil { t.Fatal(err) }
	afterCommitHeight, afterCommitHash := store.Info()
	if afterCommitHeight != 1 || !bytes.Equal(afterCommitHash, staged.AppHash) || !bytes.Equal(committed.AppHash, staged.AppHash) {
		t.Fatal("CommitPending did not publish the staged app hash")
	}
}

func TestBlockStoreDiscardsUncommittedStageOnRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	if _, err := store.StageBlock(1, digestByte(0x73), [][]byte{enrollCommand(t, digestByte(0x74))}); err != nil { t.Fatal(err) }
	if err := store.Close(); err != nil { t.Fatal(err) }
	reopened, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	height, hash := reopened.Info()
	initial := machine(t).AppHash()
	if height != 0 || !bytes.Equal(hash, initial) { t.Fatal("uncommitted finalized candidate survived restart") }
	if _, err := reopened.CommitPending(); !errors.Is(err, ErrBlockPending) {
		t.Fatalf("expected no pending block after restart, got %v", err)
	}
}
