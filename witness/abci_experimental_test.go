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
	app, err := NewExperimentalABCIApplication(store, testAuthorizationVerifier{})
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

func TestExperimentalABCIRejectsWrongChainAndUnsupportedRecovery(t *testing.T) {
	store, err := OpenBlockStore(filepath.Join(t.TempDir(), "blocks.wal"), "snn-machine-test", testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	defer store.Close()
	app, err := NewExperimentalABCIApplication(store, testAuthorizationVerifier{})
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
	app, err := NewExperimentalABCIApplication(store, testAuthorizationVerifier{})
	if err != nil { t.Fatal(err) }
	if _, err := app.Commit(context.Background(), &types.RequestCommit{}); err == nil { t.Fatal("Commit without a staged FinalizeBlock was accepted") }
	offered, err := app.OfferSnapshot(context.Background(), &types.RequestOfferSnapshot{})
	if err != nil || offered.Result != types.ResponseOfferSnapshot_ABORT { t.Fatal("unauthenticated snapshot offer was not aborted") }
}
