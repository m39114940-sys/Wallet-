//go:build !linux

package witness

import (
	"errors"
	"os"
)

// The current Witness persistence prototype is tested only on Linux. Refuse
// to open signer-adjacent WAL files elsewhere until an equivalent no-follow,
// kernel-lock implementation is reviewed for that operating system.
func acquireWALLock(string) (*os.File, error) {
	return nil, errors.New("Witness WAL persistence is unsupported on this operating system; Linux is required")
}

func openWALDataFile(string) (*os.File, error) {
	return nil, errors.New("Witness WAL persistence is unsupported on this operating system; Linux is required")
}
