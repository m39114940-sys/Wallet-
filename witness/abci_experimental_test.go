package witness

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/cometbft/cometbft/abci/types"
)

func TestExperimentalABCISeparatesFinalizeAppHashFromCommitPublication(t *testing.T) {
	store, err := OpenBlockStore(filepath.Join(t.TempDir(), "blocks.wal"), "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	app, err := NewExperimentalABCIApplication(store)
	if err != nil { t.Fatal(err) }
	tx := enrollCommand(t, digestByte(0x81))
	blockHash := digestByte(0x82)
	finalized, err := app.FinalizeBlock(context.Background(), &types.RequestFinalizeBlock{
		Height:1, Hash:blockHash, Txs:[][]byte{tx},
	})
	if err != nil { t.Fatal(err) }
	if len(finalized.AppHash) != 32 || len(finalized.TxResults) != 1 || finalized.TxResults[0].Code != types.CodeTypeOK {
		t.Fatalf("unexpected FinalizeBlock response: %+v", finalized)
	}
	infoBefore, err := app.Info(context.Background(), &types.RequestInfo{})
	if err != nil { t.Fatal(err) }
	if infoBefore.LastBlockHeight != 0 { t.Fatal("FinalizeBlock advanced committed height before Commit") }
	if _, err := app.Commit(context.Background(), &types.RequestCommit{}); err != nil { t.Fatal(err) }
	infoAfter, err := app.Info(context.Background(), &types.RequestInfo{})
	if err != nil { t.Fatal(err) }
	if infoAfter.LastBlockHeight != 1 || string(infoAfter.LastBlockAppHash) != string(finalized.AppHash) {
		t.Fatal("Commit did not publish the previously returned FinalizeBlock app hash")
	}
}


func TestExperimentalABCIReplaysCommittedFinalizeAndCommitIdempotently(t *testing.T) {
	walPath := filepath.Join(t.TempDir(), "blocks.wal")
	store, err := OpenBlockStore(walPath, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	app, err := NewExperimentalABCIApplication(store)
	if err != nil { t.Fatal(err) }

	tx := enrollCommand(t, digestByte(0x83))
	req := &types.RequestFinalizeBlock{Height:1, Hash:digestByte(0x84), Txs:[][]byte{tx}}
	first, err := app.FinalizeBlock(context.Background(), req)
	if err != nil { t.Fatal(err) }
	if _, err := app.Commit(context.Background(), &types.RequestCommit{}); err != nil { t.Fatal(err) }

	// Reopen the durable store to exercise replayed metadata, not just the
	// in-memory fast path.
	if err := store.Close(); err != nil { t.Fatal(err) }
	store, err = OpenBlockStore(filepath.Join(t.TempDir(), "blocks.wal"), "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	// Replace the new empty store with a reopen of the original WAL.
	// The original path is retained separately below.
	_ = store.Close()
	_ = app
	store, err = OpenBlockStore(walPath, "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	app, err = NewExperimentalABCIApplication(store)
	if err != nil { t.Fatal(err) }

	// Simulate CometBFT replaying the already committed block after restart.
	replayed, err := app.FinalizeBlock(context.Background(), req)
	if err != nil { t.Fatalf("replayed FinalizeBlock failed: %v", err) }
	if string(replayed.AppHash) != string(first.AppHash) ||
		len(replayed.TxResults) != len(first.TxResults) ||
		replayed.TxResults[0].Code != first.TxResults[0].Code {
		t.Fatal("replayed FinalizeBlock did not reproduce the original response")
	}
	if _, err := app.Commit(context.Background(), &types.RequestCommit{}); err != nil {
		t.Fatalf("Commit after replayed FinalizeBlock was not idempotent: %v", err)
	}
	info, err := app.Info(context.Background(), &types.RequestInfo{})
	if err != nil { t.Fatal(err) }
	if info.LastBlockHeight != 1 || string(info.LastBlockAppHash) != string(first.AppHash) {
		t.Fatal("idempotent ABCI replay changed committed state")
	}
	if _, err := app.Commit(context.Background(), &types.RequestCommit{}); err == nil {
		t.Fatal("unpaired duplicate Commit was accepted")
	}
}

func TestExperimentalABCIRejectsWrongChainAndUnsupportedRecovery(t *testing.T) {
	store, err := OpenBlockStore(filepath.Join(t.TempDir(), "blocks.wal"), "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	app, err := NewExperimentalABCIApplication(store)
	if err != nil { t.Fatal(err) }
	wrongChain, err := EncodeEnvelope(CommandEnvelope{Version:1, CommandTag:CommandEnroll, ChainID:"other-chain", Body:[]byte{1}})
	if err != nil { t.Fatal(err) }
	check, err := app.CheckTx(context.Background(), &types.RequestCheckTx{Tx:wrongChain})
	if err != nil || check.Code == types.CodeTypeOK { t.Fatal("wrong-chain transaction was accepted") }
	proposal, err := app.ProcessProposal(context.Background(), &types.RequestProcessProposal{Height:1, Hash:digestByte(0x91), Txs:[][]byte{wrongChain}})
	if err != nil || proposal.Status != types.ResponseProcessProposal_REJECT { t.Fatal("wrong-chain proposal was not rejected") }
}

func TestExperimentalABCIRequiresFinalizeBeforeCommitAndRejectsSnapshots(t *testing.T) {
	store, err := OpenBlockStore(filepath.Join(t.TempDir(), "blocks.wal"), "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	app, err := NewExperimentalABCIApplication(store)
	if err != nil { t.Fatal(err) }
	if _, err := app.Commit(context.Background(), &types.RequestCommit{}); err == nil { t.Fatal("Commit without a staged FinalizeBlock was accepted") }
	offered, err := app.OfferSnapshot(context.Background(), &types.RequestOfferSnapshot{})
	if err != nil || offered.Result != types.ResponseOfferSnapshot_ABORT { t.Fatal("unauthenticated snapshot offer was not aborted") }
}
