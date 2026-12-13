package witness

import (
	"bytes"
	"errors"
	"testing"
)

type testAuthorizationVerifier struct{}
func (testAuthorizationVerifier) VerifyAuthorization(_ uint8, _ string, _ []byte, proof []byte) bool {
	return bytes.Equal(proof, []byte{0x7f})
}

func machine(t *testing.T) *StateMachine {
	t.Helper()
	m, err := NewStateMachine("snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	return m
}
func digestByte(b byte) []byte { out := make([]byte, 32); for i := range out { out[i] = b }; return out }
func commandEnvelope(t *testing.T, tag uint8, c CommandBody) []byte {
	t.Helper()
	body, err := EncodeCommandBody(tag, c); if err != nil { t.Fatal(err) }
	envelope, err := EncodeEnvelope(CommandEnvelope{Version: 1, CommandTag: tag, ChainID: "snn-machine-test", Body: body})
	if err != nil { t.Fatal(err) }
	return envelope
}
func enrollCommand(t *testing.T, operationID []byte) []byte {
	t.Helper()
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil { t.Fatal(err) }
	return commandEnvelope(t, CommandEnroll, CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: operationID, ExpectedStateVersion: 0,
		InitialJournalDigest: empty, AuthorizationProof: []byte{0x7f},
	})
}

func TestStateMachineEnrollAndExactRetryAreIdempotent(t *testing.T) {
	m := machine(t)
	tx := enrollCommand(t, digestByte(0x01))
	first, err := m.Apply(tx); if err != nil { t.Fatal(err) }
	if first.Receipt.AuditSequence != 1 || first.Receipt.OwnershipEpoch != 1 || first.Receipt.JournalGeneration != 0 || first.Receipt.Status != RecordActive {
		t.Fatalf("unexpected enrollment receipt: %+v", first.Receipt)
	}
	second, err := m.Apply(tx); if err != nil { t.Fatal(err) }
	if !second.Replayed || !bytes.Equal(first.AppHash, second.AppHash) ||
		!bytes.Equal(first.Receipt.RecordCommitment, second.Receipt.RecordCommitment) {
		t.Fatal("exact operation retry changed state or receipt")
	}
	record, ok := m.Record(digestByte(0xaa))
	if !ok || record.OwnerSignerInstanceID != "signer-a" || record.AuditSequence != 1 { t.Fatalf("unexpected record: %+v", record) }
}

func TestStateMachineRejectsOperationIDEquivocation(t *testing.T) {
	m := machine(t)
	op := digestByte(0x02)
	first := enrollCommand(t, op)
	if _, err := m.Apply(first); err != nil { t.Fatal(err) }
	changed := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: op, ExpectedStateVersion: 0,
		InitialJournalDigest: digestByte(0xcc), AuthorizationProof: []byte{0x7f},
	}
	beforeConflict := m.AppHash()
	unauthorized := changed
	unauthorized.AuthorizationProof = []byte{0x00}
	if result, err := m.Apply(commandEnvelope(t, CommandEnroll, unauthorized)); !errors.Is(err, ErrInvalidAuthorization) ||
		result.ConflictRecorded || !bytes.Equal(beforeConflict, m.AppHash()) {
		t.Fatalf("unauthorized conflict changed state: result=%+v err=%v", result, err)
	}
	conflictTx := commandEnvelope(t, CommandEnroll, changed)
	conflictResult, err := m.Apply(conflictTx)
	if !errors.Is(err, ErrOperationIDReuse) || !conflictResult.ConflictRecorded {
		t.Fatalf("expected recorded operation ID reuse evidence, got result=%+v err=%v", conflictResult, err)
	}
	if bytes.Equal(beforeConflict, conflictResult.AppHash) { t.Fatal("equivocation evidence did not change the audit app hash") }
	retryResult, retryErr := m.Apply(conflictTx)
	if !errors.Is(retryErr, ErrOperationIDReuse) || !retryResult.ConflictRecorded ||
		!bytes.Equal(conflictResult.AppHash, retryResult.AppHash) {
		t.Fatal("repeated conflicting command was not idempotently recorded")
	}
}

