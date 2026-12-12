package witness

import (
	"encoding/hex"
	"testing"
)

func TestEmptySignerJournalDigestMatchesJavaScriptGoldenVector(t *testing.T) {
	digest, err := CanonicalEmptySignerJournalDigest("snn-witness-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil { t.Fatal(err) }
	if hex.EncodeToString(digest) != "7260ae0006273f674e4f8d1fcc6b6b3b0a73a2fdad6a8830b567fe2cbbbfadd0" {
		t.Fatalf("unexpected empty journal digest: %x", digest)
	}
}

func TestEmptySignerJournalBytesUseExactV1FieldOrder(t *testing.T) {
	got, err := CanonicalEmptySignerJournalBytes("snn-witness-test", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil { t.Fatal(err) }
	want := `{"version":1,"chainId":"snn-witness-test","publicKey":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","records":{}}`
	if string(got) != want { t.Fatalf("unexpected bytes: %s", got) }
}
