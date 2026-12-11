package witness

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"testing"
	"os"
)

func cloneWitnessRecordProof(proof WitnessRecordProof) WitnessRecordProof {
	proof.Record = cloneRecord(proof.Record)
	proof.Siblings = append([]MerkleProofStep(nil), proof.Siblings...)
	for i := range proof.Siblings {
		proof.Siblings[i].Sibling = append([]byte(nil), proof.Siblings[i].Sibling...)
	}
	proof.RecordsRoot = append([]byte(nil), proof.RecordsRoot...)
	proof.OperationsRoot = append([]byte(nil), proof.OperationsRoot...)
	proof.ConflictsRoot = append([]byte(nil), proof.ConflictsRoot...)
	proof.AppHash = append([]byte(nil), proof.AppHash...)
	return proof
}

func recordProofFixture(t *testing.T) (*BlockStore, WitnessRecordProofExpectation, []byte) {
	return recordProofFixtureCount(t, 3)
}

func recordProofFixtureCount(t *testing.T, count int) (*BlockStore, WitnessRecordProofExpectation, []byte) {
	t.Helper()
	store, err := OpenBlockStore(t.TempDir()+"/witness-proof.wal", "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	keys := make([][]byte, count)
	owners := make([]string, count)
	enrollments := make([][]byte, 0, count)
	for i := 0; i < count; i++ {
		keys[i] = digestByte(byte(0xaa + i))
		owners[i] = fmt.Sprintf("signer-%d", i)
		enrollments = append(enrollments, enrollmentFor(t, keys[i], owners[i], digestByte(byte(0x30+i))))
	}
	publicKey := keys[0]
	if _, err := store.CommitBlock(1, digestByte(0x40), enrollments); err != nil {
		store.Close()
		t.Fatal(err)
	}
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { store.Close(); t.Fatal(err) }
	challenge := digestByte(0x55)
	tx := challengeFor(t, publicKey, owners[0], digestByte(0x41), 1, 1, 0, empty, challenge)
	if _, err := store.CommitBlock(2, digestByte(0x42), [][]byte{tx}); err != nil {
		store.Close()
		t.Fatal(err)
	}
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-machine-test",
		ValidatorPublicKey: publicKey,
		SignerInstanceID: owners[0],
		OwnershipEpoch: 1,
		JournalGeneration: 0,
		JournalDigest: empty,
		StartupChallenge: challenge,
	}
	return store, expected, challenge
}
func TestWitnessRecordProofGoldenVector(t *testing.T) {
	data, err := os.ReadFile("testdata/record-proof-v1.json")
	if err != nil { t.Fatal(err) }
	var proof WitnessRecordProof
	if err := json.Unmarshal(data, &proof); err != nil { t.Fatal(err) }
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-proof-vector",
		ValidatorPublicKey: bytes.Repeat([]byte{0x11}, 32),
		SignerInstanceID: "signer-vector",
		OwnershipEpoch: 1,
		JournalGeneration: 7,
		JournalDigest: bytes.Repeat([]byte{0x22}, 32),
		StartupChallenge: bytes.Repeat([]byte{0x55}, 32),
	}
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("cross-language proof vector failed: %v", err)
	}
	if got := hex.EncodeToString(proof.AppHash); got != "e1c7269535cbfd66f11ff84c69c3e43860528ff8c0db5dd22492b2259f39fc77" {
		t.Fatalf("unexpected proof vector AppHash: %s", got)
	}
}

