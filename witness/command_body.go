package witness

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

const (
	MaxCommandBodyBytes = 16 * 1024
	MaxAuthorizationProofBytes = 4096
	HashBytes = 32
)

const (
	CommandEnroll uint8 = 1
	CommandAdvance uint8 = 2
	CommandTransfer uint8 = 3
	CommandRevoke uint8 = 4
	CommandRecover uint8 = 5
	CommandChallenge uint8 = 6
	CommandReconcile uint8 = 7
)

var ErrNonCanonicalBody = errors.New("non-canonical witness command body")

type CommandBody struct {
	ValidatorPublicKey []byte
	SignerInstanceID string
	OperationID []byte
	ExpectedStateVersion uint64
	InitialJournalDigest []byte
	ExpectedOwnerEpoch uint64
	ExpectedJournalGeneration uint64
	ExpectedJournalDigest []byte
	NextJournalDigest []byte
	ProposedOwnerSignerInstanceID string
	ReasonCode uint16
	ExpectedStateCommitment []byte // nil encodes absent; otherwise exactly 32 bytes
	ProposedOwnershipEpoch uint64
	RecoveredJournalGeneration uint64
	RecoveredJournalDigest []byte
	RecoveryEvidenceCommitment []byte
	StartupChallenge []byte
	ReconciliationDigest []byte
	AuthorizationProof []byte
}

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrNonCanonicalBody, fmt.Sprintf(format, args...))
}

func validIdentifier(s string) bool {
	if len(s) < 1 || len(s) > 128 { return false }
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') || c == '.' || c == '_' || c == ':' || c == '-') {
			return false
		}
	}
	return true
}

func writeU64(w *bytes.Buffer, n uint64) { _ = binary.Write(w, binary.BigEndian, n) }
func writeU16(w *bytes.Buffer, n uint16) { _ = binary.Write(w, binary.BigEndian, n) }
func writeField(w *bytes.Buffer, b []byte) {
	_ = binary.Write(w, binary.BigEndian, uint32(len(b)))
	_, _ = w.Write(b)
}
func checkFixed(name string, b []byte) error {
	if len(b) != HashBytes { return invalid("%s must be %d bytes", name, HashBytes) }
	return nil
}
func checkProof(b []byte) error {
	if len(b) < 1 || len(b) > MaxAuthorizationProofBytes {
		return invalid("authorization proof length is invalid")
	}
	return nil
}

