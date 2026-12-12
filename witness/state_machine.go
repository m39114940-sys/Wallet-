package witness

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"sync"
)

var (
	ErrAuthorizationVerifierRequired = errors.New("witness authorization verifier is required")
	ErrInvalidAuthorization = errors.New("witness authorization proof rejected")
	ErrStateVersionConflict = errors.New("witness state version conflict")
	ErrUnenrolled = errors.New("witness validator is not enrolled")
	ErrAlreadyEnrolled = errors.New("witness validator is already enrolled")
	ErrOwnerMismatch = errors.New("witness signer owner mismatch")
	ErrEpochConflict = errors.New("witness ownership epoch conflict")
	ErrGenerationConflict = errors.New("witness journal generation or digest conflict")
	ErrOperationIDReuse = errors.New("witness operation ID reused with different command bytes")
	ErrRevoked = errors.New("witness validator is revoked")
	ErrRecoveryNotConfigured = errors.New("witness recovery is not configured")
	ErrInitialJournalDigest = errors.New("witness initial journal digest mismatch")
	ErrDigestUnchanged = errors.New("witness journal digest did not change")
	ErrChallengeUnchanged = errors.New("witness startup challenge did not change")
	ErrCounterExhausted = errors.New("witness monotonic counter exhausted")
)

const (
	RecordActive uint8 = 1
	RecordRevoked uint8 = 2
)

// AuthorizationVerifier must be deterministic across every replica and verify
// the exact canonical body/proof under a separately configured authority policy.
type AuthorizationVerifier interface {
	VerifyAuthorization(commandTag uint8, chainID string, canonicalBody, proof []byte) bool
}

type WitnessRecord struct {
	SchemaVersion uint16 `json:"schema_version"`
	ChainID string `json:"chain_id"`
	ValidatorPublicKey []byte `json:"validator_public_key"`
	Status uint8 `json:"status"`
	OwnerSignerInstanceID string `json:"owner_signer_instance_id"`
	OwnershipEpoch uint64 `json:"ownership_epoch,string"`
	JournalGeneration uint64 `json:"journal_generation,string"`
	JournalDigest []byte `json:"journal_digest"`
	AuditSequence uint64 `json:"audit_sequence,string"`
	LastTransitionDigest []byte `json:"last_transition_digest"`
	LastOperationID []byte `json:"last_operation_id"`
	StartupChallenge []byte `json:"startup_challenge,omitempty"`
	StartupChallengeSequence uint64 `json:"startup_challenge_sequence,omitempty,string"`
	ReconciliationDigest []byte `json:"reconciliation_digest,omitempty"`
}

type WitnessReceipt struct {
	OperationID []byte
	CommandDigest []byte
	RecordCommitment []byte
	TransitionDigest []byte
	AuditSequence uint64
	OwnershipEpoch uint64
	JournalGeneration uint64
	Status uint8
}

type ApplyResult struct {
	Receipt WitnessReceipt
	AppHash []byte
	Replayed bool
	ConflictRecorded bool
}

type conflictEntry struct {
	CommandBytes []byte
	RecordKey []byte
	OperationID []byte
	FirstCommandDigest []byte
	ConflictingCommandDigest []byte
}

type operationEntry struct {
	CommandBytes []byte
	CommandDigest []byte
	TransitionDigest []byte
	RecordCommitment []byte
	AuditSequence uint64
	Receipt WitnessReceipt
}

type StateMachine struct {
	mu sync.Mutex
	chainID string
	verifier AuthorizationVerifier
	records map[string]WitnessRecord
	operations map[string]operationEntry
	conflicts map[string]conflictEntry
}

func NewStateMachine(chainID string, verifier AuthorizationVerifier) (*StateMachine, error) {
	if !validChainID(chainID) { return nil, fmt.Errorf("%w: invalid chain ID", ErrNonCanonicalBody) }
	if verifier == nil { return nil, ErrAuthorizationVerifierRequired }
	return &StateMachine{chainID: chainID, verifier: verifier,
		records: make(map[string]WitnessRecord), operations: make(map[string]operationEntry), conflicts: make(map[string]conflictEntry)}, nil
}

