//go:build !linux

package witness

import (
	"errors"
	"os"
)

var errWALUnsupportedPlatform = errors.New("Witness WAL persistence is unsupported on this operating system; Linux is required")

// Refuse signer-adjacent WAL access elsewhere until an equivalent no-follow,
// descriptor-relative directory traversal and kernel-lock implementation is reviewed.
func acquireWALLock(string) (*os.File, error) { return nil, errWALUnsupportedPlatform }

func openWALDataFile(string) (*os.File, error) { return nil, errWALUnsupportedPlatform }

// Keep the package buildable on unsupported targets while preserving fail-closed
// behavior if a caller reaches the directory durability helper.
func syncWALParentDir(string) error { return errWALUnsupportedPlatform }