func EncodeCommandBody(tag uint8, c CommandBody) ([]byte, error) {
	if err := checkFixed("validator public key", c.ValidatorPublicKey); err != nil { return nil, err }
	if !validIdentifier(c.SignerInstanceID) { return nil, invalid("invalid signer instance ID") }
	if err := checkFixed("operation ID", c.OperationID); err != nil { return nil, err }
	if err := checkProof(c.AuthorizationProof); err != nil { return nil, err }
	var w bytes.Buffer
	w.Write(c.ValidatorPublicKey)
	writeField(&w, []byte(c.SignerInstanceID))
	w.Write(c.OperationID)
	writeU64(&w, c.ExpectedStateVersion)
	switch tag {
	case CommandEnroll:
		if err := checkFixed("initial journal digest", c.InitialJournalDigest); err != nil { return nil, err }
		w.Write(c.InitialJournalDigest)
	case CommandAdvance:
		if err := checkFixed("expected journal digest", c.ExpectedJournalDigest); err != nil { return nil, err }
		if err := checkFixed("next journal digest", c.NextJournalDigest); err != nil { return nil, err }
		writeU64(&w, c.ExpectedOwnerEpoch); writeU64(&w, c.ExpectedJournalGeneration)
		w.Write(c.ExpectedJournalDigest); w.Write(c.NextJournalDigest)
	case CommandTransfer:
		if err := checkFixed("expected journal digest", c.ExpectedJournalDigest); err != nil { return nil, err }
		if !validIdentifier(c.ProposedOwnerSignerInstanceID) { return nil, invalid("invalid proposed owner ID") }
		writeU64(&w, c.ExpectedOwnerEpoch); writeU64(&w, c.ExpectedJournalGeneration)
		w.Write(c.ExpectedJournalDigest); writeField(&w, []byte(c.ProposedOwnerSignerInstanceID))
	case CommandRevoke:
		if err := checkFixed("expected journal digest", c.ExpectedJournalDigest); err != nil { return nil, err }
		writeU64(&w, c.ExpectedOwnerEpoch); writeU64(&w, c.ExpectedJournalGeneration)
		w.Write(c.ExpectedJournalDigest); writeU16(&w, c.ReasonCode)
	case CommandRecover:
		if c.ExpectedStateCommitment == nil { w.WriteByte(0) } else {
			if err := checkFixed("expected state commitment", c.ExpectedStateCommitment); err != nil { return nil, err }
			w.WriteByte(1); w.Write(c.ExpectedStateCommitment)
		}
		if !validIdentifier(c.ProposedOwnerSignerInstanceID) { return nil, invalid("invalid proposed owner ID") }
		writeField(&w, []byte(c.ProposedOwnerSignerInstanceID))
		writeU64(&w, c.ProposedOwnershipEpoch); writeU64(&w, c.RecoveredJournalGeneration)
		if err := checkFixed("recovered journal digest", c.RecoveredJournalDigest); err != nil { return nil, err }
		if err := checkFixed("recovery evidence commitment", c.RecoveryEvidenceCommitment); err != nil { return nil, err }
		w.Write(c.RecoveredJournalDigest); w.Write(c.RecoveryEvidenceCommitment)
	case CommandChallenge:
		if err := checkFixed("expected journal digest", c.ExpectedJournalDigest); err != nil { return nil, err }
		if err := checkFixed("startup challenge", c.StartupChallenge); err != nil { return nil, err }
		if bytes.Equal(c.StartupChallenge, make([]byte, HashBytes)) { return nil, invalid("startup challenge must be non-zero") }
		writeU64(&w, c.ExpectedOwnerEpoch); writeU64(&w, c.ExpectedJournalGeneration)
		w.Write(c.ExpectedJournalDigest); w.Write(c.StartupChallenge)
	case CommandReconcile:
		if err := checkFixed("expected journal digest", c.ExpectedJournalDigest); err != nil { return nil, err }
		if err := checkFixed("startup challenge", c.StartupChallenge); err != nil { return nil, err }
		if bytes.Equal(c.StartupChallenge, make([]byte, HashBytes)) { return nil, invalid("startup challenge must be non-zero") }
		if err := checkFixed("reconciliation digest", c.ReconciliationDigest); err != nil { return nil, err }
		if bytes.Equal(c.ReconciliationDigest, make([]byte, HashBytes)) { return nil, invalid("reconciliation digest must be non-zero") }
		writeU64(&w, c.ExpectedOwnerEpoch); writeU64(&w, c.ExpectedJournalGeneration)
		w.Write(c.ExpectedJournalDigest); w.Write(c.StartupChallenge); w.Write(c.ReconciliationDigest)
	default:
		return nil, invalid("unknown command tag %d", tag)
	}
	writeField(&w, c.AuthorizationProof)
	if w.Len() > MaxCommandBodyBytes { return nil, invalid("command body exceeds limit") }
	return append([]byte(nil), w.Bytes()...), nil
}

type bodyReader struct { r *bytes.Reader }
func (r bodyReader) fixed(name string) ([]byte, error) {
	b := make([]byte, HashBytes)
	if _, err := io.ReadFull(r.r, b); err != nil { return nil, invalid("truncated %s", name) }
	return b, nil
}
func (r bodyReader) u64(name string) (uint64, error) {
	var n uint64
	if err := binary.Read(r.r, binary.BigEndian, &n); err != nil { return 0, invalid("truncated %s", name) }
	return n, nil
}
func (r bodyReader) u16(name string) (uint16, error) {
	var n uint16
	if err := binary.Read(r.r, binary.BigEndian, &n); err != nil { return 0, invalid("truncated %s", name) }
	return n, nil
}
func (r bodyReader) field(name string, max uint32) ([]byte, error) {
	var n uint32
	if err := binary.Read(r.r, binary.BigEndian, &n); err != nil { return nil, invalid("truncated %s length", name) }
	if n > max || uint64(n) > uint64(r.r.Len()) { return nil, invalid("invalid %s length", name) }
	b := make([]byte, n)
	if _, err := io.ReadFull(r.r, b); err != nil { return nil, invalid("truncated %s", name) }
	return b, nil
}
func (r bodyReader) identifier(name string) (string, error) {
	b, err := r.field(name, 128); if err != nil { return "", err }
	s := string(b); if !validIdentifier(s) { return "", invalid("invalid %s", name) }; return s, nil
}

