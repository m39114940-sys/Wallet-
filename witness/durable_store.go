package witness

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
)

const maxWALFrameBytes = MaxCommandBytes
const MaxWALBytes int64 = 256 * 1024 * 1024
var ErrWALCorrupt = errors.New("witness WAL checksum or record is corrupt")
var ErrWALUnavailable = errors.New("witness WAL is unavailable after a durability error")

// DurableStore is a single-process, append-only WAL adapter for the deterministic
// reference state machine. It is not a replicated database or an external
// anti-rollback anchor. One process must own the file at a time.
type DurableStore struct {
	mu sync.Mutex
	file *os.File
	lockFile *os.File
	lockPath string
	machine *StateMachine
	failed error
}

func cloneStateMachine(source *StateMachine) *StateMachine {
	clone := &StateMachine{
		chainID: source.chainID,
		verifier: source.verifier,
		records: make(map[string]WitnessRecord, len(source.records)),
		operations: make(map[string]operationEntry, len(source.operations)),
		conflicts: make(map[string]conflictEntry, len(source.conflicts)),
	}
	for key, record := range source.records { clone.records[key] = cloneRecord(record) }
	for key, op := range source.operations {
		op.CommandBytes = append([]byte(nil), op.CommandBytes...)
		op.CommandDigest = append([]byte(nil), op.CommandDigest...)
		op.TransitionDigest = append([]byte(nil), op.TransitionDigest...)
		op.RecordCommitment = append([]byte(nil), op.RecordCommitment...)
		op.Receipt = cloneReceipt(op.Receipt)
		clone.operations[key] = op
	}
	for key, conflict := range source.conflicts {
		conflict.CommandBytes = append([]byte(nil), conflict.CommandBytes...)
		conflict.RecordKey = append([]byte(nil), conflict.RecordKey...)
		conflict.OperationID = append([]byte(nil), conflict.OperationID...)
		conflict.FirstCommandDigest = append([]byte(nil), conflict.FirstCommandDigest...)
		conflict.ConflictingCommandDigest = append([]byte(nil), conflict.ConflictingCommandDigest...)
		clone.conflicts[key] = conflict
	}
	return clone
}

func walChecksum(envelope []byte) []byte {
	sum := sha256.Sum256(append([]byte("SNN-WITNESS-WAL-RECORD-v1"), envelope...))
	return sum[:]
}

