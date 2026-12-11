package witness

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
)

var ErrReconciliationCommitmentInvalid = errors.New("invalid Witness startup reconciliation commitment")

// StartupReconciliationCommitmentV1 is the exact, length-delimited v1 snapshot
// committed by CommandReconcile. SignerGeneration is the append-only local
// journal record count; SignerDigest additionally commits intent-to-signed changes.
type StartupReconciliationCommitmentV1 struct {
	ChainID string
	ValidatorPublicKey []byte
	SignerInstanceID string
	GenesisHash []byte
	ChainGeneration uint64
	ChainDigest []byte
	ChainRecordsDigest []byte
	ChainTipHeight uint64
	ChainTipHash []byte
	NodeSafetyGeneration uint64
	NodeSafetyDigest []byte
	NodeSafetyRecordsDigest []byte
	NodeSafetyHeight uint64
	CommittedHeight uint64
	CommittedHash []byte // nil only when CommittedHeight is zero
	SignerGeneration uint64
	SignerDigest []byte
	SignerRecordsDigest []byte
	SignerRecordCount uint64
	Challenge []byte
}

func appendCommitmentField(dst *bytes.Buffer, value []byte) error {
	if uint64(len(value)) > uint64(^uint32(0)) { return ErrReconciliationCommitmentInvalid }
	_ = binary.Write(dst, binary.BigEndian, uint32(len(value)))
	_, _ = dst.Write(value)
	return nil
}

// ComputeStartupReconciliationDigest is byte-compatible with the Node.js
// computeStartupReconciliationDigest helper. It does not establish freshness;
// the resulting digest must be committed by Witness consensus and proven via
// a separately trusted CometBFT light client.
func ComputeStartupReconciliationDigest(v StartupReconciliationCommitmentV1) ([]byte, error) {
	reject := func(reason string) ([]byte, error) {
		return nil, fmt.Errorf("%w: %s", ErrReconciliationCommitmentInvalid, reason)
	}
	if !validChainID(v.ChainID) || !validIdentifier(v.SignerInstanceID) ||
		len(v.ValidatorPublicKey) != HashBytes || len(v.GenesisHash) != HashBytes ||
		len(v.ChainDigest) != HashBytes || len(v.ChainRecordsDigest) != HashBytes ||
		len(v.ChainTipHash) != HashBytes || len(v.NodeSafetyDigest) != HashBytes ||
		len(v.NodeSafetyRecordsDigest) != HashBytes || len(v.SignerDigest) != HashBytes ||
		len(v.SignerRecordsDigest) != HashBytes || len(v.Challenge) != HashBytes ||
		bytes.Equal(v.Challenge, make([]byte, HashBytes)) {
		return reject("identity, fixed-width digest, or challenge is invalid")
	}
	if v.CommittedHeight == 0 {
		if len(v.CommittedHash) != 0 { return reject("committed hash must be absent at height zero") }
	} else if len(v.CommittedHash) != HashBytes {
		return reject("committed hash must be 32 bytes above height zero")
	}
	if v.SignerGeneration != v.SignerRecordCount {
		return reject("v1 signer generation must equal the append-only journal record count")
	}
	var b bytes.Buffer
	_ = binary.Write(&b, binary.BigEndian, uint16(1))
	if err := appendCommitmentField(&b, []byte(v.ChainID)); err != nil { return nil, err }
	b.Write(v.ValidatorPublicKey)
	if err := appendCommitmentField(&b, []byte(v.SignerInstanceID)); err != nil { return nil, err }
	b.Write(v.GenesisHash)
	_ = binary.Write(&b, binary.BigEndian, v.ChainGeneration)
	b.Write(v.ChainDigest)
	b.Write(v.ChainRecordsDigest)
	_ = binary.Write(&b, binary.BigEndian, v.ChainTipHeight)
	b.Write(v.ChainTipHash)
	_ = binary.Write(&b, binary.BigEndian, v.NodeSafetyGeneration)
	b.Write(v.NodeSafetyDigest)
	b.Write(v.NodeSafetyRecordsDigest)
	_ = binary.Write(&b, binary.BigEndian, v.NodeSafetyHeight)
	_ = binary.Write(&b, binary.BigEndian, v.CommittedHeight)
	if v.CommittedHeight == 0 { b.WriteByte(0) } else { b.WriteByte(1); b.Write(v.CommittedHash) }
	_ = binary.Write(&b, binary.BigEndian, v.SignerGeneration)
	b.Write(v.SignerDigest)
	b.Write(v.SignerRecordsDigest)
	_ = binary.Write(&b, binary.BigEndian, v.SignerRecordCount)
	b.Write(v.Challenge)
	return hashDomain("SNN-WITNESS-STARTUP-RECONCILIATION-v1", b.Bytes()), nil
}
