"""A small decentralized regtest network on one machine (CHAIN-15).

Four ``bitcoind -regtest`` nodes, each with its own data directory, wallet and
ports, connected to each other over P2P like independent operators would be:

- ``club``: the club's node; the API's wallet (``club``) mints and moves tickets here;
- ``gate-north`` and ``gate-south``: one node per gate; a gate checks a ticket's
  output on its own node instead of trusting the API (GATE-15);
- ``campus``: a public node that also mines; students' wallets read from it (WALLET-16).

Nothing is shared but the P2P links: a mint sent on ``club`` reaches the other
nodes' mempools by relay, and the block that confirms it is mined on ``campus``
and relayed back. Every node serves the REST interface (``/rest/...``) next to its
RPC, with ``-txindex``, so a browser app (through its dev proxy) can read
blocks, transactions and unspent outputs straight from its own node.

    uv run python -m campus_tickets_chain.localnet up      # start, fund, mine every 10 s
    uv run python -m campus_tickets_chain.localnet status  # height, peers, mempool per node
    uv run python -m campus_tickets_chain.localnet down    # stop the nodes started by ``up``

``up`` writes ``localnet.json`` (ports and credentials of every node) and
``api.env`` (``BITCOIND_RPC_URL`` ... ``CLUB_PUBKEY`` for services/api) into the
network directory. It is a development network: credentials are random per
run, everything binds to 127.0.0.1, and coins have no value.
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path

from campus_tickets_chain.rpc import BitcoinRpc, RpcError

ROLES = ("club", "gate-north", "gate-south", "campus")
MINER = "campus"
CLUB = "club"
DEFAULT_DIR = Path(".localnet")
BASE_RPC_PORT = 18501
BASE_P2P_PORT = 18601
CLUB_FUNDING_BTC = 5


@dataclass(frozen=True)
class NodeSpec:
    name: str
    rpc_port: int
    p2p_port: int
    user: str
    password: str
    datadir: str

    @property
    def rpc_url(self) -> str:
        return f"http://127.0.0.1:{self.rpc_port}"

    @property
    def rest_url(self) -> str:
        return f"{self.rpc_url}/rest"

    @property
    def p2p_address(self) -> str:
        return f"127.0.0.1:{self.p2p_port}"

    def rpc(self, wallet: str | None = None, timeout: float = 30) -> BitcoinRpc:
        return BitcoinRpc(
            self.rpc_url, user=self.user, password=self.password, wallet=wallet, timeout=timeout
        )


def plan(
    directory: Path,
    roles: Sequence[str] = ROLES,
    *,
    base_rpc: int = BASE_RPC_PORT,
    base_p2p: int = BASE_P2P_PORT,
) -> list[NodeSpec]:
    """Ports, credentials and data directories of every node; nothing is started."""
    return [
        NodeSpec(
            name=role,
            rpc_port=base_rpc + index,
            p2p_port=base_p2p + index,
            user=role.replace("-", ""),
            password=secrets.token_hex(16),
            datadir=str(directory / role),
        )
        for index, role in enumerate(roles)
    ]


def bitcoind_args(node: NodeSpec, peers: Sequence[NodeSpec]) -> list[str]:
    """Command line of one node: its own ports, REST + txindex, links to every other node."""
    return [
        "-regtest",
        f"-datadir={node.datadir}",
        f"-port={node.p2p_port}",
        f"-rpcport={node.rpc_port}",
        f"-bind=127.0.0.1:{node.p2p_port}",
        "-rpcbind=127.0.0.1",
        "-rpcallowip=127.0.0.1",
        f"-rpcuser={node.user}",
        f"-rpcpassword={node.password}",
        "-server",
        "-rest",
        "-txindex=1",
        "-listen=1",
        "-dnsseed=0",
        "-discover=0",
        "-fallbackfee=0.0002",
        "-printtoconsole=0",
        # CHAIN-16: the role in the user agent ("/Satoshi:29.0.0(gate-north)/"), so a
        # peer list can say which node is which without a lookup table.
        f"-uacomment={node.name}",
        *[f"-addnode={peer.p2p_address}" for peer in peers if peer.name != node.name],
    ]


def find_bitcoind() -> str | None:
    """``BITCOIND``, then ``PATH``, then the pinned local install (as the tests do)."""
    candidates = [
        os.environ.get("BITCOIND"),
        shutil.which("bitcoind"),
        str(Path.home() / ".local/opt/bitcoin-29.0/bin/bitcoind"),
    ]
    return next((c for c in candidates if c and Path(c).is_file()), None)


def wait_ready(
    node: NodeSpec, process: subprocess.Popen | None = None, timeout: float = 60
) -> None:
    deadline = time.monotonic() + timeout
    rpc = node.rpc(timeout=5)
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise RuntimeError(f"bitcoind {node.name} exited with {process.returncode}")
        try:
            rpc.call("getblockchaininfo")
            return
        except (OSError, RpcError):
            time.sleep(0.25)
    raise TimeoutError(f"bitcoind {node.name} did not become ready")


def wait_for(condition: Callable[[], bool], timeout: float = 30, what: str = "condition") -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if condition():
            return
        time.sleep(0.2)
    raise TimeoutError(f"timed out waiting for {what}")


def heights(nodes: Sequence[NodeSpec]) -> dict[str, int]:
    return {node.name: node.rpc().call("getblockcount") for node in nodes}


def wait_in_sync(nodes: Sequence[NodeSpec], timeout: float = 30) -> int:
    """Every node at the same tip; returns that height."""

    def same_tip() -> bool:
        tips = {node.rpc().call("getbestblockhash") for node in nodes}
        return len(tips) == 1

    wait_for(same_tip, timeout, "the nodes to agree on the tip")
    return nodes[0].rpc().call("getblockcount")


def connect_mesh(nodes: Sequence[NodeSpec], timeout: float = 30) -> None:
    """Every node linked to every other one (``addnode ... onetry`` speeds up the start)."""
    for node in nodes:
        rpc = node.rpc()
        for peer in nodes:
            if peer.name != node.name:
                try:
                    rpc.call("addnode", peer.p2p_address, "onetry")
                except RpcError:
                    pass
    wait_for(
        lambda: all(node.rpc().call("getconnectioncount") >= len(nodes) - 1 for node in nodes),
        timeout,
        "every node to see every peer",
    )


def ensure_wallet(node: NodeSpec, name: str) -> BitcoinRpc:
    rpc = node.rpc()
    if name not in rpc.call("listwallets"):
        try:
            rpc.call("loadwallet", name)
        except RpcError:
            rpc.call("createwallet", name)
    return node.rpc(wallet=name)


def mine(node: NodeSpec, blocks: int = 1) -> list[str]:
    wallet = node.rpc(wallet="miner")
    return wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress"))


def bootstrap(nodes: Sequence[NodeSpec]) -> dict[str, str]:
    """Mature coins on the miner, fund the club wallet, return the API's settings."""
    by_name = {node.name: node for node in nodes}
    miner_node, club_node = by_name[MINER], by_name[CLUB]
    ensure_wallet(miner_node, "miner")
    club = ensure_wallet(club_node, "club")
    if miner_node.rpc().call("getblockcount") < 101:
        mine(miner_node, 101)
    club_address = club.call("getnewaddress", "", "bech32")
    club_pubkey = club.call("getaddressinfo", club_address)["pubkey"]
    if club.call("getbalances")["mine"]["trusted"] < CLUB_FUNDING_BTC / 2:
        # A few outputs, so mints and their fees do not wait on one change output.
        miner = miner_node.rpc(wallet="miner")
        for _ in range(5):
            miner.call(
                "sendtoaddress", club.call("getnewaddress", "", "bech32"), CLUB_FUNDING_BTC / 5
            )
        mine(miner_node, 1)
    wait_in_sync(nodes)
    return {
        "BITCOIND_RPC_URL": club_node.rpc_url,
        "BITCOIND_RPC_USER": club_node.user,
        "BITCOIND_RPC_PASSWORD": club_node.password,
        "CLUB_WALLET": "club",
        "CLUB_PUBKEY": club_pubkey,
    }