func hashDomain(domain string, parts ...[]byte) []byte {
	h := sha256.New()
	_, _ = h.Write([]byte(domain))
	for _, part := range parts { _, _ = h.Write(part) }
	return h.Sum(nil)
}
func u64Bytes(n uint64) []byte { var b [8]byte; binary.BigEndian.PutUint64(b[:], n); return b[:] }
func u32Bytes(n uint32) []byte { var b [4]byte; binary.BigEndian.PutUint32(b[:], n); return b[:] }
func appendField(dst *bytes.Buffer, value []byte) { dst.Write(u32Bytes(uint32(len(value)))); dst.Write(value) }

func witnessRecordKey(chainID string, publicKey []byte) []byte {
	var b bytes.Buffer
	appendField(&b, []byte(chainID)); b.Write(publicKey)
	return hashDomain("SNN-WITNESS-RECORD-KEY-v1", b.Bytes())
}
func witnessRecordKeyString(chainID string, publicKey []byte) string {
	return hex.EncodeToString(witnessRecordKey(chainID, publicKey))
}
func canonicalRecordBytes(r WitnessRecord) []byte {
	var b bytes.Buffer
	_ = binary.Write(&b, binary.BigEndian, r.SchemaVersion)
	appendField(&b, []byte(r.ChainID))
	b.Write(r.ValidatorPublicKey)
	b.WriteByte(r.Status)
	appendField(&b, []byte(r.OwnerSignerInstanceID))
	_ = binary.Write(&b, binary.BigEndian, r.OwnershipEpoch)
	_ = binary.Write(&b, binary.BigEndian, r.JournalGeneration)
	b.Write(r.JournalDigest)
	_ = binary.Write(&b, binary.BigEndian, r.AuditSequence)
	b.Write(r.LastTransitionDigest)
	b.Write(r.LastOperationID)
	// Schema v1/v2 bytes are persisted consensus commitments. Keep them exactly
	// unchanged; CommandChallenge upgrades legacy records to v2, and CommandReconcile
	// upgrades records to v3 by appending the reconciliation digest after v2 fields.
	if r.SchemaVersion == 2 || r.SchemaVersion == 3 {
		b.Write(r.StartupChallenge)
		_ = binary.Write(&b, binary.BigEndian, r.StartupChallengeSequence)
	}
	if r.SchemaVersion == 3 {
		b.Write(r.ReconciliationDigest)
	}
	return b.Bytes()
}
func recordCommitment(r WitnessRecord) []byte {
	return hashDomain("SNN-WITNESS-RECORD-v1", canonicalRecordBytes(r))
}
func transitionDigest(previous, commandDigest []byte, auditSequence uint64, operationID []byte) []byte {
	return hashDomain("SNN-WITNESS-TRANSITION-v1", previous, commandDigest, u64Bytes(auditSequence), operationID)
}
func commandDigest(envelope []byte) []byte {
	return hashDomain("SNN-WITNESS-COMMAND-v1", envelope)
}

func merkleRoot(treeName string, leaves [][]byte) []byte {
	if len(leaves) == 0 { return hashDomain("SNN-WITNESS-MERKLE-EMPTY-v1", []byte(treeName)) }
	level := make([][]byte, len(leaves))
	for i := range leaves { level[i] = append([]byte(nil), leaves[i]...) }
	for len(level) > 1 {
		next := make([][]byte, 0, (len(level)+1)/2)
		for i := 0; i < len(level); i += 2 {
			if i+1 == len(level) { next = append(next, level[i]); continue }
			next = append(next, hashDomain("SNN-WITNESS-MERKLE-NODE-v1", level[i], level[i+1]))
		}
		level = next
	}
	return level[0]
}

func (m *StateMachine) recordLeavesLocked() ([]string, [][]byte) {
	recordKeys := make([]string, 0, len(m.records))
	for key := range m.records { recordKeys = append(recordKeys, key) }
	sort.Strings(recordKeys)
	recordLeaves := make([][]byte, 0, len(recordKeys))
	for _, key := range recordKeys {
		r := m.records[key]
		recordLeaves = append(recordLeaves, hashDomain("SNN-WITNESS-RECORD-LEAF-v1",
			witnessRecordKey(r.ChainID, r.ValidatorPublicKey), recordCommitment(r)))
	}
	return recordKeys, recordLeaves
}

