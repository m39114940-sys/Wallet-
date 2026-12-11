package witness

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strconv"

	"github.com/cometbft/cometbft/types"
)

const maxCommitProofEnvelopeBytes = 1 << 20

var (
	commitProofChainIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
	commitProofHashPattern   = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type commitProofEnvelopeV1 struct {
	Version          uint8           `json:"version"`
	ChainID          string          `json:"chain_id"`
	Height           string          `json:"height"`
	ValidatorSetHash string          `json:"validator_set_hash"`
	Header           json.RawMessage `json:"header"`
	Commit           json.RawMessage `json:"commit"`
}

// EncodeCommitProofEnvelope creates the versioned JSON transport envelope for
// a single commit. The validator set is supplied out of band and is never
// learned from the untrusted envelope.
func EncodeCommitProofEnvelope(
	chainID string,
	trustedValidators *types.ValidatorSet,
	header *types.Header,
	commit *types.Commit,
) ([]byte, error) {
	if !commitProofChainIDPattern.MatchString(chainID) {
		return nil, fmt.Errorf("%w: invalid proof envelope chain ID", ErrCommitProofInvalid)
	}
	if _, err := VerifyCommitProof(chainID, trustedValidators, header, commit); err != nil {
		return nil, err
	}
	headerJSON, err := json.Marshal(header)
	if err != nil {
		return nil, fmt.Errorf("%w: encode header: %v", ErrCommitProofInvalid, err)
	}
	commitJSON, err := json.Marshal(commit)
	if err != nil {
		return nil, fmt.Errorf("%w: encode commit: %v", ErrCommitProofInvalid, err)
	}
	envelope := commitProofEnvelopeV1{
		Version:          1,
		ChainID:          chainID,
		Height:           strconv.FormatInt(header.Height, 10),
		ValidatorSetHash: hex.EncodeToString(trustedValidators.Hash()),
		Header:           headerJSON,
		Commit:           commitJSON,
	}
	encoded, err := json.Marshal(envelope)
	if err != nil {
		return nil, fmt.Errorf("%w: encode envelope: %v", ErrCommitProofInvalid, err)
	}
	if len(encoded) == 0 || len(encoded) > maxCommitProofEnvelopeBytes {
		return nil, fmt.Errorf("%w: proof envelope exceeds 1 MiB", ErrCommitProofInvalid)
	}
	return encoded, nil
}

// DecodeCommitProofEnvelope strictly decodes and verifies a v1 proof envelope.
// It rejects unknown/duplicate/non-canonical JSON fields and verifies the
// proof against the caller's out-of-band static validator set.
func DecodeCommitProofEnvelope(
	encoded []byte,
	trustedValidators *types.ValidatorSet,
) (VerifiedCommitProof, error) {
	reject := func(reason string) (VerifiedCommitProof, error) {
		return VerifiedCommitProof{}, fmt.Errorf("%w: %s", ErrCommitProofInvalid, reason)
	}
	if len(encoded) == 0 || len(encoded) > maxCommitProofEnvelopeBytes {
		return reject("proof envelope is empty or exceeds 1 MiB")
	}
	var envelope commitProofEnvelopeV1
	if err := decodeCanonicalJSON(encoded, &envelope); err != nil {
		return reject(fmt.Sprintf("envelope JSON is invalid: %v", err))
	}
	if envelope.Version != 1 {
		return reject("unsupported proof envelope version")
	}
	if !commitProofChainIDPattern.MatchString(envelope.ChainID) {
		return reject("invalid proof envelope chain ID")
	}
	if !commitProofHashPattern.MatchString(envelope.ValidatorSetHash) {
		return reject("invalid proof envelope validator-set hash")
	}
	if trustedValidators == nil {
		return reject("trusted validator set is required")
	}
	if err := trustedValidators.ValidateBasic(); err != nil {
		return reject(fmt.Sprintf("trusted validator set is invalid: %v", err))
	}
	if envelope.ValidatorSetHash != hex.EncodeToString(trustedValidators.Hash()) {
		return reject("proof envelope validator-set hash does not match the trusted set")
	}
	height, err := strconv.ParseInt(envelope.Height, 10, 64)
	if err != nil || height < 1 || strconv.FormatInt(height, 10) != envelope.Height {
		return reject("proof envelope height is not a canonical positive int64")
	}
	if len(envelope.Header) == 0 || len(envelope.Commit) == 0 {
		return reject("proof envelope is missing its header or commit")
	}

	var header types.Header
	if err := decodeCanonicalJSON(envelope.Header, &header); err != nil {
		return reject(fmt.Sprintf("header JSON is invalid: %v", err))
	}
	var commit types.Commit
	if err := decodeCanonicalJSON(envelope.Commit, &commit); err != nil {
		return reject(fmt.Sprintf("commit JSON is invalid: %v", err))
	}
	if header.ChainID != envelope.ChainID || header.Height != height || commit.Height != height {
		return reject("proof envelope chain ID or height does not match its header and commit")
	}
	return VerifyCommitProof(envelope.ChainID, trustedValidators, &header, &commit)
}

func decodeCanonicalJSON(encoded []byte, destination any) error {
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return fmt.Errorf("multiple JSON values")
		}
		return err
	}
	canonical, err := json.Marshal(destination)
	if err != nil {
		return err
	}
	if !bytes.Equal(canonical, encoded) {
		return fmt.Errorf("JSON is not in canonical encoding")
	}
	return nil
}
