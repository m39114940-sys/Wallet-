package witness

import (
	"bytes"
	"encoding/hex"
	"testing"
)

func fill(b byte) []byte { out := make([]byte, 32); for i := range out { out[i] = b }; return out }

func fixtures() map[uint8]CommandBody {
	base := CommandBody{ValidatorPublicKey: fill(0xaa), SignerInstanceID: "signer-a",
		OperationID: fill(0xbb), ExpectedStateVersion: 0, AuthorizationProof: []byte{1,2,3}}
	return map[uint8]CommandBody{
		CommandEnroll: {ValidatorPublicKey: base.ValidatorPublicKey, SignerInstanceID: base.SignerInstanceID,
			OperationID: base.OperationID, ExpectedStateVersion: 0, InitialJournalDigest: fill(0xcc), AuthorizationProof: base.AuthorizationProof},
		CommandAdvance: {ValidatorPublicKey: base.ValidatorPublicKey, SignerInstanceID: base.SignerInstanceID,
			OperationID: base.OperationID, ExpectedStateVersion: 1, ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
			ExpectedJournalDigest: fill(0xcc), NextJournalDigest: fill(0xdd), AuthorizationProof: base.AuthorizationProof},
		CommandTransfer: {ValidatorPublicKey: base.ValidatorPublicKey, SignerInstanceID: base.SignerInstanceID,
			OperationID: base.OperationID, ExpectedStateVersion: 1, ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
			ExpectedJournalDigest: fill(0xcc), ProposedOwnerSignerInstanceID: "signer-b", AuthorizationProof: base.AuthorizationProof},
		CommandRevoke: {ValidatorPublicKey: base.ValidatorPublicKey, SignerInstanceID: base.SignerInstanceID,
			OperationID: base.OperationID, ExpectedStateVersion: 1, ExpectedOwnerEpoch: 1, ExpectedJournalGeneration: 0,
			ExpectedJournalDigest: fill(0xcc), ReasonCode: 7, AuthorizationProof: base.AuthorizationProof},
		CommandRecover: {ValidatorPublicKey: base.ValidatorPublicKey, SignerInstanceID: base.SignerInstanceID,
			OperationID: base.OperationID, ExpectedStateVersion: 1, ExpectedStateCommitment: fill(0xee),
			ProposedOwnerSignerInstanceID: "signer-b", ProposedOwnershipEpoch: 2, RecoveredJournalGeneration: 3,
			RecoveredJournalDigest: fill(0xdd), RecoveryEvidenceCommitment: fill(0xff), AuthorizationProof: base.AuthorizationProof},
		CommandChallenge: {ValidatorPublicKey: base.ValidatorPublicKey, SignerInstanceID: base.SignerInstanceID,
			OperationID: base.OperationID, ExpectedStateVersion: 1, ExpectedOwnerEpoch: 1,
			ExpectedJournalGeneration: 0, ExpectedJournalDigest: fill(0xcc),
			StartupChallenge: fill(0x99), AuthorizationProof: base.AuthorizationProof},
		CommandReconcile: {ValidatorPublicKey: base.ValidatorPublicKey, SignerInstanceID: base.SignerInstanceID,
			OperationID: base.OperationID, ExpectedStateVersion: 2, ExpectedOwnerEpoch: 1,
			ExpectedJournalGeneration: 0, ExpectedJournalDigest: fill(0xcc),
			StartupChallenge: fill(0x98), ReconciliationDigest: fill(0x97),
			AuthorizationProof: base.AuthorizationProof},
	}
}

func TestAllCommandBodiesRoundTrip(t *testing.T) {
	for tag, input := range fixtures() {
		encoded, err := EncodeCommandBody(tag, input); if err != nil { t.Fatal(err) }
		decoded, err := DecodeCommandBody(tag, encoded); if err != nil { t.Fatalf("tag %d: %v", tag, err) }
		again, err := EncodeCommandBody(tag, decoded); if err != nil { t.Fatal(err) }
		if !bytes.Equal(encoded, again) { t.Fatalf("tag %d did not round-trip", tag) }
	}
}

func TestEnrollGoldenVectorMatchesJavaScriptCodec(t *testing.T) {
	input := CommandBody{ValidatorPublicKey: fill(0xaa), SignerInstanceID: "signer-a",
		OperationID: fill(0xbb), ExpectedStateVersion: 0, InitialJournalDigest: fill(0xcc),
		AuthorizationProof: []byte{1,2,3}}
	got, err := EncodeCommandBody(CommandEnroll, input); if err != nil { t.Fatal(err) }
	want, _ := hex.DecodeString("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa000000087369676e65722d61bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0000000000000000cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc00000003010203")
	if !bytes.Equal(got, want) { t.Fatalf("golden mismatch\n got %x\nwant %x", got, want) }
}

func TestReconcileGoldenVectorMatchesJavaScriptCodec(t *testing.T) {
	input := fixtures()[CommandReconcile]
	got, err := EncodeCommandBody(CommandReconcile, input)
	if err != nil { t.Fatal(err) }
	want, _ := hex.DecodeString("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa000000087369676e65722d61bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb000000000000000200000000000000010000000000000000cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc9898989898989898989898989898989898989898989898989898989898989898979797979797979797979797979797979797979797979797979797979797979700000003010203")
	if !bytes.Equal(got, want) { t.Fatalf("reconcile golden mismatch\n got %x\nwant %x", got, want) }
}

func TestStartupChallengeBodyRejectsZeroNonce(t *testing.T) {
	body := fixtures()[CommandChallenge]
	body.StartupChallenge = make([]byte, HashBytes)
	if _, err := EncodeCommandBody(CommandChallenge, body); err == nil {
		t.Fatal("zero startup challenge was accepted")
	}
	body = fixtures()[CommandChallenge]
	body.StartupChallenge = nil
	if _, err := EncodeCommandBody(CommandChallenge, body); err == nil {
		t.Fatal("missing startup challenge was accepted")
	}
}

func TestReconcileCommandRejectsZeroCommitment(t *testing.T) {
	body := fixtures()[CommandReconcile]
	body.ReconciliationDigest = make([]byte, HashBytes)
	if _, err := EncodeCommandBody(CommandReconcile, body); err == nil {
		t.Fatal("zero reconciliation digest was accepted")
	}
}

func TestRejectMalformedBodies(t *testing.T) {
	for _, tag := range []uint8{0,8,99} {
		if _, err := EncodeCommandBody(tag, CommandBody{}); err == nil { t.Fatalf("accepted tag %d", tag) }
	}
	good, err := EncodeCommandBody(CommandEnroll, fixtures()[CommandEnroll]); if err != nil { t.Fatal(err) }
	for _, bad := range [][]byte{good[:len(good)-1], append(append([]byte(nil), good...), 0)} {
		if _, err := DecodeCommandBody(CommandEnroll, bad); err == nil { t.Fatal("accepted malformed body") }
	}
}

func TestRejectBadIdentifiersAndProofBounds(t *testing.T) {
	v := fixtures()[CommandEnroll]
	v.SignerInstanceID = "bad id"
	if _, err := EncodeCommandBody(CommandEnroll, v); err == nil { t.Fatal("accepted invalid identifier") }
	v = fixtures()[CommandEnroll]; v.AuthorizationProof = nil
	if _, err := EncodeCommandBody(CommandEnroll, v); err == nil { t.Fatal("accepted empty proof") }
}
