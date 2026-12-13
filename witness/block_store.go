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

var (
	ErrBlockHeight = errors.New("witness block height is not the next committed height")
	ErrBlockConflict = errors.New("witness block height conflicts with an existing commit")
	ErrBlockCommitUnavailable = errors.New("witness block store is unavailable after a durability error")
	ErrBlockPending = errors.New("witness block has no finalized pending candidate")
)

const (
	blockWALVersion uint16 = 1
	maxBlockTransactions = 1024
	maxBlockWALFrameBytes = MaxCommandBytes*maxBlockTransactions + 4096
)

var blockWALMagic = []byte("SNN-WITNESS-BLOCK")

type BlockTxResult struct {
	Code uint32
	ConflictRecorded bool
}

type BlockCommit struct {
	Height uint64
	BlockID []byte
	PreviousAppHash []byte
	AppHash []byte
	Results []BlockTxResult
}

type pendingBlock struct {
	height uint64
	blockID []byte
	previousHash []byte
	transactions [][]byte
	machine *StateMachine
	results []BlockTxResult
}

type BlockStore struct {
	mu sync.Mutex
	file *os.File
	lockFile *os.File
	lockPath string
	chainID string
	machine *StateMachine
	height uint64
	blockID []byte
	lastTransactions [][]byte
	lastPreviousAppHash []byte
	lastResults []BlockTxResult
	commitRetry bool
	pending *pendingBlock
	failed error
}

func cloneTransactions(txs [][]byte) [][]byte {
	out := make([][]byte, len(txs))
	for i := range txs { out[i] = append([]byte(nil), txs[i]...) }
	return out
}

func equalTransactions(a, b [][]byte) bool {
	if len(a) != len(b) { return false }
	for i := range a { if !bytes.Equal(a[i], b[i]) { return false } }
	return true
}

func encodeBlockBatch(chainID string, height uint64, blockID, previousHash []byte, txs [][]byte, appHash []byte) ([]byte, error) {
	if !validChainID(chainID) || height == 0 || len(blockID) != 32 || len(previousHash) != 32 || len(appHash) != 32 {
		return nil, errors.New("invalid witness block commit metadata")
	}
	if len(txs) > maxBlockTransactions { return nil, errors.New("witness block transaction count exceeds limit") }
	var b bytes.Buffer
	b.Write(blockWALMagic)
	_ = binary.Write(&b, binary.BigEndian, blockWALVersion)
	writeBlockField(&b, []byte(chainID))
	_ = binary.Write(&b, binary.BigEndian, height)
	writeBlockField(&b, blockID)
	b.Write(previousHash)
	_ = binary.Write(&b, binary.BigEndian, uint32(len(txs)))
	for _, tx := range txs {
		if len(tx) == 0 || len(tx) > MaxCommandBytes { return nil, errors.New("invalid witness transaction size") }
		writeBlockField(&b, tx)
	}
	b.Write(appHash)
	if b.Len() > maxBlockWALFrameBytes { return nil, errors.New("witness block WAL frame exceeds limit") }
	return b.Bytes(), nil
}

func writeBlockField(b *bytes.Buffer, value []byte) {
	_ = binary.Write(b, binary.BigEndian, uint32(len(value)))
	b.Write(value)
}

func readBlockField(r *bytes.Reader, min, max uint32) ([]byte, error) {
	var n uint32
	if err := binary.Read(r, binary.BigEndian, &n); err != nil { return nil, err }
	if n < min || n > max || uint64(n) > uint64(r.Len()) { return nil, errors.New("invalid witness block WAL field length") }
	out := make([]byte, n)
	if _, err := io.ReadFull(r, out); err != nil { return nil, err }
	return out, nil
}

func blockWALChecksum(payload []byte) []byte {
	sum := sha256.Sum256(append([]byte("SNN-WITNESS-BLOCK-WAL-v1"), payload...))
	return sum[:]
}

