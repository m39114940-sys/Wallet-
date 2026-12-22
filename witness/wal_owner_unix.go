//go:build unix

package witness

import (
	"os"
	"syscall"
)

func witnessWALOwnedByCurrentUser(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == uint32(os.Getuid())
}
