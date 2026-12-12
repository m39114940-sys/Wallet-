package witness

import (
	"bytes"
	"testing"
)

func TestSchemaV3ReconciliationProducesVerifiableRecordProof(t *testing.T) {
	m := machine(t)
	const chainID = "snn-machine-test"
	publicKey := digestByte(0xaa)
	emptyDigest, err := CanonicalEmptySignerJournalDigest(chainID, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil {
		t.Fatal(err)
	}

	enroll := CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: "signer-a",
		OperationID: digestByte(0x51),
		ExpectedStateVersion: 0,
		InitialJournalDigest: emptyDigest,
		AuthorizationProof: []byte{0x7f},
	}
	if _, err := m.Apply(commandEnvelope(t, CommandEnroll, enroll)); err != nil {
		t.Fatalf("enroll: %v", err)
	}

	challenge := digestByte(0x52)
	challengeCommand := CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: "signer-a",
		OperationID: digestByte(0x53),
		ExpectedStateVersion: 1,
		ExpectedOwnerEpoch: 1,
		ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: emptyDigest,
		StartupChallenge: challenge,
		AuthorizationProof: []byte{0x7f},
	}
	if _, err := m.Apply(commandEnvelope(t, CommandChallenge, challengeCommand)); err != nil {
		t.Fatalf("challenge: %v", err)
	}

	reconcileChallenge := digestByte(0x55)
	reconciliationDigest := digestByte(0x54)
	reconcileCommand := CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: "signer-a",
		OperationID: digestByte(0x55),
		ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: 1,
		ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: emptyDigest,
		StartupChallenge: reconcileChallenge,
		ReconciliationDigest: reconciliationDigest,
		AuthorizationProof: []byte{0x7f},
	}
	if _, err := m.Apply(commandEnvelope(t, CommandReconcile, reconcileCommand)); err != nil {
		t.Fatalf("reconcile: %v", err)
	}

	proof, err := m.recordProof(publicKey)
	if err != nil {
		t.Fatalf("create schema-v3 record proof: %v", err)
	}
	proof.Height = 7
	if proof.Record.SchemaVersion != 3 ||
		!bytes.Equal(proof.Record.StartupChallenge, reconcileChallenge) ||
		!bytes.Equal(proof.Record.ReconciliationDigest, reconciliationDigest) ||
		proof.Record.StartupChallengeSequence != proof.Record.AuditSequence {
		t.Fatalf("record is not a complete schema-v3 reconciliation snapshot: %+v", proof.Record)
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
		t.Fatalf("valid schema-v3 record proof rejected: %v", err)
	}

	tampered := proof
	tampered.Record = cloneRecord(proof.Record)
	tampered.Record.ReconciliationDigest = digestByte(0x56)
	if err := VerifyWitnessRecordProof(tampered, expected); err == nil {
		t.Fatal("record proof accepted a modified reconciliation digest")
	}

	tampered = proof
	tampered.Siblings = append([]MerkleProofStep(nil), proof.Siblings...)
	if len(tampered.Siblings) > 0 {
		tampered.Siblings[0].Sibling = digestByte(0x57)
		if err := VerifyWitnessRecordProof(tampered, expected); err == nil {
			t.Fatal("record proof accepted a modified Merkle sibling")
		}
	} else if tampered.Total != 1 {
		t.Fatalf("proof has no siblings for a multi-record tree: total=%d", tampered.Total)
	}

	wrongExpected := expected
	wrongExpected.ReconciliationDigest = digestByte(0x58)
	if err := VerifyWitnessRecordProof(proof, wrongExpected); err == nil {
		t.Fatal("record proof accepted a different expected reconciliation digest")
	}
}