func DecodeCommandBody(tag uint8, input []byte) (CommandBody, error) {
	var c CommandBody
	if len(input) > MaxCommandBodyBytes { return c, invalid("command body exceeds limit") }
	r := bodyReader{r: bytes.NewReader(input)}
	var err error
	c.ValidatorPublicKey, err = r.fixed("validator public key"); if err != nil { return c, err }
	c.SignerInstanceID, err = r.identifier("signer instance ID"); if err != nil { return c, err }
	c.OperationID, err = r.fixed("operation ID"); if err != nil { return c, err }
	c.ExpectedStateVersion, err = r.u64("expected state version"); if err != nil { return c, err }
	switch tag {
	case CommandEnroll:
		c.InitialJournalDigest, err = r.fixed("initial journal digest")
	case CommandAdvance:
		c.ExpectedOwnerEpoch, err = r.u64("expected owner epoch"); if err != nil { return c, err }
		c.ExpectedJournalGeneration, err = r.u64("expected journal generation"); if err != nil { return c, err }
		c.ExpectedJournalDigest, err = r.fixed("expected journal digest"); if err != nil { return c, err }
		c.NextJournalDigest, err = r.fixed("next journal digest")
	case CommandTransfer:
		c.ExpectedOwnerEpoch, err = r.u64("expected owner epoch"); if err != nil { return c, err }
		c.ExpectedJournalGeneration, err = r.u64("expected journal generation"); if err != nil { return c, err }
		c.ExpectedJournalDigest, err = r.fixed("expected journal digest"); if err != nil { return c, err }
		c.ProposedOwnerSignerInstanceID, err = r.identifier("proposed owner ID")
	case CommandRevoke:
		c.ExpectedOwnerEpoch, err = r.u64("expected owner epoch"); if err != nil { return c, err }
		c.ExpectedJournalGeneration, err = r.u64("expected journal generation"); if err != nil { return c, err }
		c.ExpectedJournalDigest, err = r.fixed("expected journal digest"); if err != nil { return c, err }
		c.ReasonCode, err = r.u16("reason code")
	case CommandRecover:
		var marker [1]byte
		if _, err = r.r.Read(marker[:]); err != nil { return c, invalid("truncated optional marker") }
		if marker[0] == 1 { c.ExpectedStateCommitment, err = r.fixed("expected state commitment") } else if marker[0] != 0 { return c, invalid("invalid optional marker") }
		if err != nil { return c, err }
		c.ProposedOwnerSignerInstanceID, err = r.identifier("proposed owner ID"); if err != nil { return c, err }
		c.ProposedOwnershipEpoch, err = r.u64("proposed ownership epoch"); if err != nil { return c, err }
		c.RecoveredJournalGeneration, err = r.u64("recovered journal generation"); if err != nil { return c, err }
		c.RecoveredJournalDigest, err = r.fixed("recovered journal digest"); if err != nil { return c, err }
		c.RecoveryEvidenceCommitment, err = r.fixed("recovery evidence commitment")
	case CommandChallenge:
		c.ExpectedOwnerEpoch, err = r.u64("expected owner epoch"); if err != nil { return c, err }
		c.ExpectedJournalGeneration, err = r.u64("expected journal generation"); if err != nil { return c, err }
		c.ExpectedJournalDigest, err = r.fixed("expected journal digest"); if err != nil { return c, err }
		c.StartupChallenge, err = r.fixed("startup challenge")
	case CommandReconcile:
		c.ExpectedOwnerEpoch, err = r.u64("expected owner epoch"); if err != nil { return c, err }
		c.ExpectedJournalGeneration, err = r.u64("expected journal generation"); if err != nil { return c, err }
		c.ExpectedJournalDigest, err = r.fixed("expected journal digest"); if err != nil { return c, err }
		c.StartupChallenge, err = r.fixed("startup challenge"); if err != nil { return c, err }
		c.ReconciliationDigest, err = r.fixed("reconciliation digest")
	default:
		return c, invalid("unknown command tag %d", tag)
	}
	if err != nil { return c, err }
	c.AuthorizationProof, err = r.field("authorization proof", MaxAuthorizationProofBytes)
	if err != nil { return c, err }
	if len(c.AuthorizationProof) == 0 { return c, invalid("empty authorization proof") }
	if r.r.Len() != 0 { return c, invalid("trailing bytes") }
	canonical, err := EncodeCommandBody(tag, c)
	if err != nil { return c, err }
	if !bytes.Equal(canonical, input) { return c, ErrNonCanonicalBody }
	return c, nil
}
