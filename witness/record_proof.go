package witness

import (
	"bytes"
	"errors"
	"fmt"
	"sort"
)

var ErrRecordProofInvalid = errors.New("invalid Witness record inclusion proof")

type MerkleProofStep struct {
	Sibling []byte `json:"sibling"`
	SiblingOnLeft bool `json:"sibling_on_left"`
}

type WitnessRecordProof struct {
	Version uint8 `json:"version"`
	ChainID string `json:"chain_id"`
	Height uint64 `json:"height,string"`
	Record WitnessRecord `json:"record"`
	Index uint64 `json:"index,string"`
	Total uint64 `json:"total,string"`
	Siblings []MerkleProofStep `json:"siblings"`
	RecordsRoot []byte `json:"records_root"`
	OperationsRoot []byte `json:"operations_root"`
	ConflictsRoot []byte `json:"conflicts_root"`
	AppHash []byte `json:"app_hash"`
}

type WitnessRecordProofExpectation struct {
	ChainID string
	ValidatorPublicKey []byte
	SignerInstanceID string
	OwnershipEpoch uint64
	JournalGeneration uint64
	JournalDigest []byte
	StartupChallenge []byte
	ReconciliationDigest []byte
}

func recordMerkleProof(leaves [][]byte, index int) ([]MerkleProofStep, []byte, error) {
	if len(leaves) == 0 || index < 0 || index >= len(leaves) {
		return nil, nil, fmt.Errorf("%w: record leaf index is outside the tree", ErrRecordProofInvalid)
	}
	level := make([][]byte, len(leaves))
	for i := range leaves { level[i] = append([]byte(nil), leaves[i]...) }
	position := index
	steps := make([]MerkleProofStep, 0, 64)
	for len(level) > 1 {
		if position%2 == 1 {
			steps = append(steps, MerkleProofStep{
				Sibling: append([]byte(nil), level[position-1]...),
				SiblingOnLeft: true,
			})
		} else if position+1 < len(level) {
			steps = append(steps, MerkleProofStep{
				Sibling: append([]byte(nil), level[position+1]...),
				SiblingOnLeft: false,
			})
		}
		next := make([][]byte, 0, (len(level)+1)/2)
		for i := 0; i < len(level); i += 2 {
			if i+1 == len(level) {
				next = append(next, level[i])
				continue
			}
			next = append(next, hashDomain("SNN-WITNESS-MERKLE-NODE-v1", level[i], level[i+1]))
		}
		position /= 2
		level = next
	}
	return steps, append([]byte(nil), level[0]...), nil
}

func (m *StateMachine) recordProofLocked(publicKey []byte) (WitnessRecordProof, error) {
	if len(publicKey) != HashBytes {
		return WitnessRecordProof{}, fmt.Errorf("%w: validator public key must be 32 bytes", ErrRecordProofInvalid)
	}
	key := witnessRecordKeyString(m.chainID, publicKey)
	record, exists := m.records[key]
	if !exists {
		return WitnessRecordProof{}, fmt.Errorf("%w: validator record not found", ErrRecordProofInvalid)
	}
	recordKeys, leaves := m.recordLeavesLocked()
	index := sort.SearchStrings(recordKeys, key)
	if index >= len(recordKeys) || recordKeys[index] != key {
		return WitnessRecordProof{}, fmt.Errorf("%w: validator record index not found", ErrRecordProofInvalid)
	}
	siblings, recordsRoot, err := recordMerkleProof(leaves, index)
	if err != nil { return WitnessRecordProof{}, err }
	expectedRecordsRoot, operationsRoot, conflictsRoot := m.merkleRootsLocked()
	if !bytes.Equal(recordsRoot, expectedRecordsRoot) {
		return WitnessRecordProof{}, fmt.Errorf("%w: records root changed during proof construction", ErrRecordProofInvalid)
	}
	return WitnessRecordProof{
		Version: 1,
		ChainID: m.chainID,
		Record: cloneRecord(record),
		Index: uint64(index),
		Total: uint64(len(leaves)),
		Siblings: siblings,
		RecordsRoot: recordsRoot,
		OperationsRoot: operationsRoot,
		ConflictsRoot: conflictsRoot,
		AppHash: appHashFromRoots(m.chainID, recordsRoot, operationsRoot, conflictsRoot),
	}, nil
}

func (m *StateMachine) recordProof(publicKey []byte) (WitnessRecordProof, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.recordProofLocked(publicKey)
}