func applyBlockCandidate(source *StateMachine, txs [][]byte) (*StateMachine, []BlockTxResult, error) {
	candidate := cloneStateMachine(source)
	results := make([]BlockTxResult, len(txs))
	for i, tx := range txs {
		result, err := candidate.Apply(tx)
		if err == nil { results[i] = BlockTxResult{}; continue }
		if result.ConflictRecorded {
			results[i] = BlockTxResult{Code: 2, ConflictRecorded: true}
			continue
		}
		// Rejected commands have deterministic results and do not mutate the state machine.
		results[i] = BlockTxResult{Code: 1}
	}
	return candidate, results, nil
}

func (s *BlockStore) replayPayload(payload []byte) error {
	r := bytes.NewReader(payload)
	magic := make([]byte, len(blockWALMagic))
	if _, err := io.ReadFull(r, magic); err != nil || !bytes.Equal(magic, blockWALMagic) { return ErrWALCorrupt }
	var version uint16
	if err := binary.Read(r, binary.BigEndian, &version); err != nil || version != blockWALVersion { return ErrWALCorrupt }
	chain, err := readBlockField(r, 1, 128); if err != nil || string(chain) != s.chainID { return ErrWALCorrupt }
	var height uint64
	if err := binary.Read(r, binary.BigEndian, &height); err != nil || height != s.height+1 { return ErrWALCorrupt }
	blockID, err := readBlockField(r, 32, 32); if err != nil { return ErrWALCorrupt }
	previous := make([]byte, 32)
	if _, err := io.ReadFull(r, previous); err != nil || !bytes.Equal(previous, s.machine.AppHash()) { return ErrWALCorrupt }
	var count uint32
	if err := binary.Read(r, binary.BigEndian, &count); err != nil || count > maxBlockTransactions { return ErrWALCorrupt }
	txs := make([][]byte, count)
	for i := range txs {
		txs[i], err = readBlockField(r, 1, MaxCommandBytes)
		if err != nil { return ErrWALCorrupt }
	}
	expected := make([]byte, 32)
	if _, err := io.ReadFull(r, expected); err != nil || r.Len() != 0 { return ErrWALCorrupt }
	candidate, results, err := applyBlockCandidate(s.machine, txs)
	if err != nil || !bytes.Equal(candidate.AppHash(), expected) { return ErrWALCorrupt }
	s.machine = candidate
	s.height = height
	s.blockID = append([]byte(nil), blockID...)
	s.lastTransactions = cloneTransactions(txs)
	s.lastPreviousAppHash = append([]byte(nil), previous...)
	s.lastResults = append([]BlockTxResult(nil), results...)
	return nil
}

