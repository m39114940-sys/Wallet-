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

func TestBlockStoreStageBlockExactRetryBeforeCommit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()

	blockID := digestByte(0x75)
	txs := [][]byte{enrollCommand(t, digestByte(0x76))}
	first, err := store.StageBlock(1, blockID, txs)
	if err != nil { t.Fatal(err) }
	retry, err := store.StageBlock(1, blockID, txs)
	if err != nil { t.Fatalf("exact staged retry was rejected: %v", err) }
	if !bytes.Equal(retry.AppHash, first.AppHash) ||
		!bytes.Equal(retry.PreviousAppHash, first.PreviousAppHash) ||
		len(retry.Results) != len(first.Results) {
		t.Fatal("exact staged retry returned different candidate data")
	}
	committed, err := store.CommitPending()
	if err != nil { t.Fatal(err) }
	if !bytes.Equal(committed.AppHash, first.AppHash) {
		t.Fatal("exact staged retry changed the committed app hash")
	}
}


func TestBlockStoreABCICommittedFinalizeRetryHasIdempotentCommit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()

	blockID := digestByte(0x81)
	txs := [][]byte{enrollCommand(t, digestByte(0x82))}
	first, err := store.StageBlock(1, blockID, txs)
	if err != nil { t.Fatal(err) }
	committed, err := store.CommitPending()
	if err != nil { t.Fatal(err) }
	if !bytes.Equal(first.AppHash, committed.AppHash) { t.Fatal("initial commit changed staged app hash") }

	// ABCI may replay FinalizeBlock for a block already committed before a
	// process restart. FinalizeBlock must reproduce its deterministic results,
	// and the following Commit must be an idempotent no-op.
	replayed, err := store.StageBlock(1, blockID, txs)
	if err != nil { t.Fatalf("committed block FinalizeBlock retry failed: %v", err) }
	if !bytes.Equal(replayed.AppHash, committed.AppHash) ||
		!bytes.Equal(replayed.PreviousAppHash, committed.PreviousAppHash) ||
		len(replayed.Results) != len(committed.Results) ||
		replayed.Results[0] != committed.Results[0] {
		t.Fatal("committed block retry did not reproduce the original deterministic result")
	}
	commitRetry, err := store.CommitPending()
	if err != nil { t.Fatalf("Commit after committed FinalizeBlock retry was not idempotent: %v", err) }
	if !bytes.Equal(commitRetry.AppHash, committed.AppHash) || commitRetry.Height != committed.Height {
		t.Fatal("idempotent Commit retry changed the committed state")
	}
	if _, err := store.CommitPending(); !errors.Is(err, ErrBlockPending) {
		t.Fatalf("unpaired duplicate Commit should remain rejected, got %v", err)
	}

	if _, err := store.StageBlock(1, digestByte(0x83), txs); !errors.Is(err, ErrBlockHeight) {
		t.Fatalf("conflicting committed-height replay was not rejected: %v", err)
	}
	if _, err := store.CommitPending(); !errors.Is(err, ErrBlockPending) {
		t.Fatalf("rejected replay incorrectly authorized Commit: %v", err)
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

func TestFourIndependentBlockStoresDeriveSameCommittedRoots(t *testing.T) {
	var firstRoot, finalRoot []byte
	for replica := 0; replica < 4; replica++ {
		path := filepath.Join(t.TempDir(), "replica.wal")
		store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
		if err != nil { t.Fatalf("replica %d open: %v", replica, err) }
		enroll := enrollCommand(t, digestByte(0x91))
		first, err := store.CommitBlock(1, digestByte(0x92), [][]byte{enroll})
		if err != nil { t.Fatalf("replica %d block 1: %v", replica, err) }
		empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
		if err != nil { t.Fatal(err) }
		advance := commandEnvelope(t, CommandAdvance, CommandBody{
			ValidatorPublicKey:digestByte(0xaa), SignerInstanceID:"signer-a",
			OperationID:digestByte(0x93), ExpectedStateVersion:1,
			ExpectedOwnerEpoch:1, ExpectedJournalGeneration:0,
			ExpectedJournalDigest:empty, NextJournalDigest:digestByte(0x94),
			AuthorizationProof:[]byte{0x7f},
		})
		second, err := store.CommitBlock(2, digestByte(0x95), [][]byte{advance})
		if err != nil { t.Fatalf("replica %d block 2: %v", replica, err) }
		if replica == 0 { firstRoot, finalRoot = first.AppHash, second.AppHash } else {
			if !bytes.Equal(firstRoot, first.AppHash) { t.Fatalf("replica %d diverged at block 1", replica) }
			if !bytes.Equal(finalRoot, second.AppHash) {
				t.Fatalf("replica %d diverged: got %x want %x", replica, second.AppHash, finalRoot)
			}
		}
		if err := store.Close(); err != nil { t.Fatal(err) }
	}
}
