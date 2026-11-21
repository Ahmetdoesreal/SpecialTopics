// CHAIN-09: sign a transfer PSBT exactly as the wallet does (WALLET-11, bitcoinjs-lib),
// for the Python compatibility tests. Reads JSON on stdin:
//   { psbt, outpoint, lock_height, to_pubkey, txid, private_key }   (hex key, TEST ONLY)
// and prints the signed PSBT (base64). A refused PSBT exits 2 with the check's code.
import { hexToBytes } from "@noble/hashes/utils.js";
import { PsbtCheckError, signTransferPsbt } from "../../../apps/wallet/src/transfers/transferPsbt.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const job = JSON.parse(input);
const privateKey = hexToBytes(job.private_key);
try {
  const signed = signTransferPsbt(job.psbt, {
    request: { to_pubkey: job.to_pubkey, txid: job.txid },
    ticket: { outpoint: job.outpoint, lock_height: job.lock_height },
    privateKey,
  });
  process.stdout.write(`${signed}\n`);
} catch (error) {
  if (!(error instanceof PsbtCheckError)) throw error;
  process.stderr.write(`${error.code}\n`);
  process.exit(2);
} finally {
  privateKey.fill(0);
}