// OpenBlockStore opens a single-process reference block WAL. Every committed
// height is one checksummed frame; the frame is fsynced before state publication.
func OpenBlockStore(path, chainID string, verifier AuthorizationVerifier) (*BlockStore, error) {
	if path == "" { return nil, errors.New("witness block WAL path is required") }
	machine, err := NewStateMachine(chainID, verifier)
	if err != nil { return nil, err }
	lockPath := path + ".lock"
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil { return nil, fmt.Errorf("witness block WAL is locked or unavailable: %w", err) }
	cleanupLock := func() { _ = lockFile.Close(); _ = os.Remove(lockPath) }
	if _, err := fmt.Fprintf(lockFile, "pid=%d\n", os.Getpid()); err != nil { cleanupLock(); return nil, err }
	if err := lockFile.Sync(); err != nil { cleanupLock(); return nil, err }
	if info, statErr := os.Lstat(path); statErr == nil && info.Mode()&os.ModeSymlink != 0 {
		cleanupLock(); return nil, errors.New("witness block WAL must not be a symbolic link")
	} else if statErr != nil && !os.IsNotExist(statErr) { cleanupLock(); return nil, statErr }
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil { cleanupLock(); return nil, err }
	fail := func(e error) (*BlockStore, error) { _ = file.Close(); cleanupLock(); return nil, e }
	info, err := file.Stat()
	if err != nil { return fail(err) }
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 { return fail(errors.New("witness block WAL must be a private regular file")) }
	if info.Size() > MaxWALBytes { return fail(errors.New("witness block WAL exceeds configured size limit")) }
	dir, err := os.Open(filepath.Dir(path))
	if err != nil { return fail(err) }
	dirSyncErr, dirCloseErr := dir.Sync(), dir.Close()
	if dirSyncErr != nil { return fail(dirSyncErr) }; if dirCloseErr != nil { return fail(dirCloseErr) }

	store := &BlockStore{file:file, lockFile:lockFile, lockPath:lockPath, chainID:chainID, machine:machine}
	var offset int64
	for {
		var header [4]byte
		n, readErr := io.ReadFull(file, header[:])
		if readErr == io.EOF && n == 0 { break }
		if readErr != nil {
			if readErr == io.EOF || readErr == io.ErrUnexpectedEOF {
				if err := file.Truncate(offset); err != nil { return fail(err) }
				if err := file.Sync(); err != nil { return fail(err) }
				break
			}
			return fail(readErr)
		}
		length := binary.BigEndian.Uint32(header[:])
		if length == 0 || length > maxBlockWALFrameBytes { return fail(fmt.Errorf("%w: invalid block frame length", ErrWALCorrupt)) }
		payload := make([]byte, int(length)+32)
		if _, err := io.ReadFull(file, payload); err != nil {
			if err == io.EOF || err == io.ErrUnexpectedEOF {
				if err := file.Truncate(offset); err != nil { return fail(err) }
				if err := file.Sync(); err != nil { return fail(err) }
				break
			}
			return fail(err)
		}
		if !bytes.Equal(payload[:32], blockWALChecksum(payload[32:])) { return fail(ErrWALCorrupt) }
		if err := store.replayPayload(payload[32:]); err != nil { return fail(err) }
		offset += int64(4+len(payload))
	}
	if _, err := file.Seek(0, io.SeekEnd); err != nil { return fail(err) }
	return store, nil
}

// StageBlock evaluates a decided CometBFT block against a clone of committed
// state. It returns the candidate AppHash for ResponseFinalizeBlock but does
// not write the WAL or publish state. A restart therefore discards this stage.
func (s *BlockStore) StageBlock(height uint64, blockID []byte, txs [][]byte) (BlockCommit, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed != nil { return BlockCommit{}, fmt.Errorf("%w: %v", ErrBlockCommitUnavailable, s.failed) }
	s.commitRetry = false
	if height == s.height && height != 0 && bytes.Equal(blockID, s.blockID) && equalTransactions(txs, s.lastTransactions) {
		s.commitRetry = true
		return BlockCommit{Height:s.height, BlockID:append([]byte(nil), s.blockID...), PreviousAppHash:append([]byte(nil), s.lastPreviousAppHash...), AppHash:s.machine.AppHash(), Results:append([]BlockTxResult(nil), s.lastResults...)}, nil
	}
	if height != s.height+1 { return BlockCommit{}, ErrBlockHeight }
	if len(blockID) != 32 || len(txs) > maxBlockTransactions { return BlockCommit{}, errors.New("invalid witness block metadata") }
	if s.pending != nil {
		if s.pending.height == height && bytes.Equal(s.pending.blockID, blockID) && equalTransactions(s.pending.transactions, txs) {
			return BlockCommit{Height:height, BlockID:append([]byte(nil), blockID...), PreviousAppHash:append([]byte(nil), s.pending.previousHash...), AppHash:s.pending.machine.AppHash(), Results:append([]BlockTxResult(nil), s.pending.results...)}, nil
		}
		return BlockCommit{}, ErrBlockConflict
	}
	previous := s.machine.AppHash()
	candidate, results, err := applyBlockCandidate(s.machine, txs)
	if err != nil { return BlockCommit{}, err }
	if _, err := encodeBlockBatch(s.chainID, height, blockID, previous, txs, candidate.AppHash()); err != nil { return BlockCommit{}, err }
	s.pending = &pendingBlock{height:height, blockID:append([]byte(nil), blockID...), previousHash:previous, transactions:cloneTransactions(txs), machine:candidate, results:results}
	return BlockCommit{Height:height, BlockID:append([]byte(nil), blockID...), PreviousAppHash:previous, AppHash:candidate.AppHash(), Results:append([]BlockTxResult(nil), results...)}, nil
}

