package witness

import (
	"bytes"
	"path/filepath"
	"testing"
)

func TestBlockStoreReturnsOnlyCommittedSchemaV3RecordProof(t *testing.T) {
	chainID := "snn-machine-test"
	path := filepath.Join(t.TempDir(), "witness-blocks.wal")
	store, err := OpenBlockStore(path, chainID, testAuthorizationVerifier{})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	publicKey := digestByte(0xaa)
	emptyDigest, err := CanonicalEmptySignerJournalDigest(chainID, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil {
		t.Fatal(err)
	}
	enroll := CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: "signer-a",
		OperationID: digestByte(0x61),
		ExpectedStateVersion: 0,
		InitialJournalDigest: emptyDigest,
		AuthorizationProof: []byte{0x7f},
	}
	challenge := digestByte(0x62)
	challengeCommand := CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: "signer-a",
		OperationID: digestByte(0x63),
		ExpectedStateVersion: 1,
		ExpectedOwnerEpoch: 1,
		ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: emptyDigest,
		StartupChallenge: challenge,
		AuthorizationProof: []byte{0x7f},
	}
	reconcileChallenge := digestByte(0x67)
	reconciliationDigest := digestByte(0x64)
	reconcile := CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: "signer-a",
		OperationID: digestByte(0x65),
		ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: 1,
		ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: emptyDigest,
		StartupChallenge: reconcileChallenge,
		ReconciliationDigest: reconciliationDigest,
		AuthorizationProof: []byte{0x7f},
	}
	txs := [][]byte{
		commandEnvelope(t, CommandEnroll, enroll),
		commandEnvelope(t, CommandChallenge, challengeCommand),
		commandEnvelope(t, CommandReconcile, reconcile),
	}
	if _, err := store.StageBlock(1, digestByte(0x66), txs); err != nil {
		t.Fatalf("stage reconciliation block: %v", err)
	}
	if _, err := store.RecordProof(publicKey); err == nil {
		t.Fatal("RecordProof exposed a staged but uncommitted validator record")
	}
	committed, err := store.CommitPending()
	if err != nil {
		t.Fatalf("commit reconciliation block: %v", err)
	}
	proof, err := store.RecordProof(publicKey)
	if err != nil {
		t.Fatalf("read committed record proof: %v", err)
	}
	if proof.Height != committed.Height || proof.Height != 1 ||
		!bytes.Equal(proof.AppHash, committed.AppHash) {
		t.Fatalf("record proof does not identify committed state: proofHeight=%d commitHeight=%d", proof.Height, committed.Height)
	}
	expected := WitnessRecordProofExpectation{
		ChainID: chainID,
		ValidatorPublicKey: publicKey,
		SignerInstanceID: "signer-a",
		OwnershipEpoch: 1,
		JournalGeneration: 0,
		JournalDigest: emptyDigest,
		StartupChallenge: reconcileChallenge,
		ReconciliationDigest: reconciliationDigest,
	}
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("committed record proof rejected: %v", err)
	}
}
