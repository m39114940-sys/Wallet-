package witness

import (
	"context"
	"encoding/json"
	"encoding/hex"
	"path/filepath"
	"testing"

	abci "github.com/cometbft/cometbft/abci/types"
)

func TestExperimentalABCIQueryReturnsCurrentCommittedRecordProof(t *testing.T) {
	store, err := OpenBlockStore(filepath.Join(t.TempDir(), "query.wal"), "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	publicKey := digestByte(0xaa)
	empty, err := CanonicalEmptySignerJournalDigest("snn-machine-test", hex.EncodeToString(publicKey))
	if err != nil { t.Fatal(err) }
	enroll := enrollmentFor(t, publicKey, "signer-a", digestByte(0x81))
	if _, err := store.CommitBlock(1, digestByte(0x82), [][]byte{enroll}); err != nil { t.Fatal(err) }
	challenge := digestByte(0x83)
	challengeTx := challengeFor(t, publicKey, "signer-a", digestByte(0x84), 1, 1, 0, empty, challenge)
	if _, err := store.CommitBlock(2, digestByte(0x85), [][]byte{challengeTx}); err != nil { t.Fatal(err) }
	app, err := NewExperimentalABCIApplication(store)
	if err != nil { t.Fatal(err) }

	response, err := app.Query(context.Background(), &abci.RequestQuery{
		Path: "/v1/witness/record",
		Data: publicKey,
		Height: 2,
		Prove: true,
	})
	if err != nil { t.Fatal(err) }
	if response.Code != abci.CodeTypeOK || response.Height != 2 || len(response.Value) == 0 {
		t.Fatalf("unexpected record proof query response: %+v", response)
	}
	var proof WitnessRecordProof
	if err := json.Unmarshal(response.Value, &proof); err != nil { t.Fatal(err) }
	expected := WitnessRecordProofExpectation{
		ChainID: "snn-machine-test", ValidatorPublicKey: publicKey, SignerInstanceID: "signer-a",
		OwnershipEpoch: 1, JournalGeneration: 0, JournalDigest: empty, StartupChallenge: challenge,
	}
	if err := VerifyWitnessRecordProof(proof, expected); err != nil {
		t.Fatalf("ABCI query returned an invalid record proof: %v", err)
	}
}

func TestExperimentalABCIRecordProofQueryFailsClosedForUnsupportedRequests(t *testing.T) {
	store, err := OpenBlockStore(filepath.Join(t.TempDir(), "query.wal"), "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	publicKey := digestByte(0xaa)
	if _, err := store.CommitBlock(1, digestByte(0x91), [][]byte{
		enrollmentFor(t, publicKey, "signer-a", digestByte(0x92)),
	}); err != nil { t.Fatal(err) }
	app, err := NewExperimentalABCIApplication(store)
	if err != nil { t.Fatal(err) }

	requests := []*abci.RequestQuery{
		{Path: "/v1/witness/unknown", Data: publicKey, Height: 1, Prove: true},
		{Path: "/v1/witness/record", Data: publicKey[:31], Height: 1, Prove: true},
		{Path: "/v1/witness/record", Data: digestByte(0xbb), Height: 1, Prove: true},
		{Path: "/v1/witness/record", Data: publicKey, Height: 2, Prove: true},
	}
	for i, request := range requests {
		response, err := app.Query(context.Background(), request)
		if err != nil { t.Fatalf("request %d returned transport error: %v", i, err) }
		if response.Code == abci.CodeTypeOK || len(response.Value) != 0 {
			t.Fatalf("unsupported request %d returned data: %+v", i, response)
		}
	}
}