// CommitPending durably publishes the candidate previously returned by
// StageBlock. The complete block is one checksummed WAL frame and is fsynced
// before the in-memory committed state changes.
func (s *BlockStore) CommitPending() (BlockCommit, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed != nil { return BlockCommit{}, fmt.Errorf("%w: %v", ErrBlockCommitUnavailable, s.failed) }
	if s.pending == nil {
		if s.commitRetry && s.height > 0 {
			s.commitRetry = false
			return BlockCommit{Height:s.height, BlockID:append([]byte(nil), s.blockID...), PreviousAppHash:append([]byte(nil), s.lastPreviousAppHash...), AppHash:s.machine.AppHash(), Results:append([]BlockTxResult(nil), s.lastResults...)}, nil
		}
		return BlockCommit{}, ErrBlockPending
	}
	s.commitRetry = false
	p := s.pending
	if !bytes.Equal(p.previousHash, s.machine.AppHash()) { return BlockCommit{}, ErrBlockConflict }
	appHash := p.machine.AppHash()
	payload, err := encodeBlockBatch(s.chainID, p.height, p.blockID, p.previousHash, p.transactions, appHash)
	if err != nil { return BlockCommit{}, err }
	frame := make([]byte, 4+32+len(payload))
	binary.BigEndian.PutUint32(frame[:4], uint32(len(payload)))
	copy(frame[4:36], blockWALChecksum(payload))
	copy(frame[36:], payload)
	info, err := s.file.Stat()
	if err != nil { s.failed = err; return BlockCommit{}, fmt.Errorf("%w: stat failed", ErrBlockCommitUnavailable) }
	if info.Size()+int64(len(frame)) > MaxWALBytes {
		s.failed = errors.New("block WAL size limit reached; checkpoint/retention is required")
		return BlockCommit{}, fmt.Errorf("%w: %v", ErrBlockCommitUnavailable, s.failed)
	}
	if _, err := s.file.Write(frame); err != nil { s.failed = err; return BlockCommit{}, fmt.Errorf("%w: append failed", ErrBlockCommitUnavailable) }
	if err := s.file.Sync(); err != nil { s.failed = err; return BlockCommit{}, fmt.Errorf("%w: fsync failed", ErrBlockCommitUnavailable) }
	s.machine, s.height = p.machine, p.height
	s.blockID, s.lastTransactions = append([]byte(nil), p.blockID...), cloneTransactions(p.transactions)
	s.lastPreviousAppHash = append([]byte(nil), p.previousHash...)
	s.lastResults = append([]BlockTxResult(nil), p.results...)
	s.pending = nil
	return BlockCommit{Height:s.height, BlockID:append([]byte(nil), s.blockID...), PreviousAppHash:append([]byte(nil), p.previousHash...), AppHash:appHash, Results:append([]BlockTxResult(nil), p.results...)}, nil
}

