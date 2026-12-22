package witness

import (
	"fmt"
	"os"
	"path/filepath"
)

// validateWitnessWALParent rejects path traversal through symlinked directories.
// The final data directory must be private; shared ancestors are accepted only
// when protected by the sticky bit (for example /tmp).
func validateWitnessWALParent(path string) error {
	if path == "" {
		return fmt.Errorf("witness WAL path is required")
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("resolve witness WAL path: %w", err)
	}
	parent := filepath.Dir(absolute)
	current := parent
	for {
		info, statErr := os.Lstat(current)
		if statErr != nil {
			return fmt.Errorf("inspect witness WAL directory: %w", statErr)
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("witness WAL path contains a non-directory or symlink ancestor")
		}
		writableByOthers := info.Mode().Perm()&0022 != 0
		sticky := info.Mode()&os.ModeSticky != 0
		if current == parent && (writableByOthers || !witnessWALOwnedByCurrentUser(info)) {
			return fmt.Errorf("witness WAL parent directory must be owned by the current user and not group/world writable")
		}
		if writableByOthers && !sticky {
			return fmt.Errorf("witness WAL writable ancestors must have the sticky bit")
		}
		next := filepath.Dir(current)
		if next == current {
			break
		}
		current = next
	}
	return nil
}

// openWitnessWAL opens a regular private WAL and compares the opened descriptor
// with the final path entry after open. This narrows final-component replacement
// races, but does not eliminate ancestor-directory TOCTOU races. The store remains
// single-host and is not a rollback-resistant trust anchor.
func openWitnessWAL(path string) (*os.File, error) {
	if err := validateWitnessWALParent(path); err != nil {
		return nil, err
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	before, beforeErr := os.Lstat(absolute)
	if beforeErr != nil && !os.IsNotExist(beforeErr) {
		return nil, beforeErr
	}
	if beforeErr == nil && (!before.Mode().IsRegular() || before.Mode()&os.ModeSymlink != 0 || before.Mode().Perm()&0077 != 0) {
		return nil, fmt.Errorf("witness WAL must be a private regular non-symlink file")
	}
	file, err := os.OpenFile(absolute, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	fail := func(cause error) (*os.File, error) {
		_ = file.Close()
		return nil, cause
	}
	opened, err := file.Stat()
	if err != nil {
		return fail(err)
	}
	after, err := os.Lstat(absolute)
	if err != nil {
		return fail(err)
	}
	if !opened.Mode().IsRegular() || opened.Mode().Perm()&0077 != 0 ||
		!witnessWALOwnedByCurrentUser(opened) ||
		after.Mode()&os.ModeSymlink != 0 || !after.Mode().IsRegular() ||
		!os.SameFile(opened, after) ||
		(beforeErr == nil && !os.SameFile(before, opened)) {
		return fail(fmt.Errorf("witness WAL path changed or is not a private regular file"))
	}
	if err := validateWitnessWALParent(absolute); err != nil {
		return fail(err)
	}
	return file, nil
}

// openWitnessWALLock creates an exclusive lock entry in the already-validated
// private directory. O_EXCL refuses pre-existing files and symlinks.
func openWitnessWALLock(path string) (*os.File, error) {
	if err := validateWitnessWALParent(path); err != nil {
		return nil, err
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	file, err := os.OpenFile(absolute, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	info, statErr := file.Stat()
	after, pathErr := os.Lstat(absolute)
	if statErr != nil || pathErr != nil || !info.Mode().IsRegular() ||
		info.Mode().Perm()&0077 != 0 || !witnessWALOwnedByCurrentUser(info) ||
		after.Mode()&os.ModeSymlink != 0 ||
		!after.Mode().IsRegular() || !os.SameFile(info, after) {
		_ = file.Close()
		_ = os.Remove(absolute)
		if statErr != nil {
			return nil, statErr
		}
		if pathErr != nil {
			return nil, pathErr
		}
		return nil, fmt.Errorf("witness WAL lock path changed or is unsafe")
	}
	return file, nil
}
