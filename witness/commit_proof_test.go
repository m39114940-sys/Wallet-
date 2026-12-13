package witness

import (
	"bytes"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/cometbft/cometbft/crypto/ed25519"
	"github.com/cometbft/cometbft/crypto/tmhash"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	cmtversion "github.com/cometbft/cometbft/proto/tendermint/version"
	"github.com/cometbft/cometbft/types"
	"github.com/cometbft/cometbft/version"
)

const proofTestChainID = "snn-witness-proof-test"

// proofFixture is a deterministic, disposable CometBFT validator set used only
// to exercise the static-set commit verifier. Keys are derived from fixed
// labels so every run produces identical hashes and signatures.
type proofFixture struct {
	set  *types.ValidatorSet
	keys map[string]ed25519.PrivKey
}

func newProofFixture(t *testing.T, label string, count int) proofFixture {
	t.Helper()
	keys := make(map[string]ed25519.PrivKey, count)
	validators := make([]*types.Validator, 0, count)
	for i := 0; i < count; i++ {
		priv := ed25519.GenPrivKeyFromSecret([]byte(label + "-validator-" + string(rune('a'+i))))
		keys[string(priv.PubKey().Address())] = priv
		validators = append(validators, types.NewValidator(priv.PubKey(), 10))
	}
	set := types.NewValidatorSet(validators)
	if err := set.ValidateBasic(); err != nil {
		t.Fatalf("fixture validator set invalid: %v", err)
	}
	return proofFixture{set: set, keys: keys}
}

func fixedHash(label string) []byte { return tmhash.Sum([]byte(label)) }

func proofHeader(chainID string, height int64, current, next *types.ValidatorSet) *types.Header {
	return &types.Header{
		Version: cmtversion.Consensus{Block: version.BlockProtocol, App: 1},
		ChainID: chainID,
		Height:  height,
		Time:    time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC),
		LastBlockID: types.BlockID{
			Hash:          fixedHash("last-block"),
			PartSetHeader: types.PartSetHeader{Total: 1, Hash: fixedHash("last-parts")},
		},
		LastCommitHash:     fixedHash("last-commit"),
		DataHash:           fixedHash("data"),
		ValidatorsHash:     current.Hash(),
		NextValidatorsHash: next.Hash(),
		ConsensusHash:      fixedHash("consensus"),
		AppHash:            fixedHash("witness-app-state"),
		LastResultsHash:    fixedHash("last-results"),
		EvidenceHash:       fixedHash("evidence"),
		ProposerAddress:    current.Validators[0].Address,
	}
}

// signCommit produces a precommit for header by the validators of signerSet
// whose index is listed in signers; others are recorded as absent.
func (f proofFixture) signCommit(t *testing.T, chainID string, header *types.Header, signers ...int) *types.Commit {
	t.Helper()
	blockID := types.BlockID{
		Hash:          header.Hash(),
		PartSetHeader: types.PartSetHeader{Total: 1, Hash: fixedHash("block-parts")},
	}
	signing := make(map[int]bool, len(signers))
	for _, idx := range signers {
		signing[idx] = true
	}
	sigs := make([]types.CommitSig, len(f.set.Validators))
	for idx, val := range f.set.Validators {
		if !signing[idx] {
			sigs[idx] = types.NewCommitSigAbsent()
			continue
		}
		ts := header.Time.Add(time.Second)
		vote := &types.Vote{
			Type:             cmtproto.PrecommitType,
			Height:           header.Height,
			Round:            0,
			BlockID:          blockID,
			Timestamp:        ts,
			ValidatorAddress: val.Address,
			ValidatorIndex:   int32(idx),
		}
		sig, err := f.keys[string(val.Address)].Sign(types.VoteSignBytes(chainID, vote.ToProto()))
		if err != nil {
			t.Fatalf("sign vote: %v", err)
		}
		sigs[idx] = types.CommitSig{
			BlockIDFlag:      types.BlockIDFlagCommit,
			ValidatorAddress: val.Address,
			Timestamp:        ts,
			Signature:        sig,
		}
	}
	return &types.Commit{Height: header.Height, Round: 0, BlockID: blockID, Signatures: sigs}
}

func validProof(t *testing.T) (proofFixture, *types.Header, *types.Commit) {
	t.Helper()
	f := newProofFixture(t, "honest", 4)
	header := proofHeader(proofTestChainID, 7, f.set, f.set)
	return f, header, f.signCommit(t, proofTestChainID, header, 0, 1, 2, 3)
}

func expectProofRejected(t *testing.T, err error, fragment string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected rejection containing %q, got success", fragment)
	}
	if !errors.Is(err, ErrCommitProofInvalid) {
		t.Fatalf("expected ErrCommitProofInvalid, got %v", err)
	}
	if fragment != "" && !strings.Contains(err.Error(), fragment) {
		t.Fatalf("expected rejection containing %q, got %v", fragment, err)
	}
}

func TestVerifyCommitProofAcceptsQuorumAndReportsExactFields(t *testing.T) {
	f, header, commit := validProof(t)
	got, err := VerifyCommitProof(proofTestChainID, f.set, header, commit)
	if err != nil {
		t.Fatalf("valid proof rejected: %v", err)
	}
	if got.ChainID != proofTestChainID || got.Height != 7 || got.HeaderAppHashHeight != 6 {
		t.Fatalf("unexpected proof identity: %+v", got)
	}
	if !bytes.Equal(got.BlockHash, header.Hash()) ||
		!bytes.Equal(got.HeaderAppHash, header.AppHash) ||
		!bytes.Equal(got.ValidatorSetHash, f.set.Hash()) {
		t.Fatalf("proof hashes do not match header and trusted set: %+v", got)
	}
	// The result owns its buffers: mutating it must not touch the inputs.
	got.HeaderAppHash[0] ^= 0xff
	got.BlockHash[0] ^= 0xff
	if bytes.Equal(got.HeaderAppHash, header.AppHash) || bytes.Equal(got.BlockHash, commit.BlockID.Hash) {
		t.Fatal("verified proof aliases caller-owned header or commit buffers")
	}
}