// OpenDurableStore replays complete, checksummed records. An incomplete final
// frame is treated as a torn append and truncated to the last complete frame;
// a complete frame with a bad checksum or invalid command fails closed.
func OpenDurableStore(path, chainID string, verifier AuthorizationVerifier) (*DurableStore, error) {
	if path == "" { return nil, errors.New("witness WAL path is required") }
	machine, err := NewStateMachine(chainID, verifier)
	if err != nil { return nil, err }
	lockPath := path + ".lock"
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil { return nil, fmt.Errorf("witness WAL is already locked or lock cannot be created: %w", err) }
	if _, err := fmt.Fprintf(lockFile, "pid=%d\n", os.Getpid()); err != nil { _ = lockFile.Close(); _ = os.Remove(lockPath); return nil, err }
	if err := lockFile.Sync(); err != nil { _ = lockFile.Close(); _ = os.Remove(lockPath); return nil, err }
	if existing, statErr := os.Lstat(path); statErr == nil && existing.Mode()&os.ModeSymlink != 0 {
		_ = lockFile.Close(); _ = os.Remove(lockPath)
		return nil, errors.New("witness WAL path must not be a symbolic link")
	} else if statErr != nil && !os.IsNotExist(statErr) {
		_ = lockFile.Close(); _ = os.Remove(lockPath)
		return nil, statErr
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil { _ = lockFile.Close(); _ = os.Remove(lockPath); return nil, err }
	fail := func(e error) (*DurableStore, error) { _ = file.Close(); _ = lockFile.Close(); _ = os.Remove(lockPath); return nil, e }
	info, err := file.Stat()
	if err != nil { return fail(err) }
	if !info.Mode().IsRegular() { return fail(errors.New("witness WAL must be a regular file")) }
	if info.Mode().Perm()&0077 != 0 { return fail(errors.New("witness WAL permissions must not grant group or other access")) }
	if info.Size() > MaxWALBytes { return fail(errors.New("witness WAL exceeds configured size limit; checkpoint/retention is required")) }
	// Persist directory entries for the newly-created WAL and lock before accepting writes.
	dir, err := os.Open(filepath.Dir(path))
	if err != nil { return fail(err) }
	dirSyncErr := dir.Sync()
	dirCloseErr := dir.Close()
	if dirSyncErr != nil { return fail(dirSyncErr) }
	if dirCloseErr != nil { return fail(dirCloseErr) }

	var offset int64
	for {
		var header [4]byte
		n, readErr := io.ReadFull(file, header[:])
		if readErr == io.EOF && n == 0 { break }
		if readErr != nil {
			if readErr == io.ErrUnexpectedEOF || readErr == io.EOF {
				if err := file.Truncate(offset); err != nil { return fail(err) }
				if err := file.Sync(); err != nil { return fail(err) }
				break
			}
			return fail(readErr)
		}
		length := binary.BigEndian.Uint32(header[:])
		if length == 0 || length > maxWALFrameBytes { return fail(fmt.Errorf("%w: invalid frame length at offset %d", ErrWALCorrupt, offset)) }
		payload := make([]byte, 32+int(length))
		if _, err := io.ReadFull(file, payload); err != nil {
			if err == io.ErrUnexpectedEOF || err == io.EOF {
				if truncateErr := file.Truncate(offset); truncateErr != nil { return fail(truncateErr) }
				if syncErr := file.Sync(); syncErr != nil { return fail(syncErr) }
				break
			}
			return fail(err)
		}
		checksum, envelope := payload[:32], payload[32:]
		if !bytes.Equal(checksum, walChecksum(envelope)) {
			return fail(fmt.Errorf("%w: checksum mismatch at offset %d", ErrWALCorrupt, offset))
		}
		result, applyErr := machine.Apply(envelope)
		if applyErr != nil && !result.ConflictRecorded {
			return fail(fmt.Errorf("%w: invalid committed command at offset %d: %v", ErrWALCorrupt, offset, applyErr))
		}
		offset += int64(4 + len(payload))
	}
	if _, err := file.Seek(0, io.SeekEnd); err != nil { return fail(err) }
	return &DurableStore{file: file, lockFile: lockFile, lockPath: lockPath, machine: machine}, nil
}

func (s *DurableStore) Apply(envelope []byte) (ApplyResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed != nil { return ApplyResult{}, fmt.Errorf("%w: %v", ErrWALUnavailable, s.failed) }
	candidate := cloneStateMachine(s.machine)
	result, applyErr := candidate.Apply(envelope)
	if applyErr != nil && !result.ConflictRecorded { return result, applyErr }
	// Exact retries and already-recorded equivocation retries do not grow the WAL.
	if bytes.Equal(candidate.AppHash(), s.machine.AppHash()) { return result, applyErr }

	var frame bytes.Buffer
	_ = binary.Write(&frame, binary.BigEndian, uint32(len(envelope)))
	frame.Write(walChecksum(envelope))
	frame.Write(envelope)
	info, statErr := s.file.Stat()
	if statErr != nil { s.failed = statErr; return ApplyResult{}, fmt.Errorf("%w: stat failed: %v", ErrWALUnavailable, statErr) }
	if info.Size()+int64(frame.Len()) > MaxWALBytes {
		s.failed = errors.New("WAL size limit reached; checkpoint/retention is required")
		return ApplyResult{}, fmt.Errorf("%w: %v", ErrWALUnavailable, s.failed)
	}
	if _, err := s.file.Write(frame.Bytes()); err != nil {
		s.failed = err
		return ApplyResult{}, fmt.Errorf("%w: append failed: %v", ErrWALUnavailable, err)
	}
	if err := s.file.Sync(); err != nil {
		s.failed = err
		return ApplyResult{}, fmt.Errorf("%w: fsync failed: %v", ErrWALUnavailable, err)
	}
	s.machine = candidate
	return result, applyErr
}

func (s *DurableStore) Record(publicKey []byte) (WitnessRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.machine.Record(publicKey)
}

func (s *DurableStore) AppHash() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.machine.AppHash()
}

func (s *DurableStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.file == nil { return nil }
	err := s.file.Close()
	s.file = nil
	if s.lockFile != nil { if closeErr := s.lockFile.Close(); err == nil { err = closeErr }; s.lockFile = nil }
	if s.lockPath != "" {
		lockPath := s.lockPath
		if removeErr := os.Remove(lockPath); err == nil { err = removeErr }
		if dir, openErr := os.Open(filepath.Dir(lockPath)); openErr != nil { if err == nil { err = openErr } } else {
			if syncErr := dir.Sync(); syncErr != nil && err == nil { err = syncErr }
			if closeErr := dir.Close(); closeErr != nil && err == nil { err = closeErr }
		}
		s.lockPath = ""
	}
	return err
}
