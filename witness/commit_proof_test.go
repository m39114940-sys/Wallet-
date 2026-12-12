package witness

import (
	"bytes"
	"encoding/json"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	"github.com/cometbft/cometbft/types"
)

const proofTestChainID = "snn-witness-proof-test"

func makeCommitProofFixture(t *testing.T, validatorCount, signedCount int) (*types.ValidatorSet, *types.Header, *types.Commit) {
	t.Helper()
	if signedCount > validatorCount {
		t.Fatalf("signedCount %d exceeds validatorCount %d", signedCount, validatorCount)
	}

	privVals := make([]types.MockPV, validatorCount)
	validators := make([]*types.Validator, validatorCount)
	for i := range privVals {
		privVals[i] = types.NewMockPV()
		pubKey, err := privVals[i].GetPubKey()
		if err != nil {
			t.Fatal(err)
		}
		validators[i] = types.NewValidator(pubKey, 100)
	}
	validatorSet := types.NewValidatorSet(validators)

	block := types.MakeBlock(1, nil, &types.Commit{}, nil)
	block.Header.ChainID = proofTestChainID
	block.Header.Time = time.Now().UTC()
	block.Header.ProposerAddress = append([]byte(nil), validatorSet.GetProposer().Address...)
	block.Header.ValidatorsHash = validatorSet.Hash()
	block.Header.NextValidatorsHash = validatorSet.Hash()
	block.Header.ConsensusHash = bytes.Repeat([]byte{0x11}, 32)
	block.Header.AppHash = bytes.Repeat([]byte{0x22}, 32)
	block.Header.LastResultsHash = bytes.Repeat([]byte{0x33}, 32)
	blockIDPartSet, err := block.MakePartSet(1024)
	if err != nil {
		t.Fatal(err)
	}
	blockID := types.BlockID{Hash: block.Hash(), PartSetHeader: blockIDPartSet.Header()}

	signatures := make([]types.CommitSig, validatorSet.Size())
	for i := range signatures {
		signatures[i] = types.NewCommitSigAbsent()
	}
	for i := 0; i < validatorSet.Size() && signedCount > 0; i++ {
		address, validator := validatorSet.GetByIndex(int32(i))
		var signer types.MockPV
		found := false
		for _, candidate := range privVals {
			pubKey, err := candidate.GetPubKey()
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Equal(pubKey.Address(), address) {
				signer = candidate
				found = true
				break
			}
		}
		if !found || validator == nil {
			t.Fatalf("could not find private validator for index %d", i)
		}
		vote, err := types.MakeVote(signer, proofTestChainID, int32(i), 1, 0, cmtproto.PrecommitType, blockID, time.Now().UTC())
		if err != nil {
			t.Fatal(err)
		}
		signatures[i] = vote.CommitSig()
		signedCount--
	}
	if signedCount != 0 {
		t.Fatalf("failed to create requested signatures; %d remain", signedCount)
	}
	commit := &types.Commit{Height: 1, Round: 0, BlockID: blockID, Signatures: signatures}
	return validatorSet, &block.Header, commit
}

func TestVerifyCommitProofAcceptsTrustedQuorum(t *testing.T) {
	vals, header, commit := makeCommitProofFixture(t, 4, 4)
	proof, err := VerifyCommitProof(proofTestChainID, vals, header, commit)
	if err != nil {
		t.Fatalf("VerifyCommitProof rejected valid quorum: %v", err)
	}
	if proof.ChainID != proofTestChainID || proof.Height != 1 || proof.HeaderAppHashHeight != 0 {
		t.Fatalf("unexpected verified proof metadata: %+v", proof)
	}
	if !bytes.Equal(proof.BlockHash, header.Hash()) || !bytes.Equal(proof.ValidatorSetHash, vals.Hash()) {
		t.Fatalf("verified proof hashes do not match trusted inputs")
	}
	if !bytes.Equal(proof.HeaderAppHash, header.AppHash) {
		t.Fatalf("verified app hash does not match header")
	}
}