def write_config(directory: Path, nodes: Sequence[NodeSpec], api_env: dict[str, str]) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    described = {
        "network": "regtest",
        "miner": MINER,
        "nodes": [
            {**asdict(node), "rpc_url": node.rpc_url, "rest_url": node.rest_url} for node in nodes
        ],
    }
    config = directory / "localnet.json"
    config.write_text(json.dumps(described, indent=2) + "\n")
    env = directory / "api.env"
    env.write_text("".join(f"{key}={value}\n" for key, value in api_env.items()))
    for path in (config, env):
        path.chmod(0o600)


def read_config(directory: Path) -> list[NodeSpec]:
    data = json.loads((directory / "localnet.json").read_text())
    fields = NodeSpec.__dataclass_fields__
    return [NodeSpec(**{k: v for k, v in node.items() if k in fields}) for node in data["nodes"]]


def describe(nodes: Sequence[NodeSpec]) -> list[dict]:
    """One line per node: tip, peers, mempool; ``reachable: False`` when it does not answer."""
    rows = []
    for node in nodes:
        try:
            rpc = node.rpc(timeout=3)
            info = rpc.call("getblockchaininfo")
            rows.append(
                {
                    "node": node.name,
                    "height": info["blocks"],
                    "tip": info["bestblockhash"],
                    "peers": rpc.call("getconnectioncount"),
                    "mempool": rpc.call("getmempoolinfo")["size"],
                    "rest": node.rest_url,
                    "reachable": True,
                }
            )
        except (OSError, RpcError):
            rows.append({"node": node.name, "reachable": False})
    return rows


