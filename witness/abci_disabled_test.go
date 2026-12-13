package witness

import (
	"context"
	"testing"

	"github.com/cometbft/cometbft/abci/types"
)

func TestDisabledABCIApplicationRejectsWritesAndOnlyAcceptsEmptyProposals(t *testing.T) {
	app := &DisabledABCIApplication{}
	ctx := context.Background()
	check, err := app.CheckTx(ctx, &types.RequestCheckTx{Tx: []byte("any")})
	if err != nil || check.Code == 0 { t.Fatalf("CheckTx did not fail closed: %+v, %v", check, err) }
	insert, err := app.InsertTx(ctx, &types.RequestInsertTx{Tx: []byte("any")})
	if err != nil || insert.Code == 0 { t.Fatalf("InsertTx did not fail closed: %+v, %v", insert, err) }

	proposal, err := app.PrepareProposal(ctx, &types.RequestPrepareProposal{Txs: [][]byte{[]byte("any")}})
	if err != nil || len(proposal.Txs) != 0 { t.Fatalf("PrepareProposal did not strip txs: %+v, %v", proposal, err) }
	rejected, err := app.ProcessProposal(ctx, &types.RequestProcessProposal{Txs: [][]byte{[]byte("any")}})
	if err != nil || rejected.Status != types.ResponseProcessProposal_REJECT { t.Fatalf("non-empty proposal was not rejected: %+v, %v", rejected, err) }
	accepted, err := app.ProcessProposal(ctx, &types.RequestProcessProposal{})
	if err != nil || accepted.Status != types.ResponseProcessProposal_ACCEPT { t.Fatalf("empty proposal was not accepted: %+v, %v", accepted, err) }

	finalized, err := app.FinalizeBlock(ctx, &types.RequestFinalizeBlock{Txs: [][]byte{[]byte("any")}})
	if err != nil || len(finalized.TxResults) != 1 || finalized.TxResults[0].Code == 0 {
		t.Fatalf("FinalizeBlock did not reject tx: %+v, %v", finalized, err)
	}
}

func TestDisabledABCIApplicationRejectsExtensionsAndSnapshots(t *testing.T) {
	app := &DisabledABCIApplication{}
	ctx := context.Background()
	vote, err := app.VerifyVoteExtension(ctx, &types.RequestVerifyVoteExtension{VoteExtension: []byte{1}})
	if err != nil || vote.Status != types.ResponseVerifyVoteExtension_REJECT { t.Fatalf("vote extension was not rejected: %+v, %v", vote, err) }
	offer, err := app.OfferSnapshot(ctx, &types.RequestOfferSnapshot{})
	if err != nil || offer.Result != types.ResponseOfferSnapshot_ABORT { t.Fatalf("snapshot offer was not aborted: %+v, %v", offer, err) }
	apply, err := app.ApplySnapshotChunk(ctx, &types.RequestApplySnapshotChunk{})
	if err != nil || apply.Result != types.ResponseApplySnapshotChunk_ABORT { t.Fatalf("snapshot apply was not aborted: %+v, %v", apply, err) }
}