func TestWitnessRecordProofV3GoldenVector(t *testing.T) {
	data, err := os.ReadFile("testdata/record-proof-v3.json")
	if err != nil { t.Fatal(err) }
	var proof WitnessRecordProof
	if err := json.Unmarshal(data, &proof); err != nil { t.Fatal(err) }
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-proof-vector",
		ValidatorPublicKey: bytes.Repeat([]byte{0x11}, 32),
		SignerInstanceID: "signer-vector",
		OwnershipEpoch: 1,
		JournalGeneration: 7,
		JournalDigest: bytes.Repeat([]byte{0x22}, 32),
		StartupChallenge: bytes.Repeat([]byte{0x55}, 32),
		ReconciliationDigest: bytes.Repeat([]byte{0x66}, 32),
	}
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("v3 cross-language proof vector failed: %v", err)
	}
	if got := hex.EncodeToString(proof.AppHash); got != "75c3c82dd53f32145f3a92f5b4f1feb3228774d9a5df9848ee7e71a0441834d1" {
		t.Fatalf("unexpected v3 proof vector AppHash: %s", got)
	}
	expected.ReconciliationDigest = bytes.Repeat([]byte{0x67}, 32)
	if err := VerifyWitnessRecordProof(proof, expected); err == nil {
		t.Fatal("v3 proof accepted a different reconciliation digest")
	}
	expected.ReconciliationDigest = make([]byte, 32)
	if err := VerifyWitnessRecordProof(proof, expected); err == nil {
		t.Fatal("v3 proof accepted a zero reconciliation digest")
	}
}

func TestLegacyRecordSchemaCannotSatisfyV3Expectation(t *testing.T) {
	data, err := os.ReadFile("testdata/record-proof-v1.json")
	if err != nil { t.Fatal(err) }
	var proof WitnessRecordProof
	if err := json.Unmarshal(data, &proof); err != nil { t.Fatal(err) }
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-proof-vector",
		ValidatorPublicKey: bytes.Repeat([]byte{0x11}, 32),
		SignerInstanceID: "signer-vector",
		OwnershipEpoch: 1,
		JournalGeneration: 7,
		JournalDigest: bytes.Repeat([]byte{0x22}, 32),
		StartupChallenge: bytes.Repeat([]byte{0x55}, 32),
		ReconciliationDigest: bytes.Repeat([]byte{0x66}, 32),
	}
	if err := VerifyWitnessRecordProof(proof, expected); err == nil {
		t.Fatal("legacy schema v2 record authorized a v3 reconciliation expectation")
	}
}

func TestWitnessRecordProofThreeLeafGoldenVector(t *testing.T) {
	data, err := os.ReadFile("testdata/record-proof-v1-three-leaf.json")
	if err != nil { t.Fatal(err) }
	var proof WitnessRecordProof
	if err := json.Unmarshal(data, &proof); err != nil { t.Fatal(err) }
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-proof-vector",
		ValidatorPublicKey: bytes.Repeat([]byte{0x11}, 32),
		SignerInstanceID: "signer-vector",
		OwnershipEpoch: 1,
		JournalGeneration: 7,
		JournalDigest: bytes.Repeat([]byte{0x22}, 32),
		StartupChallenge: bytes.Repeat([]byte{0x55}, 32),
	}
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("multi-level cross-language proof vector failed: %v", err)
	}
	if got := hex.EncodeToString(proof.AppHash); got != "6b78598810035eb7d3efee12e6047337681e8cdf79d0a0321e2ee53faa2c0d0a" {
		t.Fatalf("unexpected multi-level proof AppHash: %s", got)
	}
}

func TestWitnessRecordProofReconstructsCompleteApplicationHash(t *testing.T) {
	store, expected, _ := recordProofFixture(t)
	defer store.Close()
	proof, err := store.RecordProof(expected.ValidatorPublicKey)
	if err != nil { t.Fatal(err) }
	if proof.Height != 2 || proof.Total != 3 || len(proof.Siblings) == 0 {
		t.Fatalf("proof did not include committed height and a non-trivial path: %+v", proof)
	}
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("valid record proof was rejected: %v", err)
	}
}

func TestWitnessRecordProofSupportsEvenTreeWidth(t *testing.T) {
	store, expected, _ := recordProofFixtureCount(t, 4)
	defer store.Close()
	proof, err := store.RecordProof(expected.ValidatorPublicKey)
	if err != nil { t.Fatal(err) }
	if proof.Total != 4 { t.Fatalf("expected four record leaves, got %d", proof.Total) }
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("valid even-width Merkle proof was rejected: %v", err)
	}
}