func (m *StateMachine) merkleRootsLocked() ([]byte, []byte, []byte) {
	_, recordLeaves := m.recordLeavesLocked()
	opKeys := make([]string, 0, len(m.operations))
	for key := range m.operations { opKeys = append(opKeys, key) }
	sort.Strings(opKeys)
	opLeaves := make([][]byte, 0, len(opKeys))
	for _, key := range opKeys {
		op := m.operations[key]
		// operation key is recordKey hex + ":" + operationId hex; leaf binds both byte arrays.
		parts := bytes.SplitN([]byte(key), []byte(":"), 2)
		recordKey, _ := hex.DecodeString(string(parts[0]))
		opID, _ := hex.DecodeString(string(parts[1]))
		opLeaves = append(opLeaves, hashDomain("SNN-WITNESS-OP-LEAF-v1",
			recordKey, opID, op.CommandDigest, op.TransitionDigest,
			u64Bytes(op.AuditSequence), op.RecordCommitment))
	}
	conflictKeys := make([]string, 0, len(m.conflicts))
	for key := range m.conflicts { conflictKeys = append(conflictKeys, key) }
	sort.Strings(conflictKeys)
	conflictLeaves := make([][]byte, 0, len(conflictKeys))
	for _, key := range conflictKeys {
		e := m.conflicts[key]
		conflictLeaves = append(conflictLeaves, hashDomain("SNN-WITNESS-CONFLICT-LEAF-v1",
			e.RecordKey, e.OperationID, e.FirstCommandDigest, e.ConflictingCommandDigest))
	}
	return merkleRoot("RECORDS", recordLeaves), merkleRoot("OPERATIONS", opLeaves), merkleRoot("CONFLICTS", conflictLeaves)
}

func appHashFromRoots(chainID string, recordsRoot, operationsRoot, conflictsRoot []byte) []byte {
	var appState bytes.Buffer
	appendField(&appState, []byte(chainID))
	appState.Write(recordsRoot)
	appState.Write(operationsRoot)
	appState.Write(conflictsRoot)
	return hashDomain("SNN-WITNESS-APP-v1", appState.Bytes())
}

func (m *StateMachine) appHashLocked() []byte {
	recordsRoot, operationsRoot, conflictsRoot := m.merkleRootsLocked()
	return appHashFromRoots(m.chainID, recordsRoot, operationsRoot, conflictsRoot)
}

func cloneRecord(r WitnessRecord) WitnessRecord {
	r.ValidatorPublicKey = append([]byte(nil), r.ValidatorPublicKey...)
	r.JournalDigest = append([]byte(nil), r.JournalDigest...)
	r.LastTransitionDigest = append([]byte(nil), r.LastTransitionDigest...)
	r.LastOperationID = append([]byte(nil), r.LastOperationID...)
	r.StartupChallenge = append([]byte(nil), r.StartupChallenge...)
	r.ReconciliationDigest = append([]byte(nil), r.ReconciliationDigest...)
	return r
}
func cloneReceipt(r WitnessReceipt) WitnessReceipt {
	r.OperationID = append([]byte(nil), r.OperationID...)
	r.CommandDigest = append([]byte(nil), r.CommandDigest...)
	r.RecordCommitment = append([]byte(nil), r.RecordCommitment...)
	r.TransitionDigest = append([]byte(nil), r.TransitionDigest...)
	return r
}