func verifyRecordMerklePath(leaf []byte, index, total uint64, siblings []MerkleProofStep) ([]byte, error) {
	if total == 0 || index >= total {
		return nil, fmt.Errorf("%w: invalid Merkle index or total", ErrRecordProofInvalid)
	}
	current := append([]byte(nil), leaf...)
	position := index
	width := total
	stepIndex := 0
	for width > 1 {
		if position%2 == 1 {
			if stepIndex >= len(siblings) || !siblings[stepIndex].SiblingOnLeft ||
				len(siblings[stepIndex].Sibling) != HashBytes {
				return nil, fmt.Errorf("%w: invalid left Merkle sibling", ErrRecordProofInvalid)
			}
			current = hashDomain("SNN-WITNESS-MERKLE-NODE-v1", siblings[stepIndex].Sibling, current)
			stepIndex++
		} else if position+1 < width {
			if stepIndex >= len(siblings) || siblings[stepIndex].SiblingOnLeft ||
				len(siblings[stepIndex].Sibling) != HashBytes {
				return nil, fmt.Errorf("%w: invalid right Merkle sibling", ErrRecordProofInvalid)
			}
			current = hashDomain("SNN-WITNESS-MERKLE-NODE-v1", current, siblings[stepIndex].Sibling)
			stepIndex++
		}
		position /= 2
		width = width/2 + width%2
	}
	if stepIndex != len(siblings) {
		return nil, fmt.Errorf("%w: Merkle proof contains unused siblings", ErrRecordProofInvalid)
	}
	return current, nil
}

func VerifyWitnessRecordProof(proof WitnessRecordProof, expected WitnessRecordProofExpectation) error {
	reject := func(reason string) error {
		return fmt.Errorf("%w: %s", ErrRecordProofInvalid, reason)
	}
	if proof.Version != 1 || proof.Height == 0 || !validChainID(expected.ChainID) ||
		proof.ChainID != expected.ChainID || len(expected.ValidatorPublicKey) != HashBytes ||
		!validIdentifier(expected.SignerInstanceID) || expected.OwnershipEpoch == 0 ||
		len(expected.JournalDigest) != HashBytes || len(expected.StartupChallenge) != HashBytes ||
		bytes.Equal(expected.StartupChallenge, make([]byte, HashBytes)) {
		return reject("proof identity or version is invalid")
	}
	record := proof.Record
	if (record.SchemaVersion != 2 && record.SchemaVersion != 3) || record.ChainID != expected.ChainID ||
		!bytes.Equal(record.ValidatorPublicKey, expected.ValidatorPublicKey) ||
		record.Status != RecordActive || record.OwnerSignerInstanceID != expected.SignerInstanceID ||
		record.OwnershipEpoch != expected.OwnershipEpoch ||
		record.JournalGeneration != expected.JournalGeneration ||
		!bytes.Equal(record.JournalDigest, expected.JournalDigest) ||
		!bytes.Equal(record.StartupChallenge, expected.StartupChallenge) ||
		record.AuditSequence == 0 || record.StartupChallengeSequence != record.AuditSequence ||
		len(record.LastTransitionDigest) != HashBytes || len(record.LastOperationID) != HashBytes ||
		(record.SchemaVersion == 3 && (len(record.ReconciliationDigest) != HashBytes ||
			len(expected.ReconciliationDigest) != HashBytes ||
			bytes.Equal(expected.ReconciliationDigest, make([]byte, HashBytes)) ||
			!bytes.Equal(record.ReconciliationDigest, expected.ReconciliationDigest))) ||
		(record.SchemaVersion == 2 && len(expected.ReconciliationDigest) != 0) {
		return reject("Witness record does not match the expected active owner, journal, or challenge")
	}
	if proof.Total == 0 || proof.Index >= proof.Total ||
		len(proof.RecordsRoot) != HashBytes || len(proof.OperationsRoot) != HashBytes ||
		len(proof.ConflictsRoot) != HashBytes || len(proof.AppHash) != HashBytes {
		return reject("proof tree dimensions or root sizes are invalid")
	}
	key := witnessRecordKey(record.ChainID, record.ValidatorPublicKey)
	leaf := hashDomain("SNN-WITNESS-RECORD-LEAF-v1", key, recordCommitment(record))
	recordsRoot, err := verifyRecordMerklePath(leaf, proof.Index, proof.Total, proof.Siblings)
	if err != nil { return err }
	if !bytes.Equal(recordsRoot, proof.RecordsRoot) {
		return reject("record inclusion path does not reconstruct the records root")
	}
	appHash := appHashFromRoots(proof.ChainID, recordsRoot, proof.OperationsRoot, proof.ConflictsRoot)
	if !bytes.Equal(appHash, proof.AppHash) {
		return reject("record proof roots do not reconstruct the complete Witness AppHash")
	}
	return nil
}