class Network:
    """Starts the nodes of a plan, links them and stops them again."""

    def __init__(self, nodes: Sequence[NodeSpec], binary: str) -> None:
        self.nodes = list(nodes)
        self.binary = binary
        self.processes: dict[str, subprocess.Popen] = {}

    def start(self) -> None:
        for node in self.nodes:
            Path(node.datadir).mkdir(parents=True, exist_ok=True)
            self.processes[node.name] = subprocess.Popen(
                [self.binary, *bitcoind_args(node, self.nodes)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        for node in self.nodes:
            wait_ready(node, self.processes[node.name])
        connect_mesh(self.nodes)

    def stop(self) -> None:
        for node in self.nodes:
            process = self.processes.get(node.name)
            if process is None or process.poll() is not None:
                continue
            try:
                node.rpc(timeout=5).call("stop")
            except (OSError, RpcError):
                process.terminate()
        for process in self.processes.values():
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                process.kill()


def _up(args: argparse.Namespace, out) -> int:
    binary = args.bitcoind or find_bitcoind()
    if binary is None:
        print("localnet: bitcoind not found (set BITCOIND)", file=sys.stderr)
        return 1
    directory = Path(args.dir)
    if args.fresh and directory.exists():
        shutil.rmtree(directory)
    nodes = plan(directory)
    network = Network(nodes, binary)
    stopping = False

    def stop_soon(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop_soon)
    signal.signal(signal.SIGINT, stop_soon)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "localnet.pid").write_text(f"{os.getpid()}\n")
    try:
        network.start()
        api_env = bootstrap(nodes)
        write_config(directory, nodes, api_env)
        for row in describe(nodes):
            print(
                f"{row['node']:<11} height {row['height']:>4}  peers {row['peers']}  {row['rest']}",
                file=out,
            )
        print(f"api settings: {directory / 'api.env'}", file=out, flush=True)
        next_block = time.monotonic() + args.block_interval
        while not stopping:
            if args.block_interval > 0 and time.monotonic() >= next_block:
                mine(next(node for node in nodes if node.name == MINER))
                next_block = time.monotonic() + args.block_interval
            time.sleep(0.2)
    finally:
        network.stop()
        (directory / "localnet.pid").unlink(missing_ok=True)
    return 0


def _status(args: argparse.Namespace, out) -> int:
    directory = Path(args.dir)
    if not (directory / "localnet.json").exists():
        print("localnet: not started (no localnet.json)", file=sys.stderr)
        return 1
    rows = describe(read_config(directory))
    if args.json:
        print(json.dumps(rows, indent=2), file=out)
    else:
        for row in rows:
            if row["reachable"]:
                print(
                    f"{row['node']:<11} height {row['height']:>4}  peers {row['peers']}  "
                    f"mempool {row['mempool']:>3}  tip {row['tip'][:16]}…",
                    file=out,
                )
            else:
                print(f"{row['node']:<11} unreachable", file=out)
    return 0 if all(row["reachable"] for row in rows) else 1


def _down(args: argparse.Namespace, out) -> int:
    pidfile = Path(args.dir) / "localnet.pid"
    if not pidfile.exists():
        print("localnet: not running", file=out)
        return 0
    os.kill(int(pidfile.read_text()), signal.SIGTERM)
    wait_for(lambda: not pidfile.exists(), 60, "the network to stop")
    print("localnet: stopped", file=out)
    return 0


def main(argv: Sequence[str] | None = None, out=None) -> int:
    out = out or sys.stdout
    parser = argparse.ArgumentParser(
        prog="campus_tickets_chain.localnet", description=__doc__.split("\n\n")[0]
    )
    parser.add_argument(
        "--dir", default=str(DEFAULT_DIR), help="network directory (default .localnet)"
    )
    sub = parser.add_subparsers(dest="command", required=True)
    up = sub.add_parser("up", help="start the nodes, fund the club wallet, mine blocks")
    up.add_argument(
        "--block-interval", type=float, default=10.0, help="seconds between blocks (0: none)"
    )
    up.add_argument("--fresh", action="store_true", help="delete the network directory first")
    up.add_argument("--bitcoind", help="bitcoind binary (default: BITCOIND, PATH, ~/.local/opt)")
    status = sub.add_parser("status", help="tip, peers and mempool of every node")
    status.add_argument("--json", action="store_true")
    sub.add_parser("down", help="stop a network started by up")
    args = parser.parse_args(argv)
    return {"up": _up, "status": _status, "down": _down}[args.command](args, out)


if __name__ == "__main__":
    sys.exit(main())