func TestRecordProofNeverExposesAnUncommittedChallenge(t *testing.T) {
	store, err := OpenBlockStore(t.TempDir()+"/staged.wal", "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	publicKey := digestByte(0xaa)
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { t.Fatal(err) }
	if _, err := store.CommitBlock(1, digestByte(0x51), [][]byte{
		enrollmentFor(t, publicKey, "signer-a", digestByte(0x52)),
	}); err != nil { t.Fatal(err) }
	challenge := digestByte(0x53)
	tx := challengeFor(t, publicKey, "signer-a", digestByte(0x54), 1, 1, 0, empty, challenge)
	if _, err := store.StageBlock(2, digestByte(0x55), [][]byte{tx}); err != nil { t.Fatal(err) }
	staged, err := store.RecordProof(publicKey)
	if err != nil { t.Fatal(err) }
	if staged.Height != 1 || staged.Record.SchemaVersion != 1 {
		t.Fatalf("staged state leaked into the committed record proof: %+v", staged)
	}
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-machine-test", ValidatorPublicKey: publicKey, SignerInstanceID: "signer-a",
		OwnershipEpoch: 1, JournalGeneration: 0, JournalDigest: empty, StartupChallenge: challenge,
	}
	if err := VerifyWitnessRecordProof(staged, expected); err == nil {
		t.Fatal("uncommitted challenge authorized startup")
	}
	if _, err := store.CommitPending(); err != nil { t.Fatal(err) }
	committed, err := store.RecordProof(publicKey)
	if err != nil { t.Fatal(err) }
	if committed.Height != 2 { t.Fatalf("expected committed height 2, got %d", committed.Height) }
	if err := VerifyWitnessRecordProof(committed, expected); err != nil {
		t.Fatalf("committed challenge proof failed: %v", err)
	}
}

