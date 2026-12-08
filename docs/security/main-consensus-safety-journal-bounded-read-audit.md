# Mainnet safety journal bounded-read audit

Status: source-level finding only. This document does not modify runtime behavior, consensus, signing, storage format, Genesis, Testnet, Mainnet, or economics.

Audited base: main at 01ef71a36001275e879b660eb71e324ea99424f0.

## Finding

node/consensus-safety.js, in ConsensusSafetyStore.load(), currently:

1. calls lstatSync() and rejects non-regular files and symbolic links;
2. opens with O_RDONLY and O_NOFOLLOW where supported;
3. compares the opened descriptor's file identity (dev and ino) against the earlier lstat;
4. reads the descriptor with readFileSync(fd, "utf8");
5. parses the complete resulting string as JSON.

The production read path does not enforce a maximum journal byte length before or during the read. The descriptor identity check prevents a path-swap from silently substituting a different inode, but it does not bound memory consumption. A locally modified, corrupted, or unexpectedly oversized journal can therefore cause excessive memory use during validator startup before schema validation rejects it (or before the process is able to continue).

This is a local storage / availability finding. It does not by itself permit forged consensus votes, bypass signature verification, or prove a remote network exploit.

## Why this matters

The journal is safety-critical: it stores validator vote intent, lock/polka information, and committed height/hash. Startup must fail closed on malformed or ambiguous state. However, failing closed after allocating an unbounded amount of memory is not sufficient protection against resource exhaustion.

The current node/storage-lock.js also uses bounded reads for its small owner file (4 KiB), demonstrating that the repository already uses size limits for another local control file. The production consensus-safety journal should have an explicit, separately justified bound.

## Required remediation proposal (not implemented here)

Before changing runtime code, determine a defensible maximum serialized journal size from supported vote-history and lock/polka retention behavior. Do not select an arbitrary low cap that could reject legitimate validator state.

Then implement a bounded descriptor-based read:
- inspect the opened descriptor with fstat;
- reject non-regular files and files larger than the approved maximum;
- read at most maximum + 1 bytes from the already-open descriptor (not by reopening the path);
- detect growth during reading and reject if the maximum is exceeded;
- retain the existing symlink and inode/device identity protections;
- parse JSON only after the bounded read completes;
- fail closed without resetting or deleting the existing canonical journal.

The bound must account for UTF-8 byte length, not JavaScript character count.

## Required regression tests

1. A valid journal below the limit loads successfully.
2. A journal exactly at the approved limit follows the explicitly documented boundary rule.
3. A journal one byte above the limit is rejected before JSON parsing.
4. A file that grows after the initial metadata check is rejected by the bounded read.
5. A path replacement / symlink race remains rejected.
6. Short reads are handled correctly until EOF or the maximum + 1 sentinel byte.
7. Read errors, descriptor errors, and malformed JSON fail closed.
8. The failed load does not initialize or replace the in-memory safety state.
9. The canonical journal remains untouched on every rejected-load path.
10. Existing restart, lock restoration, anti-double-sign, and crash-reconciliation tests remain green.

## Relationship to existing prototype work

The repository has separate bounded-read prototype work in the anti-rollback witness and proposal-intent test models. Those prototypes are useful design references, but they do not establish that the production ConsensusSafetyStore.load() path is bounded. The production path must be tested and reviewed independently.

## Explicit non-goals

This finding does not authorize changing journal schema/version or vote/lock semantics; clearing, migrating, truncating, or replacing validator safety journals; changing consensus quorum, signer behavior, validator keys, or witness policy; activating distributed anti-rollback witnesses; modifying ledger, supply, issuance, fees, rewards, treasury, staking, or slashing; or changing Genesis, Testnet, or Mainnet configuration.

Any runtime remediation requires a separate reviewed implementation, evidence that the chosen bound is safe for legitimate states, exact-head CI, and explicit owner approval before deployment.