func TestStateMachineAdvanceAndStaleVersionRejection(t *testing.T) {
	m := machine(t)
	enrollmentTx := enrollCommand(t, digestByte(0x03))
	if _, err := m.Apply(enrollmentTx); err != nil { t.Fatal(err) }
	oldDigest, err := CanonicalEmptySignerJournalDigest("snn-machine-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil { t.Fatal(err) }
	advance := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: digestByte(0x04), ExpectedStateVersion: 1,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: oldDigest, NextJournalDigest: digestByte(0xdd),
		AuthorizationProof: []byte{0x7f},
	}
	result, err := m.Apply(commandEnvelope(t, CommandAdvance, advance))
	if err != nil { t.Fatal(err) }
	if result.Receipt.AuditSequence != 2 || result.Receipt.JournalGeneration != 1 { t.Fatalf("unexpected advance: %+v", result.Receipt) }
	enrollmentRetry, retryErr := m.Apply(enrollmentTx)
	if retryErr != nil || !enrollmentRetry.Replayed || enrollmentRetry.Receipt.AuditSequence != 1 ||
		!bytes.Equal(enrollmentRetry.AppHash, result.AppHash) {
		t.Fatalf("old exact operation retry did not return original receipt without rollback: %+v %v", enrollmentRetry, retryErr)
	}
	advance.OperationID = digestByte(0x05)
	if _, err := m.Apply(commandEnvelope(t, CommandAdvance, advance)); !errors.Is(err, ErrStateVersionConflict) {
		t.Fatalf("expected stale state version rejection, got %v", err)
	}
}

func TestStateMachineTransferFencesFormerOwner(t *testing.T) {
	m := machine(t)
	if _, err := m.Apply(enrollCommand(t, digestByte(0x06))); err != nil { t.Fatal(err) }
	empty, _ := CanonicalEmptySignerJournalDigest("snn-machine-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	transfer := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: digestByte(0x07), ExpectedStateVersion: 1,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: empty, ProposedOwnerSignerInstanceID: "signer-b",
		AuthorizationProof: []byte{0x7f},
	}
	result, err := m.Apply(commandEnvelope(t, CommandTransfer, transfer))
	if err != nil { t.Fatal(err) }
	if result.Receipt.OwnershipEpoch != 2 || result.Receipt.AuditSequence != 2 { t.Fatalf("unexpected transfer receipt: %+v", result.Receipt) }

	oldOwner := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: digestByte(0x08), ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: 2, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: empty, NextJournalDigest: digestByte(0xee),
		AuthorizationProof: []byte{0x7f},
	}
	if _, err := m.Apply(commandEnvelope(t, CommandAdvance, oldOwner)); !errors.Is(err, ErrOwnerMismatch) {
		t.Fatalf("former owner was not fenced: %v", err)
	}
	newOwner := oldOwner
	newOwner.SignerInstanceID = "signer-b"
	newOwner.OperationID = digestByte(0x18)
	newOwner.NextJournalDigest = digestByte(0xee)
	if result, err := m.Apply(commandEnvelope(t, CommandAdvance, newOwner)); err != nil ||
		result.Receipt.OwnershipEpoch != 2 || result.Receipt.JournalGeneration != 1 {
		t.Fatalf("new owner could not advance under the new epoch: result=%+v err=%v", result, err)
	}
}

func TestStateMachineRevokeBlocksAdvanceAndRecoveryFailsClosed(t *testing.T) {
	m := machine(t)
	if _, err := m.Apply(enrollCommand(t, digestByte(0x09))); err != nil { t.Fatal(err) }
	empty, _ := CanonicalEmptySignerJournalDigest("snn-machine-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	revoke := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: digestByte(0x0a), ExpectedStateVersion: 1,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: empty, ReasonCode: 1, AuthorizationProof: []byte{0x7f},
	}
	if _, err := m.Apply(commandEnvelope(t, CommandRevoke, revoke)); err != nil { t.Fatal(err) }
	advance := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: digestByte(0x0b), ExpectedStateVersion: 2,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: empty, NextJournalDigest: digestByte(0xef),
		AuthorizationProof: []byte{0x7f},
	}
	if _, err := m.Apply(commandEnvelope(t, CommandAdvance, advance)); !errors.Is(err, ErrRevoked) {
		t.Fatalf("revoked record accepted advance: %v", err)
	}
	recover := CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: digestByte(0x0c), ExpectedStateVersion: 2,
		ExpectedStateCommitment: nil, ProposedOwnerSignerInstanceID: "signer-c",
		ProposedOwnershipEpoch: 3, RecoveredJournalGeneration: 0,
		RecoveredJournalDigest: empty, RecoveryEvidenceCommitment: digestByte(0x99),
		AuthorizationProof: []byte{0x7f},
	}
	if _, err := m.Apply(commandEnvelope(t, CommandRecover, recover)); !errors.Is(err, ErrRecoveryNotConfigured) {
		t.Fatalf("recovery did not fail closed: %v", err)
	}
}