func TestWitnessRecordProofMustBeRefreshedAfterAnyRecordTransition(t *testing.T) {
	store, err := OpenBlockStore(t.TempDir()+"/freshness.wal", "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	publicKey := digestByte(0xaa)
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { t.Fatal(err) }
	if _, err := store.CommitBlock(1, digestByte(0x56), [][]byte{
		enrollmentFor(t, publicKey, "signer-a", digestByte(0x57)),
	}); err != nil { t.Fatal(err) }
	firstChallenge := digestByte(0x58)
	if _, err := store.CommitBlock(2, digestByte(0x59), [][]byte{
		challengeFor(t, publicKey, "signer-a", digestByte(0x5a), 1, 1, 0, empty, firstChallenge),
	}); err != nil { t.Fatal(err) }
	nextDigest := digestByte(0x5b)
	advance := CommandBody{
		ValidatorPublicKey: publicKey, SignerInstanceID: "signer-a",
		OperationID: digestByte(0x5c), ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: empty, NextJournalDigest: nextDigest,
		AuthorizationProof: []byte{0x7f},
	}
	if _, err := store.CommitBlock(3, digestByte(0x5d), [][]byte{
		commandEnvelope(t, CommandAdvance, advance),
	}); err != nil { t.Fatal(err) }
	stale, err := store.RecordProof(publicKey)
	if err != nil { t.Fatal(err) }
	oldExpected := WitnessRecordProofExpectation{
		ChainID: "snn-machine-test", ValidatorPublicKey: publicKey, SignerInstanceID: "signer-a",
		OwnershipEpoch: 1, JournalGeneration: 0, JournalDigest: empty, StartupChallenge: firstChallenge,
	}
	if err := VerifyWitnessRecordProof(stale, oldExpected); err == nil {
		t.Fatal("proof from before a journal advance was accepted")
	}
	secondChallenge := digestByte(0x5e)
	if _, err := store.CommitBlock(4, digestByte(0x5f), [][]byte{
		challengeFor(t, publicKey, "signer-a", digestByte(0x60), 3, 1, 1, nextDigest, secondChallenge),
	}); err != nil { t.Fatal(err) }
	fresh, err := store.RecordProof(publicKey)
	if err != nil { t.Fatal(err) }
	freshExpected := WitnessRecordProofExpectation{
		ChainID: "snn-machine-test", ValidatorPublicKey: publicKey, SignerInstanceID: "signer-a",
		OwnershipEpoch: 1, JournalGeneration: 1, JournalDigest: nextDigest, StartupChallenge: secondChallenge,
	}
	if err := VerifyWitnessRecordProof(fresh, freshExpected); err != nil {
		t.Fatalf("new challenge after journal advance did not verify: %v", err)
	}
}

func TestWitnessRecordProofRejectsTamperingAndWrongExpectedIdentity(t *testing.T) {
	store, expected, _ := recordProofFixture(t)
	defer store.Close()
	proof, err := store.RecordProof(expected.ValidatorPublicKey)
	if err != nil { t.Fatal(err) }

	tests := []struct {
		name string
		mutate func(*WitnessRecordProof)
	}{
		{"record challenge", func(p *WitnessRecordProof) { p.Record.StartupChallenge[0] ^= 1 }},
		{"merkle sibling", func(p *WitnessRecordProof) { p.Siblings[0].Sibling[0] ^= 1 }},
		{"records root", func(p *WitnessRecordProof) { p.RecordsRoot[0] ^= 1 }},
		{"operations root", func(p *WitnessRecordProof) { p.OperationsRoot[0] ^= 1 }},
		{"conflicts root", func(p *WitnessRecordProof) { p.ConflictsRoot[0] ^= 1 }},
		{"application hash", func(p *WitnessRecordProof) { p.AppHash[0] ^= 1 }},
		{"leaf index", func(p *WitnessRecordProof) { p.Index = p.Total }},
		{"leaf count", func(p *WitnessRecordProof) { p.Total = 0 }},
		{"proof height", func(p *WitnessRecordProof) { p.Height = 0 }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			tampered := cloneWitnessRecordProof(proof)
			tc.mutate(&tampered)
			if err := VerifyWitnessRecordProof(tampered, expected); err == nil {
				t.Fatal("tampered proof was accepted")
			}
		})
	}

	wrongExpectations := []WitnessRecordProofExpectation{
		{ChainID: "wrong-chain", ValidatorPublicKey: expected.ValidatorPublicKey, SignerInstanceID: expected.SignerInstanceID,
			OwnershipEpoch: expected.OwnershipEpoch, JournalGeneration: expected.JournalGeneration,
			JournalDigest: expected.JournalDigest, StartupChallenge: expected.StartupChallenge},
		{ChainID: expected.ChainID, ValidatorPublicKey: digestByte(0xdd), SignerInstanceID: expected.SignerInstanceID,
			OwnershipEpoch: expected.OwnershipEpoch, JournalGeneration: expected.JournalGeneration,
			JournalDigest: expected.JournalDigest, StartupChallenge: expected.StartupChallenge},
		{ChainID: expected.ChainID, ValidatorPublicKey: expected.ValidatorPublicKey, SignerInstanceID: "signer-old",
			OwnershipEpoch: expected.OwnershipEpoch, JournalGeneration: expected.JournalGeneration,
			JournalDigest: expected.JournalDigest, StartupChallenge: expected.StartupChallenge},
		{ChainID: expected.ChainID, ValidatorPublicKey: expected.ValidatorPublicKey, SignerInstanceID: expected.SignerInstanceID,
			OwnershipEpoch: 2, JournalGeneration: expected.JournalGeneration,
			JournalDigest: expected.JournalDigest, StartupChallenge: expected.StartupChallenge},
		{ChainID: expected.ChainID, ValidatorPublicKey: expected.ValidatorPublicKey, SignerInstanceID: expected.SignerInstanceID,
			OwnershipEpoch: expected.OwnershipEpoch, JournalGeneration: 1,
			JournalDigest: expected.JournalDigest, StartupChallenge: expected.StartupChallenge},
		{ChainID: expected.ChainID, ValidatorPublicKey: expected.ValidatorPublicKey, SignerInstanceID: expected.SignerInstanceID,
			OwnershipEpoch: expected.OwnershipEpoch, JournalGeneration: expected.JournalGeneration,
			JournalDigest: digestByte(0xee), StartupChallenge: expected.StartupChallenge},
		{ChainID: expected.ChainID, ValidatorPublicKey: expected.ValidatorPublicKey, SignerInstanceID: expected.SignerInstanceID,
			OwnershipEpoch: expected.OwnershipEpoch, JournalGeneration: expected.JournalGeneration,
			JournalDigest: expected.JournalDigest, StartupChallenge: digestByte(0xef)},
	}
	for i, wrong := range wrongExpectations {
		if err := VerifyWitnessRecordProof(proof, wrong); err == nil {
			t.Fatalf("wrong expectation %d was accepted", i)
		}
	}
}