func (s *BlockStore) CommitBlock(height uint64, blockID []byte, txs [][]byte) (BlockCommit, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed != nil { return BlockCommit{}, fmt.Errorf("%w: %v", ErrBlockCommitUnavailable, s.failed) }
	// The direct commit API is independent of the ABCI FinalizeBlock/Commit
	// handshake and must never leave an ABCI retry acknowledgement armed.
	s.commitRetry = false
	if height == s.height && height != 0 {
		if bytes.Equal(blockID, s.blockID) && equalTransactions(txs, s.lastTransactions) {
			return BlockCommit{Height:s.height, BlockID:append([]byte(nil), s.blockID...), PreviousAppHash:append([]byte(nil), s.lastPreviousAppHash...), AppHash:s.machine.AppHash(), Results:append([]BlockTxResult(nil), s.lastResults...)}, nil
		}
		return BlockCommit{}, ErrBlockConflict
	}
	if height != s.height+1 { return BlockCommit{}, ErrBlockHeight }
	if len(blockID) != 32 || len(txs) > maxBlockTransactions { return BlockCommit{}, errors.New("invalid witness block metadata") }
	previous := s.machine.AppHash()
	candidate, results, err := applyBlockCandidate(s.machine, txs)
	if err != nil { return BlockCommit{}, err }
	appHash := candidate.AppHash()
	payload, err := encodeBlockBatch(s.chainID, height, blockID, previous, txs, appHash)
	if err != nil { return BlockCommit{}, err }
	frame := make([]byte, 4+32+len(payload))
	binary.BigEndian.PutUint32(frame[:4], uint32(len(payload)))
	copy(frame[4:36], blockWALChecksum(payload))
	copy(frame[36:], payload)
	info, err := s.file.Stat()
	if err != nil { s.failed = err; return BlockCommit{}, fmt.Errorf("%w: stat failed", ErrBlockCommitUnavailable) }
	if info.Size()+int64(len(frame)) > MaxWALBytes {
		s.failed = errors.New("block WAL size limit reached; checkpoint/retention is required")
		return BlockCommit{}, fmt.Errorf("%w: %v", ErrBlockCommitUnavailable, s.failed)
	}
	if _, err := s.file.Write(frame); err != nil { s.failed = err; return BlockCommit{}, fmt.Errorf("%w: append failed", ErrBlockCommitUnavailable) }
	if err := s.file.Sync(); err != nil { s.failed = err; return BlockCommit{}, fmt.Errorf("%w: fsync failed", ErrBlockCommitUnavailable) }
	s.machine, s.height = candidate, height
	s.blockID, s.lastTransactions = append([]byte(nil), blockID...), cloneTransactions(txs)
	s.lastPreviousAppHash = append([]byte(nil), previous...)
	s.lastResults = append([]BlockTxResult(nil), results...)
	// A direct commit supersedes any staged candidate. Keeping it would block StageBlock for later heights.
	s.pending = nil
	return BlockCommit{Height:height, BlockID:append([]byte(nil), blockID...), PreviousAppHash:previous, AppHash:appHash, Results:results}, nil
}

// RecordProof returns an inclusion proof for the current committed state only.
// It never exposes a staged, uncommitted FinalizeBlock candidate.
func (s *BlockStore) RecordProof(validatorPublicKey []byte) (WitnessRecordProof, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed != nil {
		return WitnessRecordProof{}, fmt.Errorf("%w: %v", ErrBlockCommitUnavailable, s.failed)
	}
	proof, err := s.machine.recordProof(validatorPublicKey)
	if err != nil { return WitnessRecordProof{}, err }
	proof.Height = s.height
	return proof, nil
}

func (s *BlockStore) Info() (uint64, []byte) {
	s.mu.Lock(); defer s.mu.Unlock()
	return s.height, s.machine.AppHash()
}

func (s *BlockStore) Close() error {
	s.mu.Lock(); defer s.mu.Unlock()
	var result error
	if s.file != nil { result = s.file.Close(); s.file = nil }
	if s.lockFile != nil { if err := s.lockFile.Close(); result == nil { result = err }; s.lockFile = nil }
	if s.lockPath != "" {
		if err := os.Remove(s.lockPath); result == nil { result = err }
		if dir, err := os.Open(filepath.Dir(s.lockPath)); err != nil { if result == nil { result = err } } else {
			if err := dir.Sync(); err != nil && result == nil { result = err }
			if err := dir.Close(); err != nil && result == nil { result = err }
		}
		s.lockPath = ""
	}
	return result
}
