import { createTxFromRLP } from "@ethereumjs/tx";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { EvmError } from "./errors.js";
import { createTestnetCommon } from "./engine.js";
import { TESTNET_GAS_POLICY } from "./params.js";

export const MAX_ACCESS_LIST_ENTRIES = 16;
export const MAX_STORAGE_KEYS_PER_ENTRY = 64;
export const MAX_TOTAL_STORAGE_KEYS = 256;

function hex(b){return "0x"+Buffer.from(b).toString("hex");}

export function normalizeAccessList(al){
  if(!Array.isArray(al))return [];
  return al.map((item)=>{
    if(Array.isArray(item)){
      const addr=item[0], keys=item[1]||[];
      return {address:hex(addr instanceof Uint8Array?addr:Uint8Array.from(addr)), storageKeys:keys.map((k)=>hex(k instanceof Uint8Array?k:Uint8Array.from(k)))};
    }
    return {address:String(item.address).toLowerCase(), storageKeys:(item.storageKeys||[]).map((k)=>String(k).toLowerCase())};
  });
}

export function validateAccessList(al){
  if(!Array.isArray(al))throw new EvmError("BAD_ACCESS_LIST","access list must be an array");
  if(al.length>MAX_ACCESS_LIST_ENTRIES)throw new EvmError("BAD_ACCESS_LIST","too many entries");
  let total=0;
  for(const item of al){
    if(item===null||typeof item!=="object"||Array.isArray(item))throw new EvmError("BAD_ACCESS_LIST","invalid entry");
    if(typeof item.address!=="string"||!/^[0-9a-fA-F]{40}$/.test(item.address.slice(2)))throw new EvmError("BAD_ACCESS_LIST","bad address");
    if(!Array.isArray(item.storageKeys))throw new EvmError("BAD_ACCESS_LIST","storage keys must be an array");
    if(item.storageKeys.length>MAX_STORAGE_KEYS_PER_ENTRY)throw new EvmError("BAD_ACCESS_LIST","too many keys");
    total+=item.storageKeys.length;
    if(total>MAX_TOTAL_STORAGE_KEYS)throw new EvmError("BAD_ACCESS_LIST","too many keys total");
    for(const k of item.storageKeys){if(typeof k!=="string"||!/^[0-9a-fA-F]{64}$/.test(k.slice(2)))throw new EvmError("BAD_ACCESS_LIST","bad key");}
  }
}

export function decodeTypedTx(raw,chainId){
  if(typeof raw!=="string"||raw.slice(0,2)!=="0x"||raw.length<4||!/^[0-9a-fA-F]+$/.test(raw.slice(2))||raw.slice(2).length%2!==0)throw new EvmError("BAD_RAW","raw must be hex");
  const bytes=Uint8Array.from(Buffer.from(raw.slice(2),"hex"));
  if(bytes[0]!==0x01&&bytes[0]!==0x02)throw new EvmError("NOT_TYPED","not typed");
  const common=createTestnetCommon(chainId);
  let tx;
  try{tx=createTxFromRLP(bytes,{common});}catch(err){
    const message=err&&typeof err.message==="string"?err.message:"";
    if(/not matching the derived chain ID/i.test(message))throw new EvmError("BAD_CHAIN","cannot decode");
    if(/y-parity of the transaction|v cannot have leading zeroes/i.test(message))throw new EvmError("BAD_SIGNATURE","cannot decode");
    if(/maxFeePerGas cannot be less than maxPriorityFeePerGas/i.test(message))throw new EvmError("BAD_PRIORITY","cannot decode");
    throw new EvmError("BAD_DECODE","cannot decode");
  }
  const type=tx.type;
  if(type!==1&&type!==2)throw new EvmError("BAD_TYPE","unknown type");
  if(Number(tx.chainId)!==Number(chainId))throw new EvmError("BAD_CHAIN","chain mismatch");
  if(type===1){if(tx.gasPrice!==TESTNET_GAS_POLICY.gasPriceBase)throw new EvmError("BAD_GAS_PRICE","gas price mismatch");}
  if(type===2){
    if(tx.maxFeePerGas<TESTNET_GAS_POLICY.gasPriceBase)throw new EvmError("BAD_FEE","max fee too low");
    if(tx.maxPriorityFeePerGas>tx.maxFeePerGas)throw new EvmError("BAD_PRIORITY","priority exceeds max");
  }
  const accessList=normalizeAccessList(tx.accessList);
  validateAccessList(accessList);
  if(tx.v===undefined||tx.r===undefined||tx.s===undefined)throw new EvmError("UNSIGNED","not signed");
  const to=tx.to===undefined||tx.to===null?null:tx.to.toString().toLowerCase();
  const dataHex=tx.data&&tx.data.length>0?hex(tx.data):"0x";
  const entry={type,chainId:Number(chainId),nonce:tx.nonce.toString(),gasLimit:tx.gasLimit.toString(),to,value:tx.value.toString(),v:String(Number(tx.v)),r:tx.r.toString(),s:tx.s.toString(),accessList};
  if(dataHex!=="0x")entry.data=dataHex;
  if(type===1)entry.gasPrice=tx.gasPrice.toString();
  if(type===2){entry.maxFeePerGas=tx.maxFeePerGas.toString();entry.maxPriorityFeePerGas=tx.maxPriorityFeePerGas.toString();}
  const hash="0x"+Buffer.from(keccak_256(bytes)).toString("hex");
  return {entry,hash,type};
}