func TestStateMachineDeterministicAppHashAcrossReplicas(t *testing.T) {
	left, right := machine(t), machine(t)
	txs := [][]byte{enrollCommand(t, digestByte(0x0d))}
	empty, _ := CanonicalEmptySignerJournalDigest("snn-machine-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	txs = append(txs, commandEnvelope(t, CommandAdvance, CommandBody{
		ValidatorPublicKey: digestByte(0xaa), SignerInstanceID: "signer-a",
		OperationID: digestByte(0x0e), ExpectedStateVersion: 1,
		ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
		ExpectedJournalDigest: empty, NextJournalDigest: digestByte(0xdd),
		AuthorizationProof: []byte{0x7f},
	}))
	for _, tx := range txs {
		if _, err := left.Apply(tx); err != nil { t.Fatal(err) }
		if _, err := right.Apply(tx); err != nil { t.Fatal(err) }
	}
	if !bytes.Equal(left.AppHash(), right.AppHash()) { t.Fatal("replicas derived different app hashes") }
}

func TestStateMachineRequiresVerifierAndRejectsBadProof(t *testing.T) {
	if _, err := NewStateMachine("snn-machine-test", nil); !errors.Is(err, ErrAuthorizationVerifierRequired) {
		t.Fatalf("expected verifier requirement, got %v", err)
	}
	m, err := NewStateMachine("snn-machine-test", testAuthorizationVerifier{}); if err != nil { t.Fatal(err) }
	tx := enrollCommand(t, digestByte(0x0f))
	tx[len(tx)-1] = 0x00
	if _, err := m.Apply(tx); err == nil { t.Fatal("invalid proof was accepted") }
	if len(m.AppHash()) == 0 { t.Fatal("empty state hash must still be deterministic") }
}

func TestStateRootsAreDomainSeparatedByWitnessChainID(t *testing.T) {
	left, err := NewStateMachine("snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	right, err := NewStateMachine("snn-machine-test-other", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	if bytes.Equal(left.AppHash(), right.AppHash()) { t.Fatal("empty app hashes must bind the chain ID") }
}


func TestStateMachineAppHashIsIndependentOfValidatorInsertionOrder(t *testing.T) {
	left, right := machine(t), machine(t)
	txA := enrollCommand(t, digestByte(0x31))
	txB := commandEnvelope(t, CommandEnroll, CommandBody{
		ValidatorPublicKey: digestByte(0xbb), SignerInstanceID: "signer-b",
		OperationID: digestByte(0x32), ExpectedStateVersion: 0,
		InitialJournalDigest: func() []byte {
			d, err := CanonicalEmptySignerJournalDigest("snn-machine-test", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
			if err != nil { t.Fatal(err) }
			return d
		}(),
		AuthorizationProof: []byte{0x7f},
	})
	for _, tx := range [][]byte{txA, txB} {
		if _, err := left.Apply(tx); err != nil { t.Fatal(err) }
	}
	for _, tx := range [][]byte{txB, txA} {
		if _, err := right.Apply(tx); err != nil { t.Fatal(err) }
	}
	if !bytes.Equal(left.AppHash(), right.AppHash()) {
		t.Fatal("identical validator records produced different app hashes when inserted in a different order")
	}
}

func TestStateMachineReturnedValuesCannotMutateCommittedState(t *testing.T) {
	m := machine(t)
	tx := enrollCommand(t, digestByte(0x41))
	first, err := m.Apply(tx)
	if err != nil { t.Fatal(err) }
	expectedHash := append([]byte(nil), first.AppHash...)
	expectedCommitment := append([]byte(nil), first.Receipt.RecordCommitment...)

	// Mutating caller-owned input and returned byte slices must not alter stored state.
	tx[len(tx)-1] ^= 0xff
	first.AppHash[0] ^= 0xff
	first.Receipt.OperationID[0] ^= 0xff
	first.Receipt.CommandDigest[0] ^= 0xff
	first.Receipt.RecordCommitment[0] ^= 0xff
	first.Receipt.TransitionDigest[0] ^= 0xff

	record, ok := m.Record(digestByte(0xaa))
	if !ok { t.Fatal("committed record disappeared") }
	record.ValidatorPublicKey[0] ^= 0xff
	record.JournalDigest[0] ^= 0xff
	record.LastTransitionDigest[0] ^= 0xff
	record.LastOperationID[0] ^= 0xff

	if !bytes.Equal(m.AppHash(), expectedHash) {
		t.Fatal("caller mutation changed the committed app hash")
	}
	replayed, err := m.Apply(enrollCommand(t, digestByte(0x41)))
	if err != nil || !replayed.Replayed {
		t.Fatalf("exact retry failed after caller mutation: result=%+v err=%v", replayed, err)
	}
	if !bytes.Equal(replayed.Receipt.RecordCommitment, expectedCommitment) ||
		!bytes.Equal(replayed.AppHash, expectedHash) {
		t.Fatal("caller mutation changed the stored receipt or committed state")
	}
}