func (m *StateMachine) Apply(envelopeBytes []byte) (ApplyResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	envelope, err := DecodeEnvelope(envelopeBytes)
	if err != nil { return ApplyResult{}, err }
	if envelope.ChainID != m.chainID { return ApplyResult{}, fmt.Errorf("%w: wrong chain ID", ErrNonCanonicalBody) }
	body, err := DecodeCommandBody(envelope.CommandTag, envelope.Body)
	if err != nil { return ApplyResult{}, err }
	recordKey := witnessRecordKeyString(envelope.ChainID, body.ValidatorPublicKey)
	opIDHex := hex.EncodeToString(body.OperationID)
	opKey := recordKey + ":" + opIDHex

	if prior, ok := m.operations[opKey]; ok {
		if !bytes.Equal(prior.CommandBytes, envelopeBytes) {
			if !m.verifier.VerifyAuthorization(envelope.CommandTag, envelope.ChainID, envelope.Body, body.AuthorizationProof) {
				return ApplyResult{}, ErrInvalidAuthorization
			}
			conflictingDigest := commandDigest(envelopeBytes)
			conflictKey := opKey + ":" + hex.EncodeToString(conflictingDigest)
			if _, seen := m.conflicts[conflictKey]; !seen {
				m.conflicts[conflictKey] = conflictEntry{
					CommandBytes: append([]byte(nil), envelopeBytes...),
					RecordKey: witnessRecordKey(envelope.ChainID, body.ValidatorPublicKey),
					OperationID: append([]byte(nil), body.OperationID...),
					FirstCommandDigest: append([]byte(nil), prior.CommandDigest...),
					ConflictingCommandDigest: append([]byte(nil), conflictingDigest...),
				}
			}
			return ApplyResult{AppHash: m.appHashLocked(), ConflictRecorded: true}, ErrOperationIDReuse
		}
		return ApplyResult{Receipt: cloneReceipt(prior.Receipt), AppHash: m.appHashLocked(), Replayed: true}, nil
	}

	if envelope.CommandTag == CommandRecover { return ApplyResult{}, ErrRecoveryNotConfigured }
	if !m.verifier.VerifyAuthorization(envelope.CommandTag, envelope.ChainID, envelope.Body, body.AuthorizationProof) {
		return ApplyResult{}, ErrInvalidAuthorization
	}

	current, exists := m.records[recordKey]
	if envelope.CommandTag == CommandEnroll {
		if exists { return ApplyResult{}, ErrAlreadyEnrolled }
		if body.ExpectedStateVersion != 0 { return ApplyResult{}, ErrStateVersionConflict }
		emptyDigest, digestErr := CanonicalEmptySignerJournalDigest(envelope.ChainID, hex.EncodeToString(body.ValidatorPublicKey))
		if digestErr != nil { return ApplyResult{}, digestErr }
		if !bytes.Equal(body.InitialJournalDigest, emptyDigest) { return ApplyResult{}, ErrInitialJournalDigest }
		current = WitnessRecord{
			SchemaVersion: 1, ChainID: envelope.ChainID,
			ValidatorPublicKey: append([]byte(nil), body.ValidatorPublicKey...),
			Status: RecordActive, OwnerSignerInstanceID: body.SignerInstanceID,
			OwnershipEpoch: 1, JournalGeneration: 0,
			JournalDigest: append([]byte(nil), body.InitialJournalDigest...),
			AuditSequence: 1,
		}
	} else {
		if !exists { return ApplyResult{}, ErrUnenrolled }
		if body.ExpectedStateVersion != current.AuditSequence { return ApplyResult{}, ErrStateVersionConflict }
		if current.Status == RecordRevoked { return ApplyResult{}, ErrRevoked }
		if current.Status != RecordActive { return ApplyResult{}, ErrNonCanonicalBody }
		if body.SignerInstanceID != current.OwnerSignerInstanceID { return ApplyResult{}, ErrOwnerMismatch }
		if body.ExpectedOwnerEpoch != current.OwnershipEpoch { return ApplyResult{}, ErrEpochConflict }
		if body.ExpectedJournalGeneration != current.JournalGeneration ||
			!bytes.Equal(body.ExpectedJournalDigest, current.JournalDigest) { return ApplyResult{}, ErrGenerationConflict }
		if current.AuditSequence == ^uint64(0) { return ApplyResult{}, ErrCounterExhausted }
		switch envelope.CommandTag {
		case CommandAdvance:
			if current.JournalGeneration == ^uint64(0) { return ApplyResult{}, ErrCounterExhausted }
			if bytes.Equal(body.NextJournalDigest, current.JournalDigest) { return ApplyResult{}, ErrDigestUnchanged }
			current.JournalGeneration++
			current.JournalDigest = append([]byte(nil), body.NextJournalDigest...)
		case CommandTransfer:
			if body.ProposedOwnerSignerInstanceID == current.OwnerSignerInstanceID { return ApplyResult{}, ErrOwnerMismatch }
			if current.OwnershipEpoch == ^uint64(0) { return ApplyResult{}, ErrCounterExhausted }
			current.OwnerSignerInstanceID = body.ProposedOwnerSignerInstanceID
			current.OwnershipEpoch++
		case CommandRevoke:
			current.Status = RecordRevoked
		case CommandChallenge:
			if len(body.StartupChallenge) != HashBytes || bytes.Equal(body.StartupChallenge, make([]byte, HashBytes)) {
				return ApplyResult{}, ErrNonCanonicalBody
			}
			if bytes.Equal(body.StartupChallenge, current.StartupChallenge) { return ApplyResult{}, ErrChallengeUnchanged }
			if current.SchemaVersion < 2 { current.SchemaVersion = 2 }
			current.StartupChallenge = append([]byte(nil), body.StartupChallenge...)
			current.StartupChallengeSequence = current.AuditSequence + 1
			if current.SchemaVersion == 3 { current.ReconciliationDigest = make([]byte, HashBytes) }
		case CommandReconcile:
			if len(body.StartupChallenge) != HashBytes || bytes.Equal(body.StartupChallenge, make([]byte, HashBytes)) ||
				len(body.ReconciliationDigest) != HashBytes ||
				bytes.Equal(body.ReconciliationDigest, make([]byte, HashBytes)) {
				return ApplyResult{}, ErrNonCanonicalBody
			}
			if bytes.Equal(body.StartupChallenge, current.StartupChallenge) { return ApplyResult{}, ErrChallengeUnchanged }
			current.SchemaVersion = 3
			current.StartupChallenge = append([]byte(nil), body.StartupChallenge...)
			current.StartupChallengeSequence = current.AuditSequence + 1
			current.ReconciliationDigest = append([]byte(nil), body.ReconciliationDigest...)
		default:
			return ApplyResult{}, ErrNonCanonicalBody
		}
		// Any later state transition invalidates the v3 startup snapshot. Keep the
		// schema version and committed field layout, but zero the authorization digest.
		if current.SchemaVersion == 3 && envelope.CommandTag != CommandReconcile {
			current.ReconciliationDigest = make([]byte, HashBytes)
			if envelope.CommandTag != CommandChallenge {
				current.StartupChallenge = make([]byte, HashBytes)
				current.StartupChallengeSequence = 0
			}
		}
		current.AuditSequence++
	}

	cmdDigest := commandDigest(envelopeBytes)
	previousTransition := current.LastTransitionDigest
	if len(previousTransition) == 0 { previousTransition = make([]byte, 32) }
	transition := transitionDigest(previousTransition, cmdDigest, current.AuditSequence, body.OperationID)
	current.LastTransitionDigest = transition
	current.LastOperationID = append([]byte(nil), body.OperationID...)
	commitment := recordCommitment(current)
	receipt := WitnessReceipt{
		OperationID: append([]byte(nil), body.OperationID...),
		CommandDigest: cmdDigest, RecordCommitment: commitment,
		TransitionDigest: transition, AuditSequence: current.AuditSequence,
		OwnershipEpoch: current.OwnershipEpoch,
		JournalGeneration: current.JournalGeneration, Status: current.Status,
	}
	entry := operationEntry{
		CommandBytes: append([]byte(nil), envelopeBytes...),
		CommandDigest: append([]byte(nil), cmdDigest...),
		TransitionDigest: append([]byte(nil), transition...),
		RecordCommitment: append([]byte(nil), commitment...),
		AuditSequence: current.AuditSequence, Receipt: cloneReceipt(receipt),
	}
	m.records[recordKey] = cloneRecord(current)
	m.operations[opKey] = entry
	return ApplyResult{Receipt: cloneReceipt(receipt), AppHash: m.appHashLocked()}, nil
}

func (m *StateMachine) Record(validatorPublicKey []byte) (WitnessRecord, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := witnessRecordKeyString(m.chainID, validatorPublicKey)
	r, ok := m.records[key]
	if !ok { return WitnessRecord{}, false }
	return cloneRecord(r), true
}

func (m *StateMachine) AppHash() []byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.appHashLocked()
}