func TestVerifyCommitProofQuorumThreshold(t *testing.T) {
	f := newProofFixture(t, "honest", 4)
	header := proofHeader(proofTestChainID, 7, f.set, f.set)
	if _, err := VerifyCommitProof(proofTestChainID, f.set, header, f.signCommit(t, proofTestChainID, header, 0, 1, 2)); err != nil {
		t.Fatalf("3 of 4 equal-power signatures (>2/3) must verify: %v", err)
	}
	_, err := VerifyCommitProof(proofTestChainID, f.set, header, f.signCommit(t, proofTestChainID, header, 0, 1))
	expectProofRejected(t, err, "quorum")
}

func TestVerifyCommitProofRejectsInvalidInputs(t *testing.T) {
	f, header, commit := validProof(t)
	other := newProofFixture(t, "attacker", 4)

	cases := map[string]func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string){
		"nil header": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			return proofTestChainID, f.set, nil, commit, "required"
		},
		"nil commit": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			return proofTestChainID, f.set, header, nil, "required"
		},
		"nil trusted set": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			return proofTestChainID, nil, header, commit, "required"
		},
		"empty chain ID": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			return "", f.set, header, commit, "required"
		},
		"wrong chain ID": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			return "other-chain", f.set, header, commit, "chain ID"
		},
		"wrong commit height": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			c := commit.Clone()
			c.Height = header.Height + 1
			return proofTestChainID, f.set, header, c, "height"
		},
		"incomplete block ID": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			c := commit.Clone()
			c.BlockID.PartSetHeader = types.PartSetHeader{}
			return proofTestChainID, f.set, header, c, "block ID"
		},
		"malformed header": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			h := *header
			h.ProposerAddress = []byte{1, 2, 3}
			return proofTestChainID, f.set, &h, commit, "header is invalid"
		},
		"wrong trusted validator set": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			return proofTestChainID, other.set, header, commit, "trusted validator set"
		},
		"header changed after signing": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			h := *header
			h.AppHash = fixedHash("rewritten-state")
			return proofTestChainID, f.set, &h, commit, "block hash"
		},
		"commit for a different block": func() (string, *types.ValidatorSet, *types.Header, *types.Commit, string) {
			c := commit.Clone()
			c.BlockID.Hash = fixedHash("conflicting-block")
			return proofTestChainID, f.set, header, c, "block hash"
		},
	}
	for name, build := range cases {
		t.Run(name, func(t *testing.T) {
			chainID, set, h, c, fragment := build()
			_, err := VerifyCommitProof(chainID, set, h, c)
			expectProofRejected(t, err, fragment)
		})
	}
}

func TestVerifyCommitProofRejectsBadSignatures(t *testing.T) {
	t.Run("tampered signature", func(t *testing.T) {
		f, header, commit := validProof(t)
		c := commit.Clone()
		c.Signatures[1].Signature = append([]byte(nil), c.Signatures[1].Signature...)
		c.Signatures[1].Signature[0] ^= 0x01
		_, err := VerifyCommitProof(proofTestChainID, f.set, header, c)
		expectProofRejected(t, err, "quorum")
	})
	t.Run("signature by a key outside the trusted set", func(t *testing.T) {
		f, header, commit := validProof(t)
		intruder := ed25519.GenPrivKeyFromSecret([]byte("intruder"))
		c := commit.Clone()
		vote := c.GetVote(2)
		sig, err := intruder.Sign(types.VoteSignBytes(proofTestChainID, vote.ToProto()))
		if err != nil {
			t.Fatal(err)
		}
		c.Signatures[2].Signature = sig
		_, err = VerifyCommitProof(proofTestChainID, f.set, header, c)
		expectProofRejected(t, err, "quorum")
	})
	t.Run("signatures for another chain", func(t *testing.T) {
		f := newProofFixture(t, "honest", 4)
		header := proofHeader(proofTestChainID, 7, f.set, f.set)
		c := f.signCommit(t, "replayed-chain", header, 0, 1, 2, 3)
		_, err := VerifyCommitProof(proofTestChainID, f.set, header, c)
		expectProofRejected(t, err, "quorum")
	})
}

func TestVerifyCommitProofRejectsValidatorSetTransition(t *testing.T) {
	f := newProofFixture(t, "honest", 4)
	next := newProofFixture(t, "rotated", 4)
	header := proofHeader(proofTestChainID, 7, f.set, next.set)
	commit := f.signCommit(t, proofTestChainID, header, 0, 1, 2, 3)
	_, err := VerifyCommitProof(proofTestChainID, f.set, header, commit)
	expectProofRejected(t, err, "transition")
}

func TestVerifyCommitProofRejectsShortAppHash(t *testing.T) {
	f := newProofFixture(t, "honest", 4)
	header := proofHeader(proofTestChainID, 7, f.set, f.set)
	header.AppHash = []byte{1, 2, 3}
	commit := f.signCommit(t, proofTestChainID, header, 0, 1, 2, 3)
	_, err := VerifyCommitProof(proofTestChainID, f.set, header, commit)
	expectProofRejected(t, err, "32 bytes")
}
