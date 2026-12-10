package witness

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

func CanonicalEmptySignerJournalBytes(chainID, validatorPublicKey string) ([]byte, error) {
	if !validChainID(chainID) { return nil, fmt.Errorf("%w: invalid chain ID", ErrNonCanonicalBody) }
	if len(validatorPublicKey) != 64 {
		return nil, fmt.Errorf("%w: validator public key must be lowercase hex", ErrNonCanonicalBody)
	}
	if _, err := hex.DecodeString(validatorPublicKey); err != nil {
		return nil, fmt.Errorf("%w: validator public key must be lowercase hex", ErrNonCanonicalBody)
	}
	for _, c := range validatorPublicKey {
		if c >= 'A' && c <= 'F' { return nil, fmt.Errorf("%w: validator public key must be lowercase hex", ErrNonCanonicalBody) }
	}
	// Chain IDs are restricted to ASCII identifier characters, so no JSON escaping is needed.
	serialized := `{"version":1,"chainId":"` + chainID + `","publicKey":"` + validatorPublicKey + `","records":{}}`
	return []byte(serialized), nil
}

func CanonicalEmptySignerJournalDigest(chainID, validatorPublicKey string) ([]byte, error) {
	serialized, err := CanonicalEmptySignerJournalBytes(chainID, validatorPublicKey)
	if err != nil { return nil, err }
	digest := sha256.Sum256(serialized)
	return digest[:], nil
}