func TestWitnessRecordProofForLegacySchemaCannotAuthorizeStartup(t *testing.T) {
	store, expected, _ := recordProofFixture(t)
	defer store.Close()
	// A v1 record has no committed startup nonce and must never satisfy a v2 proof.
	legacyStore, err := OpenBlockStore(t.TempDir()+"/legacy.wal", "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer legacyStore.Close()
	if _, err := legacyStore.CommitBlock(1, digestByte(0x61), [][]byte{
		enrollmentFor(t, expected.ValidatorPublicKey, expected.SignerInstanceID, digestByte(0x62)),
	}); err != nil { t.Fatal(err) }
	legacy, err := legacyStore.RecordProof(expected.ValidatorPublicKey)
	if err != nil { t.Fatal(err) }
	if err := VerifyWitnessRecordProof(legacy, expected); err == nil {
		t.Fatal("legacy record without a committed startup challenge was accepted")
	}
	_ = store
}

func TestWitnessRecordProofIsStableAcrossWALRestart(t *testing.T) {
	path := t.TempDir()+"/restart.wal"
	store, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	publicKey := digestByte(0xaa)
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { t.Fatal(err) }
	enroll := enrollmentFor(t, publicKey, "signer-a", digestByte(0x71))
	if _, err := store.CommitBlock(1, digestByte(0x72), [][]byte{enroll}); err != nil { t.Fatal(err) }
	challenge := digestByte(0x73)
	tx := challengeFor(t, publicKey, "signer-a", digestByte(0x74), 1, 1, 0, empty, challenge)
	if _, err := store.CommitBlock(2, digestByte(0x75), [][]byte{tx}); err != nil { t.Fatal(err) }
	before, err := store.RecordProof(publicKey)
	if err != nil { t.Fatal(err) }
	if err := store.Close(); err != nil { t.Fatal(err) }

	reopened, err := OpenBlockStore(path, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer reopened.Close()
	after, err := reopened.RecordProof(publicKey)
	if err != nil { t.Fatal(err) }
	if !bytes.Equal(before.AppHash, after.AppHash) || before.Height != after.Height ||
		!bytes.Equal(before.Record.StartupChallenge, after.Record.StartupChallenge) {
		t.Fatal("record proof changed after durable WAL replay")
	}
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-machine-test", ValidatorPublicKey: publicKey, SignerInstanceID: "signer-a",
		OwnershipEpoch: 1, JournalGeneration: 0, JournalDigest: empty, StartupChallenge: challenge,
	}
	if err := VerifyWitnessRecordProof(after, expected); err != nil { t.Fatalf("replayed proof failed verification: %v", err) }
}

func TestWitnessV3ReconciliationProofAndTransitionInvalidation(t *testing.T) {
	store, expected, _ := recordProofFixture(t)
	defer store.Close()
	challenge := digestByte(0x61)
	reconciliationDigest := digestByte(0x62)
	tx := commandEnvelope(t, CommandReconcile, CommandBody{
		ValidatorPublicKey: expected.ValidatorPublicKey,
		SignerInstanceID: expected.SignerInstanceID,
		OperationID: digestByte(0x63),
		ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: expected.OwnershipEpoch,
		ExpectedJournalGeneration: expected.JournalGeneration,
		ExpectedJournalDigest: expected.JournalDigest,
		StartupChallenge: challenge,
		ReconciliationDigest: reconciliationDigest,
		AuthorizationProof: []byte{0x7f},
	})
	if _, err := store.CommitBlock(3, digestByte(0x64), [][]byte{tx}); err != nil { t.Fatal(err) }
	expected.StartupChallenge = challenge
	expected.ReconciliationDigest = reconciliationDigest
	proof, err := store.RecordProof(expected.ValidatorPublicKey)
	if err != nil { t.Fatal(err) }
	if proof.Record.SchemaVersion != 3 || !bytes.Equal(proof.Record.ReconciliationDigest, reconciliationDigest) {
		t.Fatalf("v3 reconciliation commitment missing from committed record: %+v", proof.Record)
	}
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("valid v3 reconciliation proof was rejected: %v", err)
	}
	wrong := expected
	wrong.ReconciliationDigest = digestByte(0x65)
	if err := VerifyWitnessRecordProof(proof, wrong); err == nil {
		t.Fatal("proof accepted a different reconciliation digest")
	}

	advance := commandEnvelope(t, CommandAdvance, CommandBody{
		ValidatorPublicKey: expected.ValidatorPublicKey,
		SignerInstanceID: expected.SignerInstanceID,
		OperationID: digestByte(0x66),
		ExpectedStateVersion: 3,
		ExpectedOwnerEpoch: expected.OwnershipEpoch,
		ExpectedJournalGeneration: expected.JournalGeneration,
		ExpectedJournalDigest: expected.JournalDigest,
		NextJournalDigest: digestByte(0x67),
		AuthorizationProof: []byte{0x7f},
	})
	if _, err := store.CommitBlock(4, digestByte(0x68), [][]byte{advance}); err != nil { t.Fatal(err) }
	after, err := store.RecordProof(expected.ValidatorPublicKey)
	if err != nil { t.Fatal(err) }
	if after.Record.SchemaVersion != 3 || bytes.Equal(after.Record.ReconciliationDigest, reconciliationDigest) {
		t.Fatal("subsequent journal transition retained a stale v3 reconciliation digest")
	}
	if err := VerifyWitnessRecordProof(after, expected); err == nil {
		t.Fatal("stale v3 reconciliation proof remained valid after journal advancement")
	}
}

