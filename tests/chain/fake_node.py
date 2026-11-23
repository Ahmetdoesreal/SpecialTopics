"""A fake bitcoind for the watcher tests: blocks by height, a mempool, reorgs."""

from __future__ import annotations

from campus_tickets_chain.psbt import OutPoint


def block_hash(height, branch="main"):
    return f"{branch}-{height}"


class FakeNode:
    """A chain of blocks keyed by height; each block may spend some outpoints."""

    def __init__(self, tip=100):
        self.blocks = {h: {"hash": block_hash(h), "spends": []} for h in range(tip + 1)}
        self.mempool = {}  # outpoint -> spending txid
        self.orphans = set()
        self.calls = []

    def add_block(self, spends=(), branch="main"):
        height = max(self.blocks) + 1
        self.blocks[height] = {"hash": block_hash(height, branch), "spends": list(spends)}
        return self.blocks[height]["hash"]

    def reorg(self, from_height, branch):
        for height in [h for h in self.blocks if h >= from_height]:
            self.orphans.add(self.blocks.pop(height)["hash"])
        self.add_block(branch=branch)

    def call(self, method, *params):
        self.calls.append(method)
        if method == "getblockcount":
            return max(self.blocks)
        if method == "getblockhash":
            return self.blocks[params[0]]["hash"]
        if method == "getblockheader":
            return {"confirmations": -1 if params[0] in self.orphans else 1}
        if method == "getblock":
            height = next(h for h, b in self.blocks.items() if b["hash"] == params[0])
            txs = [{"txid": "cb" * 32, "vin": [{"coinbase": "00"}]}]
            for outpoint, txid in self.blocks[height]["spends"]:
                txs.append({"txid": txid, "vin": [{"txid": outpoint.txid, "vout": outpoint.vout}]})
            previous = self.blocks[height - 1]["hash"] if height - 1 in self.blocks else None
            return {"tx": txs, "previousblockhash": previous}
        if method == "gettxspendingprevout":
            found = []
            for entry in params[0]:
                op = OutPoint(entry["txid"], entry["vout"])
                row = dict(entry)
                if op in self.mempool:
                    row["spendingtxid"] = self.mempool[op]
                found.append(row)
            return found
        raise AssertionError(method)
