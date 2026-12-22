//go:build !unix

package witness

import "os"

// The reference WAL backend fails closed on platforms where this implementation
// cannot verify filesystem ownership with the standard library's portable API.
func witnessWALOwnedByCurrentUser(os.FileInfo) bool { return false }