func TestWitnessV3ChallengeDoesNotDowngradeRecordSchema(t *testing.T) {
	store, expected, _ := recordProofFixture(t)
	defer store.Close()
	reconcile := commandEnvelope(t, CommandReconcile, CommandBody{
		ValidatorPublicKey: expected.ValidatorPublicKey,
		SignerInstanceID: expected.SignerInstanceID,
		OperationID: digestByte(0x71),
		ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: expected.OwnershipEpoch,
		ExpectedJournalGeneration: expected.JournalGeneration,
		ExpectedJournalDigest: expected.JournalDigest,
		StartupChallenge: digestByte(0x72),
		ReconciliationDigest: digestByte(0x73),
		AuthorizationProof: []byte{0x7f},
	})
	if _, err := store.CommitBlock(3, digestByte(0x74), [][]byte{reconcile}); err != nil { t.Fatal(err) }
	challenge := commandEnvelope(t, CommandChallenge, CommandBody{
		ValidatorPublicKey: expected.ValidatorPublicKey,
		SignerInstanceID: expected.SignerInstanceID,
		OperationID: digestByte(0x75),
		ExpectedStateVersion: 3,
		ExpectedOwnerEpoch: expected.OwnershipEpoch,
		ExpectedJournalGeneration: expected.JournalGeneration,
		ExpectedJournalDigest: expected.JournalDigest,
		StartupChallenge: digestByte(0x76),
		AuthorizationProof: []byte{0x7f},
	})
	if _, err := store.CommitBlock(4, digestByte(0x77), [][]byte{challenge}); err != nil { t.Fatal(err) }
	proof, err := store.RecordProof(expected.ValidatorPublicKey)
	if err != nil { t.Fatal(err) }
	if proof.Record.SchemaVersion != 3 || len(proof.Record.ReconciliationDigest) != HashBytes ||
		!bytes.Equal(proof.Record.ReconciliationDigest, make([]byte, HashBytes)) {
		t.Fatal("CHALLENGE downgraded schema v3 or retained a stale reconciliation digest")
	}
}
