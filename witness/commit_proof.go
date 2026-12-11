package witness

import (
	"bytes"
	"errors"
	"fmt"

	"github.com/cometbft/cometbft/types"
)

var ErrCommitProofInvalid = errors.New("invalid CometBFT commit proof")

// VerifiedCommitProof is the result of checking a CometBFT commit against an
// explicitly trusted, static validator set. It is evidence for one height;
// it does not bootstrap trust or verify validator-set transitions.
type VerifiedCommitProof struct {
	ChainID          string
	Height           int64
	BlockHash        []byte
	HeaderAppHash       []byte // State hash committed before this block.
	HeaderAppHashHeight int64  // Height whose state is represented by HeaderAppHash.
	ValidatorSetHash []byte
}

// VerifyCommitProof verifies a single CometBFT header and commit against the
// caller-supplied trusted validator set. The set must be anchored out of band.
// Both ValidatorsHash and NextValidatorsHash must match it, deliberately
// restricting this helper to a static validator set. A changing validator set
// requires a separate, verified update/trust chain and must not be inferred
// from an untrusted proof.
func VerifyCommitProof(
	chainID string,
	trustedValidators *types.ValidatorSet,
	header *types.Header,
	commit *types.Commit,
) (VerifiedCommitProof, error) {
	reject := func(reason string) (VerifiedCommitProof, error) {
		return VerifiedCommitProof{}, fmt.Errorf("%w: %s", ErrCommitProofInvalid, reason)
	}
	if chainID == "" || trustedValidators == nil || header == nil || commit == nil {
		return reject("chain ID, trusted validator set, header, and commit are required")
	}
	if err := trustedValidators.ValidateBasic(); err != nil {
		return reject(fmt.Sprintf("trusted validator set is invalid: %v", err))
	}
	if err := header.ValidateBasic(); err != nil {
		return reject(fmt.Sprintf("header is invalid: %v", err))
	}
	if err := commit.ValidateBasic(); err != nil {
		return reject(fmt.Sprintf("commit is invalid: %v", err))
	}
	if header.ChainID != chainID {
		return reject("header chain ID does not match the trusted chain")
	}
	if commit.Height != header.Height {
		return reject("commit height does not match header height")
	}
	if len(header.AppHash) != 32 {
		return reject("witness application hash must be 32 bytes")
	}
	if !commit.BlockID.IsComplete() {
		return reject("commit does not contain a complete block ID")
	}

	trustedSetHash := trustedValidators.Hash()
	if len(trustedSetHash) != 32 ||
		!bytes.Equal(header.ValidatorsHash, trustedSetHash) {
		return reject("header validator hash does not match the trusted validator set")
	}
	if !bytes.Equal(header.NextValidatorsHash, trustedSetHash) {
		return reject("validator-set transition is unsupported by the static-set verifier")
	}

	blockHash := header.Hash()
	if len(blockHash) != 32 || !bytes.Equal(commit.BlockID.Hash, blockHash) {
		return reject("commit block hash does not match the header hash")
	}
	if err := trustedValidators.VerifyCommit(chainID, commit.BlockID, header.Height, commit); err != nil {
		return reject(fmt.Sprintf("commit does not meet the trusted validator quorum: %v", err))
	}

	return VerifiedCommitProof{
		ChainID:          chainID,
		Height:           header.Height,
		BlockHash:        append([]byte(nil), blockHash...),
		HeaderAppHash:       append([]byte(nil), header.AppHash...),
		HeaderAppHashHeight: header.Height - 1,
		ValidatorSetHash: append([]byte(nil), trustedSetHash...),
	}, nil
}
