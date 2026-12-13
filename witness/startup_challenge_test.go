package witness

import (
	"bytes"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
)

func enrollmentFor(t *testing.T, publicKey []byte, signerID string, operationID []byte) []byte {
	t.Helper()
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { t.Fatal(err) }
	return commandEnvelope(t, CommandEnroll, CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: signerID,
		OperationID: operationID,
		ExpectedStateVersion: 0,
		InitialJournalDigest: empty,
		AuthorizationProof: []byte{0x7f},
	})
}

func challengeFor(t *testing.T, publicKey []byte, signerID string, operationID []byte,
	expectedStateVersion, ownerEpoch, journalGeneration uint64,
	journalDigest, challenge []byte) []byte {
	t.Helper()
	return commandEnvelope(t, CommandChallenge, CommandBody{
		ValidatorPublicKey: publicKey,
		SignerInstanceID: signerID,
		OperationID: operationID,
		ExpectedStateVersion: expectedStateVersion,
		ExpectedOwnerEpoch: ownerEpoch,
		ExpectedJournalGeneration: journalGeneration,
		ExpectedJournalDigest: journalDigest,
		StartupChallenge: challenge,
		AuthorizationProof: []byte{0x7f},
	})
}

func TestStartupChallengeIsCommittedAndExactRetryIsIdempotent(t *testing.T) {
	m := machine(t)
	publicKey := digestByte(0xaa)
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { t.Fatal(err) }
	if _, err := m.Apply(enrollmentFor(t, publicKey, "signer-a", digestByte(0x11))); err != nil { t.Fatal(err) }

	challenge := digestByte(0x44)
	tx := challengeFor(t, publicKey, "signer-a", digestByte(0x12), 1, 1, 0, empty, challenge)
	first, err := m.Apply(tx)
	if err != nil { t.Fatal(err) }
	if first.Receipt.AuditSequence != 2 || first.Receipt.OwnershipEpoch != 1 ||
		first.Receipt.JournalGeneration != 0 || first.Receipt.Status != RecordActive {
		t.Fatalf("unexpected challenge receipt: %+v", first.Receipt)
	}
	second, err := m.Apply(tx)
	if err != nil || !second.Replayed || !bytes.Equal(first.AppHash, second.AppHash) {
		t.Fatalf("exact challenge retry changed state: %+v %v", second, err)
	}
	record, ok := m.Record(publicKey)
	if !ok || record.SchemaVersion != 2 ||
		!bytes.Equal(record.StartupChallenge, challenge) ||
		record.StartupChallengeSequence != record.AuditSequence ||
		record.JournalGeneration != 0 || !bytes.Equal(record.JournalDigest, empty) {
		t.Fatalf("startup challenge was not bound to the active record: %+v", record)
	}
}

func TestStartupChallengeRejectsStaleOwnerDigestAndReusedNonce(t *testing.T) {
	m := machine(t)
	publicKey := digestByte(0xaa)
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { t.Fatal(err) }
	if _, err := m.Apply(enrollmentFor(t, publicKey, "signer-a", digestByte(0x21))); err != nil { t.Fatal(err) }
	challenge := digestByte(0x45)
	if _, err := m.Apply(challengeFor(t, publicKey, "signer-a", digestByte(0x22), 1, 1, 0, empty, challenge)); err != nil {
		t.Fatal(err)
	}

	stale := challengeFor(t, publicKey, "signer-a", digestByte(0x23), 1, 1, 0, empty, digestByte(0x46))
	if _, err := m.Apply(stale); !errors.Is(err, ErrStateVersionConflict) {
		t.Fatalf("expected stale state version rejection, got %v", err)
	}
	reused := challengeFor(t, publicKey, "signer-a", digestByte(0x24), 2, 1, 0, empty, challenge)
	if _, err := m.Apply(reused); !errors.Is(err, ErrChallengeUnchanged) {
		t.Fatalf("expected challenge reuse rejection, got %v", err)
	}
	wrongOwner := challengeFor(t, publicKey, "signer-b", digestByte(0x25), 2, 1, 0, empty, digestByte(0x47))
	if _, err := m.Apply(wrongOwner); !errors.Is(err, ErrOwnerMismatch) {
		t.Fatalf("expected owner mismatch, got %v", err)
	}
	wrongDigest := challengeFor(t, publicKey, "signer-a", digestByte(0x26), 2, 1, 0, digestByte(0x99), digestByte(0x48))
	if _, err := m.Apply(wrongDigest); !errors.Is(err, ErrGenerationConflict) {
		t.Fatalf("expected journal digest mismatch, got %v", err)
	}
}

func TestSchemaVersionOneRecordEncodingRemainsByteForByteStable(t *testing.T) {
	record := WitnessRecord{
		SchemaVersion: 1,
		ChainID: "c",
		ValidatorPublicKey: digestByte(0xaa),
		Status: RecordActive,
		OwnerSignerInstanceID: "s",
		OwnershipEpoch: 1,
		JournalGeneration: 0,
		JournalDigest: digestByte(0xcc),
		AuditSequence: 1,
		LastTransitionDigest: digestByte(0xdd),
		LastOperationID: digestByte(0xee),
		StartupChallenge: digestByte(0x55),
		StartupChallengeSequence: 9,
	}
	wantHex := "0001" + "00000001" + "63" + strings.Repeat("aa", 32) +
		"01" + "00000001" + "73" + "0000000000000001" +
		"0000000000000000" + strings.Repeat("cc", 32) +
		"0000000000000001" + strings.Repeat("dd", 32) + strings.Repeat("ee", 32)
	want, err := hex.DecodeString(wantHex)
	if err != nil { t.Fatal(err) }
	if got := canonicalRecordBytes(record); !bytes.Equal(got, want) {
		t.Fatalf("schema-v1 record encoding changed\n got %x\nwant %x", got, want)
	}
}