func TestVerifyCommitProofRejectsInvalidTrustAndCommitInputs(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*types.ValidatorSet, *types.Header, *types.Commit) (string, *types.ValidatorSet)
	}{
		{name: "wrong chain", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { return "wrong-chain", v }},
		{name: "wrong commit height", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { c.Height++; return proofTestChainID, v }},
		{name: "wrong block ID", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { c.BlockID.Hash[0] ^= 0xff; return proofTestChainID, v }},
		{name: "bad signature", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { c.Signatures[0].Signature[0] ^= 0xff; return proofTestChainID, v }},
		{name: "insufficient voting power", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { other, nh, nc := makeCommitProofFixture(t, 4, 2); *h = *nh; *c = *nc; return proofTestChainID, other }},
		{name: "untrusted validator set", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { other, _, _ := makeCommitProofFixture(t, 4, 4); return proofTestChainID, other }},
		{name: "unsupported validator rotation", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { h.NextValidatorsHash = bytes.Repeat([]byte{0x44}, 32); return proofTestChainID, v }},
		{name: "wrong app hash length", mutate: func(v *types.ValidatorSet, h *types.Header, c *types.Commit) (string, *types.ValidatorSet) { h.AppHash = h.AppHash[:31]; return proofTestChainID, v }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			vals, header, commit := makeCommitProofFixture(t, 4, 4)
			chainID, trusted := tc.mutate(vals, header, commit)
			if _, err := VerifyCommitProof(chainID, trusted, header, commit); err == nil {
				t.Fatal("expected invalid proof to be rejected")
			}
		})
	}
}

func TestCommitProofEnvelopeRoundTripAndRejectsNonCanonicalInputs(t *testing.T) {
	vals, header, commit := makeCommitProofFixture(t, 4, 4)
	encoded, err := EncodeCommitProofEnvelope(proofTestChainID, vals, header, commit)
	if err != nil {
		t.Fatalf("EncodeCommitProofEnvelope: %v", err)
	}
	proof, err := DecodeCommitProofEnvelope(encoded, vals)
	if err != nil {
		t.Fatalf("DecodeCommitProofEnvelope rejected encoded proof: %v", err)
	}
	if proof.Height != 1 || proof.ChainID != proofTestChainID {
		t.Fatalf("unexpected decoded proof: %+v", proof)
	}

	var object map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &object); err != nil {
		t.Fatal(err)
	}
	object["unexpected"] = json.RawMessage(`true`)
	withUnknown, _ := json.Marshal(object)
	if _, err := DecodeCommitProofEnvelope(withUnknown, vals); err == nil {
		t.Fatal("accepted unknown envelope field")
	}
	if _, err := DecodeCommitProofEnvelope(append(append([]byte(nil), encoded...), []byte("{}")...), vals); err == nil {
		t.Fatal("accepted trailing JSON value")
	}
	duplicate := bytes.Replace(encoded, []byte(`"version":1`), []byte(`"version":1,"version":1`), 1)
	if _, err := DecodeCommitProofEnvelope(duplicate, vals); err == nil {
		t.Fatal("accepted duplicate/non-canonical JSON field")
	}
	if _, err := DecodeCommitProofEnvelope(append(encoded, bytes.Repeat([]byte(" "), maxCommitProofEnvelopeBytes)...), vals); err == nil {
		t.Fatal("accepted oversized envelope")
	}
	if _, err := DecodeCommitProofEnvelope(encoded, nil); err == nil {
		t.Fatal("accepted missing out-of-band validator set")
	}
	wrongChain := bytes.Replace(encoded, []byte(`"chain_id":"snn-witness-proof-test"`), []byte(`"chain_id":"other-chain"`), 1)
	if _, err := DecodeCommitProofEnvelope(wrongChain, vals); err == nil {
		t.Fatal("accepted envelope chain ID that differs from the header")
	}
	wrongHeight := bytes.Replace(encoded, []byte(`"height":"1"`), []byte(`"height":"2"`), 1)
	if _, err := DecodeCommitProofEnvelope(wrongHeight, vals); err == nil {
		t.Fatal("accepted envelope height that differs from the header and commit")
	}
	originalSetHash := `"validator_set_hash":"` + hex.EncodeToString(vals.Hash()) + `"`
	wrongSetHash := bytes.Replace(encoded, []byte(originalSetHash), []byte(`"validator_set_hash":"`+strings.Repeat("0", 64)+`"`), 1)
	if _, err := DecodeCommitProofEnvelope(wrongSetHash, vals); err == nil {
		t.Fatal("accepted envelope with a different validator-set hash")
	}
	other, _, _ := makeCommitProofFixture(t, 4, 4)
	if _, err := DecodeCommitProofEnvelope(encoded, other); err == nil {
		t.Fatal("accepted proof against a different trusted validator set")
	}
	if strings.Contains(string(encoded), "private") {
		t.Fatal("unexpected private key material in proof envelope")
	}
}
