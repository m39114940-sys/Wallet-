// Piece 26: offline deterministic RPC error-shape, EIP-55 checksum and signing-method pins.
// Fixed seeds and fixed genesis; no timers, wall-clock values, network or external RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccessList2930Tx, createFeeMarket1559Tx, createLegacyTx } from "@ethereumjs/tx";
import { Common, Hardfork, Mainnet } from "@ethereumjs/common";
import { RLP } from "@ethereumjs/rlp";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ChainNode } from "../node/node.js";
import { handleRpc, RPC_ERRORS } from "../node/jsonrpc.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { createTestnetCommon } from "../evm/engine.js";
import {
  GAS,
  KEY1,
  RECIPIENT,
  SENDER,
  TESTNET_ID,
  bytesFromHex,
  bytesHex,
  makeGenesis,
  raw1559,
  rawLegacy,
} from "./piece25-evm-fixtures.js";

const bytes = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));

const rpc = (node, method, params = [], id = 1) => handleRpc(node, { jsonrpc: "2.0", id, method, params });

function expectError(res, code, reason, messagePattern) {
  assert.equal(res.result, undefined, `unexpected result: ${JSON.stringify(res)}`);
  assert.ok(res.error, `expected an error: ${JSON.stringify(res)}`);
  assert.equal(res.error.code, code, JSON.stringify(res.error));
  assert.equal(res.error.data?.reason, reason, JSON.stringify(res.error));
  if (messagePattern !== undefined) assert.match(res.error.message, messagePattern);
}

async function withNode(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-p26-rpc-"));
  const genesis = makeGenesis("snn-piece26-rpc");
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();
  try {
    await fn({ node, rpc: (method, params, id) => rpc(node, method, params, id) });
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function mutateLegacy(raw, change) {
  const fields = RLP.decode(bytesFromHex(raw));
  change(fields);
  return bytesHex(RLP.encode(fields));
}

function mutateTyped(raw, change) {
  const fields = RLP.decode(bytesFromHex(raw).subarray(1));
  change(fields);
  return "0x02" + Buffer.from(RLP.encode(fields)).toString("hex");
}

function checksumAddress(lower) {
  const body = lower.slice(2).toLowerCase();
  const hash = Buffer.from(keccak_256(new TextEncoder().encode(body))).toString("hex");
  let out = "0x";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    out += /[a-f]/.test(ch) && parseInt(hash[i], 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

function invalidChecksum(address) {
  const good = checksumAddress(address);
  const chars = good.slice(2).split("");
  for (let i = 0; i < chars.length; i++) {
    if (!/[a-fA-F]/.test(chars[i])) continue;
    const flipped = chars[i] === chars[i].toLowerCase() ? chars[i].toUpperCase() : chars[i].toLowerCase();
    const candidateChars = [...chars];
    candidateChars[i] = flipped;
    const candidate = "0x" + candidateChars.join("");
    if (candidate !== candidate.toLowerCase() && candidate !== candidate.toUpperCase()) return candidate;
  }
  throw new Error("fixture address has no mixed-case EIP-55 form");
}

test("Piece 26: RPC decode errors carry stable data.reason and never enter the mempool", async () => {
  await withNode(async ({ node, rpc: call }) => {
    const send = (raw) => call("eth_sendRawTransaction", [raw]);
    const base = {
      nonce: 0n,
      gasPrice: GAS,
      gasLimit: INTRINSIC_GAS,
      to: bytes(RECIPIENT),
      value: 1n,
      data: new Uint8Array(0),
    };
    const validRaw = rawLegacy({ nonce: 0, to: RECIPIENT, value: 1n, gasLimit: 21_000n });

    // Bad legacy chain id (signed for Ethereum mainnet).
    const mainnetTx = createLegacyTx(base, { common: new Common({ chain: Mainnet, hardfork: Hardfork.Shanghai }) }).sign(KEY1);
    expectError(await send(bytesHex(mainnetTx.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_CHAIN", /cannot be decoded/i);

    // Wrong legacy v.
    for (const v of [29, 26]) {
      const wrongV = mutateLegacy(validRaw, (fields) => { fields[6] = Buffer.from([v]); });
      expectError(await send(wrongV), RPC_ERRORS.INVALID_PARAMS, "BAD_SIGNATURE", /cannot be decoded/i);
    }

    // Malformed raw hex and zero-length raw.
    for (const junk of ["0x", "0x0", "0x123", "0xzz", "not-hex", 42, null, undefined]) {
      expectError(await send(junk), RPC_ERRORS.INVALID_PARAMS, "BAD_RAW", /raw transaction must be a 0x-prefixed hex string/);
    }

    const raw1559Value = raw1559({ nonce: 0, to: RECIPIENT, value: 1n });

    // Unsupported transaction type and malformed typed payloads.
    expectError(await send("0x03" + raw1559Value.slice(4)), RPC_ERRORS.INVALID_PARAMS, "BAD_TYPE", /only legacy transactions are supported/);
    expectError(await send("0x02"), RPC_ERRORS.INVALID_PARAMS, "BAD_DECODE", /cannot decode/i);
    expectError(await send(raw1559Value + "00"), RPC_ERRORS.INVALID_PARAMS, "BAD_DECODE", /cannot decode/i);

    // Bad typed chain id (type 0x02 and 0x01).
    const badChain1559 = createFeeMarket1559Tx(
      {
        chainId: 999_999n,
        nonce: 0n,
        maxFeePerGas: GAS,
        maxPriorityFeePerGas: 0n,
        gasLimit: INTRINSIC_GAS,
        to: bytes(RECIPIENT),
        value: 1n,
        data: new Uint8Array(0),
        accessList: [],
      },
      { common: createTestnetCommon(999_999) },
    ).sign(KEY1);
    expectError(await send(bytesHex(badChain1559.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_CHAIN", /cannot decode/i);
    const badChain2930 = createAccessList2930Tx(
      {
        chainId: 999_999n,
        nonce: 0n,
        gasPrice: GAS,
        gasLimit: INTRINSIC_GAS,
        to: bytes(RECIPIENT),
        value: 1n,
        data: new Uint8Array(0),
        accessList: [],
      },
      { common: createTestnetCommon(999_999) },
    ).sign(KEY1);
    expectError(await send(bytesHex(badChain2930.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_CHAIN", /cannot decode/i);

    // Wrong typed parity (yParity = 2 and leading-zero parity encoding).
    expectError(
      await send(mutateTyped(raw1559Value, (fields) => { fields[9] = Buffer.from([2]); })),
      RPC_ERRORS.INVALID_PARAMS,
      "BAD_SIGNATURE",
      /cannot decode/i,
    );
    expectError(
      await send(mutateTyped(raw1559Value, (fields) => { fields[9] = Buffer.from([0]); })),
      RPC_ERRORS.INVALID_PARAMS,
      "BAD_SIGNATURE",
      /cannot decode/i,
    );

    // Fee decode errors: legacy and EIP-2930 gas price, EIP-1559 fee ordering and base-fee floor.
    const badLegacyGas = createLegacyTx({ ...base, gasPrice: GAS + 1n }, { common: createTestnetCommon() }).sign(KEY1);
    expectError(await send(bytesHex(badLegacyGas.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_GAS_PRICE", /gas price must equal/i);
    const bad2930Gas = createAccessList2930Tx(
      {
        chainId: BigInt(TESTNET_ID),
        nonce: 0n,
        gasPrice: GAS + 1n,
        gasLimit: INTRINSIC_GAS,
        to: bytes(RECIPIENT),
        value: 1n,
        data: new Uint8Array(0),
        accessList: [],
      },
      { common: createTestnetCommon() },
    ).sign(KEY1);
    expectError(await send(bytesHex(bad2930Gas.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_GAS_PRICE", /gas price mismatch/i);
    const priorityOverMax = mutateTyped(raw1559Value, (fields) => {
      fields[2] = Buffer.from((GAS + 1n).toString(16).padStart(8, "0"), "hex");
    });
    expectError(await send(priorityOverMax), RPC_ERRORS.INVALID_PARAMS, "BAD_PRIORITY", /cannot decode/i);
    const maxFeeLow = createFeeMarket1559Tx(
      {
        chainId: BigInt(TESTNET_ID),
        nonce: 0n,
        maxFeePerGas: GAS - 1n,
        maxPriorityFeePerGas: 0n,
        gasLimit: INTRINSIC_GAS,
        to: bytes(RECIPIENT),
        value: 1n,
        data: new Uint8Array(0),
        accessList: [],
      },
      { common: createTestnetCommon() },
    ).sign(KEY1);
    expectError(await send(bytesHex(maxFeeLow.serialize())), RPC_ERRORS.INVALID_PARAMS, "BAD_FEE", /max fee too low/i);

    // Invalid address shape in an eth_getLogs filter.
    expectError(
      await call("eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest", address: "0x1234" }]),
      RPC_ERRORS.INVALID_PARAMS,
      "BAD_FILTER_ADDRESS",
      /20-byte hex/,
    );

    assert.equal(node.evmMempool.size, 0, "rejected payloads must never enter the mempool");
    assert.equal(node.state.evm.get(SENDER).nonce, 0, "rejected payloads must not change account state");
  });
});

test("Piece 26: EIP-55 mixed-case checksum validation keeps lowercase and uppercase inputs working", async () => {
  await withNode(async ({ node, rpc: call }) => {
    const good = checksumAddress(SENDER);
    const bad = invalidChecksum(SENDER);
    const upper = "0x" + SENDER.slice(2).toUpperCase();
    assert.notEqual(good, SENDER, "fixture must exercise EIP-55 mixed case");
    assert.equal(bad.toLowerCase(), SENDER);
    assert.notEqual(bad, good);

    const balanceHex = (await call("eth_getBalance", [SENDER, "latest"])).result;
    for (const address of [SENDER, good, upper]) {
      const res = await call("eth_getBalance", [address, "latest"]);
      assert.equal(res.error, undefined, JSON.stringify(res.error));
      assert.equal(res.result, balanceHex);
    }

    // Every RPC address input path rejects an invalid mixed-case checksum with the same reason.
    const invalidCases = [
      ["eth_getBalance", [bad, "latest"]],
      ["eth_getTransactionCount", [bad, "latest"]],
      ["eth_getCode", [bad, "latest"]],
      ["eth_call", [{ from: bad, to: RECIPIENT, data: "0x" }, "latest"]],
      ["eth_estimateGas", [{ from: SENDER, to: bad, value: "0x0" }]],
      ["eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest", address: bad }]],
      ["eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest", address: [RECIPIENT, bad] }]],
    ];
    for (const [method, params] of invalidCases) {
      expectError(await call(method, params), RPC_ERRORS.INVALID_PARAMS, "BAD_ADDRESS_CHECKSUM", /address checksum is invalid/);
    }

    // Valid mixed-case, lowercase and uppercase addresses still work on the same paths.
    assert.equal((await call("eth_getTransactionCount", [good, "latest"])).result, "0x0");
    assert.equal((await call("eth_getCode", [good, "latest"])).result, "0x");
    assert.equal((await call("eth_call", [{ from: good, to: RECIPIENT, data: "0x" }, "latest"])).result, "0x");
    assert.equal((await call("eth_call", [{ from: SENDER, to: RECIPIENT, data: "0x" }, "latest"])).result, "0x");
    assert.equal((await call("eth_estimateGas", [{ from: good, to: RECIPIENT, value: "0x0" }])).result, "0x5208");
    for (const address of [good, SENDER, upper]) {
      const res = await call("eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest", address }]);
      assert.equal(res.error, undefined, JSON.stringify(res.error));
      assert.deepEqual(res.result, []);
    }
    expectError(
      await call("eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest", address: "0x1234" }]),
      RPC_ERRORS.INVALID_PARAMS,
      "BAD_FILTER_ADDRESS",
      /20-byte hex/,
    );
    assert.equal(node.evmMempool.size, 0);
  });
});

test("Piece 26: EIP-191 and EIP-712 signing methods return the pinned METHOD_NOT_FOUND response", async () => {
  await withNode(async ({ node, rpc: call }) => {
    const methods = ["personal_sign", "eth_sign", "eth_signTypedData", "eth_signTypedData_v3", "eth_signTypedData_v4"];
    for (const method of methods) {
      assert.deepEqual(
        await call(method, [SENDER, "0xdeadbeef"], 7),
        {
          jsonrpc: "2.0",
          id: 7,
          error: {
            code: RPC_ERRORS.METHOD_NOT_FOUND,
            message: "Method not found",
            data: { reason: "METHOD_NOT_FOUND" },
          },
        },
        method,
      );
    }
    // Other unknown methods keep the existing response without a data.reason.
    assert.deepEqual(
      await call("eth_unknown", [], 8),
      { jsonrpc: "2.0", id: 8, error: { code: RPC_ERRORS.METHOD_NOT_FOUND, message: "Method not found" } },
    );
    assert.deepEqual((await call("eth_accounts", [], 9)).result, []);
    assert.equal(node.evmMempool.size, 0);
  });
});
