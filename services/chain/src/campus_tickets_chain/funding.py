"""Club wallet funding and the fee UTXO pool (CHAIN-10).

Every ticket move needs a confirmed coin of the club's to pay its fee
(CHAIN-07 funds the PSBT from the wallet). One big coin would serialize the
moves: each one would spend the previous one's unconfirmed change. The pool
keeps ``count`` coins of ``utxo_sat`` each, labelled ``FEE_POOL_LABEL``, so
that many moves can be funded in the same block.

Funding the wallet itself:

- regtest: ``mine_to_wallet`` mines coinbase coins to the wallet;
- signet: coins come from a public faucet. ``receive_address`` gives the
  address to paste there and ``wait_for_balance`` polls until they confirm.

``split_fee_coins`` (CHAIN-11) breaks spare coins into pool coins with exactly
chosen inputs; ``funding_health`` warns before the fee money runs out.

Mainnet is refused everywhere. CLI: ``python -m campus_tickets_chain.funding``.
"""

from __future__ import annotations

import argparse
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Protocol

from campus_tickets_chain.mint import SAT_PER_BTC, btc_to_sat
from campus_tickets_chain.rpc import BitcoinRpc, RpcError
from campus_tickets_chain.tx import TICKET_OUTPUT_VALUE_SAT

FEE_POOL_LABEL = "campus-tickets/fee-pool"
FAUCET_LABEL = "campus-tickets/faucet"
DEFAULT_POOL_COUNT = 20
# A move is ~250-400 vB; 10,000 sat pays it at 25 sat/vB or more and leaves change.
DEFAULT_UTXO_SAT = 10_000
MAX_POOL_COUNT = 200
ALLOWED_NETWORKS = ("regtest", "signet")
COINBASE_MATURITY = 100


class Rpc(Protocol):
    def call(self, method: str, *params: Any) -> Any: ...


class FundingError(RuntimeError):
    pass


def sat_to_btc(sat: int) -> Decimal:
    return Decimal(sat) / SAT_PER_BTC


def check_network(rpc: Rpc) -> str:
    """The node's chain name; FundingError unless regtest or signet."""
    chain = rpc.call("getblockchaininfo")["chain"]
    if chain not in ALLOWED_NETWORKS:
        raise FundingError(f"the club wallet runs only on regtest or signet, not {chain!r}")
    return chain


def open_wallet(node: BitcoinRpc, name: str) -> BitcoinRpc:
    """Load the named wallet, creating it on first use; returns an RPC scoped to it."""
    check_network(node)
    if name not in node.call("listwallets"):
        known = {w["name"] for w in node.call("listwalletdir")["wallets"]}
        if name in known:
            node.call("loadwallet", name)
        else:
            node.call("createwallet", name)
    return node.for_wallet(name)


def receive_address(wallet: Rpc) -> str:
    """A fresh bech32 address to paste into a signet faucet."""
    check_network(wallet)
    return wallet.call("getnewaddress", FAUCET_LABEL, "bech32")


def mine_to_wallet(wallet: Rpc, blocks: int = COINBASE_MATURITY + 1) -> list[str]:
    """Regtest only: mine ``blocks`` to the wallet (101 makes the first coinbase spendable)."""
    if check_network(wallet) != "regtest":
        raise FundingError("mining is only possible on regtest; use a signet faucet")
    if not 1 <= blocks <= 1000:
        raise ValueError("blocks must be between 1 and 1000")
    return wallet.call("generatetoaddress", blocks, wallet.call("getnewaddress", "", "bech32"))


def trusted_balance_sat(wallet: Rpc) -> int:
    """Confirmed coins plus the wallet's own unconfirmed change (Core's "trusted")."""
    return btc_to_sat(wallet.call("getbalances")["mine"]["trusted"])


def wait_for_balance(
    wallet: Rpc,
    min_sat: int,
    *,
    timeout_s: float = 3600,
    poll_s: float = 30,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> int:
    """Poll until the trusted balance reaches ``min_sat``; returns it.

    A faucet payment counts once it confirms; signet blocks come every ~10
    minutes, so this takes a while.
    """
    check_network(wallet)
    deadline = clock() + timeout_s
    while True:
        balance = trusted_balance_sat(wallet)
        if balance >= min_sat:
            return balance
        if clock() >= deadline:
            raise FundingError(
                f"balance is {balance} sat after {timeout_s:.0f} s, needed {min_sat}"
            )
        sleep(poll_s)


# --- Fee pool ---------------------------------------------------------------------


@dataclass(frozen=True)
class PoolStatus:
    network: str
    target_count: int
    utxo_sat: int
    confirmed: int  # pool coins with at least one confirmation
    unconfirmed: int
    pool_sat: int
    spendable_sat: int  # trusted wallet balance outside the pool

    @property
    def missing(self) -> int:
        """Coins to add to reach the target (unconfirmed coins count as on the way)."""
        return max(0, self.target_count - self.confirmed - self.unconfirmed)

    @property
    def ready(self) -> bool:
        return self.confirmed >= self.target_count


def _pool_coins(wallet: Rpc) -> list[dict[str, Any]]:
    return [c for c in wallet.call("listunspent", 0) if c.get("label") == FEE_POOL_LABEL]


def _check_pool_args(count: int, utxo_sat: int) -> None:
    if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= MAX_POOL_COUNT:
        raise ValueError(f"pool count must be an integer between 1 and {MAX_POOL_COUNT}")
    # Never the ticket output size: refills and status must not mistake tickets for fee coins.
    if isinstance(utxo_sat, bool) or not isinstance(utxo_sat, int) or utxo_sat < 2_000:
        raise ValueError("fee coins must be whole satoshis, at least 2,000 sat")


def pool_status(
    wallet: Rpc, *, count: int = DEFAULT_POOL_COUNT, utxo_sat: int = DEFAULT_UTXO_SAT
) -> PoolStatus:
    _check_pool_args(count, utxo_sat)
    network = check_network(wallet)
    coins = _pool_coins(wallet)
    confirmed = [c for c in coins if c["confirmations"] >= 1]
    pool_sat = sum(btc_to_sat(c["amount"]) for c in coins)
    # Pool coins counted in the trusted balance: confirmed, or our own refill in the mempool.
    trusted_pool_sat = sum(btc_to_sat(c["amount"]) for c in coins if c["safe"])
    return PoolStatus(
        network=network,
        target_count=count,
        utxo_sat=utxo_sat,
        confirmed=len(confirmed),
        unconfirmed=len(coins) - len(confirmed),
        pool_sat=pool_sat,
        spendable_sat=trusted_balance_sat(wallet) - trusted_pool_sat,
    )


def _shield(wallet: Rpc) -> list[dict[str, Any]]:
    """Lock pool coins and ticket-sized coins so a refill never spends them."""
    already = {(c["txid"], c["vout"]) for c in wallet.call("listlockunspent")}
    coins = [
        {"txid": c["txid"], "vout": c["vout"]}
        for c in wallet.call("listunspent", 0)
        if (c.get("label") == FEE_POOL_LABEL or btc_to_sat(c["amount"]) <= TICKET_OUTPUT_VALUE_SAT)
        and (c["txid"], c["vout"]) not in already
    ]
    if coins:
        wallet.call("lockunspent", False, coins)
    return coins


def refill_pool(
    wallet: Rpc,
    *,
    count: int = DEFAULT_POOL_COUNT,
    utxo_sat: int = DEFAULT_UTXO_SAT,
    fee_rate_sat_vb: int = 2,
) -> str | None:
    """Send the missing pool coins to fresh labelled addresses in one transaction.

    Returns the txid, or None when the pool is already full. Ticket outputs and
    existing pool coins are never spent to pay for it.
    """
    status = pool_status(wallet, count=count, utxo_sat=utxo_sat)
    if status.missing == 0:
        return None
    if not 1 <= fee_rate_sat_vb <= 1000:
        raise ValueError("fee rate must be between 1 and 1000 sat/vB")
    needed = status.missing * utxo_sat
    if status.spendable_sat < needed:
        raise FundingError(
            f"{status.missing} fee coins need {needed} sat plus fees; "
            f"the wallet has {status.spendable_sat} sat outside the pool"
        )
    outputs = [
        {wallet.call("getnewaddress", FEE_POOL_LABEL, "bech32"): sat_to_btc(utxo_sat)}
        for _ in range(status.missing)
    ]
    shielded = _shield(wallet)
    try:
        sent = wallet.call(
            "send", outputs, None, "unset", fee_rate_sat_vb, {"change_type": "bech32"}
        )
    except RpcError as exc:
        raise FundingError(f"could not fund the pool: {exc.message}") from exc
    finally:
        if shielded:
            wallet.call("lockunspent", True, shielded)
    if not sent.get("complete"):
        raise FundingError("the wallet could not sign the pool transaction")
    return sent["txid"]


# --- Splitting spare coins into pool coins (CHAIN-11) -------------------------------

# P2WPKH sizes in vbytes, rounded up so the paid rate is never below the asked one.
TX_OVERHEAD_VB = 11
P2WPKH_INPUT_VB = 68
P2WPKH_OUTPUT_VB = 31
# Change smaller than this is left to the fee: a coin of ticket size (1,000 sat)
# would be shielded as a ticket, and a tiny coin costs more to spend than it holds.
MIN_CHANGE_SAT = 2_000
MAX_SPLIT_INPUTS = 50


@dataclass(frozen=True)
class SplitPlan:
    inputs: tuple[dict[str, Any], ...]  # {"txid", "vout", "sat"}
    outputs: int  # pool coins created
    utxo_sat: int
    fee_sat: int
    change_sat: int  # 0: no change output

    @property
    def vsize(self) -> int:
        return split_vsize(len(self.inputs), self.outputs, change=self.change_sat > 0)


@dataclass(frozen=True)
class SplitResult:
    txid: str
    created: int
    fee_sat: int
    still_missing: int


def split_vsize(inputs: int, outputs: int, *, change: bool) -> int:
    return TX_OVERHEAD_VB + inputs * P2WPKH_INPUT_VB + (outputs + int(change)) * P2WPKH_OUTPUT_VB


def _is_spare(entry: dict[str, Any]) -> bool:
    """A confirmed wallet coin that is neither a pool coin nor ticket-sized."""
    return (
        entry.get("label") != FEE_POOL_LABEL
        and entry.get("spendable", True)
        and entry.get("solvable", True)
        and entry.get("safe", True)
        and entry["confirmations"] >= 1
        and btc_to_sat(entry["amount"]) > TICKET_OUTPUT_VALUE_SAT
    )


def plan_split(
    coins: list[dict[str, Any]], *, missing: int, utxo_sat: int, fee_rate_sat_vb: int
) -> SplitPlan | None:
    """Which spare coins to break into how many pool coins (pure, no RPC).

    Largest coins first, until they pay for ``missing`` coins plus the fee or
    ``MAX_SPLIT_INPUTS`` is reached. When the spare money is short, the plan
    makes as many pool coins as it can; None when it cannot make even one.
    """
    if missing < 1:
        return None
    spare = sorted(
        (
            {"txid": c["txid"], "vout": c["vout"], "sat": btc_to_sat(c["amount"])}
            for c in coins
            if _is_spare(c)
        ),
        key=lambda c: (-c["sat"], c["txid"], c["vout"]),
    )
    chosen: list[dict[str, Any]] = []
    total = 0
    for entry in spare[:MAX_SPLIT_INPUTS]:
        chosen.append(entry)
        total += entry["sat"]
        if (
            total
            >= missing * utxo_sat + split_vsize(len(chosen), missing, change=True) * fee_rate_sat_vb
        ):
            break
    for outputs in range(missing, 0, -1):
        with_change = split_vsize(len(chosen), outputs, change=True) * fee_rate_sat_vb
        change = total - outputs * utxo_sat - with_change
        if change >= MIN_CHANGE_SAT:
            return SplitPlan(tuple(chosen), outputs, utxo_sat, with_change, change)
        no_change = split_vsize(len(chosen), outputs, change=False) * fee_rate_sat_vb
        leftover = total - outputs * utxo_sat - no_change
        if leftover >= 0:
            return SplitPlan(tuple(chosen), outputs, utxo_sat, no_change + leftover, 0)
    return None


def split_fee_coins(
    wallet: Rpc,
    *,
    count: int = DEFAULT_POOL_COUNT,
    utxo_sat: int = DEFAULT_UTXO_SAT,
    fee_rate_sat_vb: int = 2,
) -> SplitResult | None:
    """Break the wallet's largest spare coins into the missing pool coins.

    Unlike ``refill_pool`` it never lets Core pick the coins: the inputs are
    exactly the planned spare coins (confirmed, not pool, not ticket-sized), so
    tickets and pool coins are safe without locking anything, and a wallet that
    cannot fill the whole pool still gets as many coins as its money allows.
    None when the pool is already full.
    """
    status = pool_status(wallet, count=count, utxo_sat=utxo_sat)
    if status.missing == 0:
        return None
    if not 1 <= fee_rate_sat_vb <= 1000:
        raise ValueError("fee rate must be between 1 and 1000 sat/vB")
    plan = plan_split(
        wallet.call("listunspent", 1),
        missing=status.missing,
        utxo_sat=utxo_sat,
        fee_rate_sat_vb=fee_rate_sat_vb,
    )
    if plan is None:
        raise FundingError(
            f"no spare coin can pay for a {utxo_sat} sat fee coin at {fee_rate_sat_vb} sat/vB; "
            "fund the wallet first"
        )
    outputs: list[dict[str, Decimal]] = [
        {wallet.call("getnewaddress", FEE_POOL_LABEL, "bech32"): sat_to_btc(utxo_sat)}
        for _ in range(plan.outputs)
    ]
    if plan.change_sat:
        outputs.append({wallet.call("getrawchangeaddress", "bech32"): sat_to_btc(plan.change_sat)})
    inputs = [{"txid": c["txid"], "vout": c["vout"]} for c in plan.inputs]
    try:
        raw = wallet.call("createrawtransaction", inputs, outputs)
        signed = wallet.call("signrawtransactionwithwallet", raw)
        if not signed.get("complete"):
            raise FundingError("the wallet could not sign the split transaction")
        accepted = wallet.call("testmempoolaccept", [signed["hex"]])[0]
        if not accepted.get("allowed"):
            raise FundingError(f"the node refuses the split: {accepted.get('reject-reason')}")
        txid = wallet.call("sendrawtransaction", signed["hex"])
    except RpcError as exc:
        raise FundingError(f"could not split the coins: {exc.message}") from exc
    return SplitResult(txid, plan.outputs, plan.fee_sat, status.missing - plan.outputs)


# --- Low balance warning (CHAIN-11) -------------------------------------------------

HEALTH_LEVELS = ("ok", "low", "critical")
EXIT_CODES = {"ok": 0, "low": 2, "critical": 3}


@dataclass(frozen=True)
class FundingHealth:
    level: str  # "ok" | "low" | "critical"
    moves_left: int  # moves the pool and the spare balance can still pay for
    warn_moves: int
    problems: tuple[str, ...]


def funding_health(status: PoolStatus, *, warn_moves: int | None = None) -> FundingHealth:
    """Is the club wallet about to run out of fee money?

    One pool coin (or ``utxo_sat`` of spare balance) pays for one move. Below
    ``warn_moves`` (default: half the pool) the level is "low"; with nothing
    left to pay a fee it is "critical", and ticket moves will fail.
    """
    if warn_moves is None:
        warn_moves = max(1, status.target_count // 2)
    if isinstance(warn_moves, bool) or not isinstance(warn_moves, int) or warn_moves < 1:
        raise ValueError("warn_moves must be a positive integer")
    pool_coins = status.confirmed + status.unconfirmed
    moves_left = pool_coins + max(0, status.spendable_sat) // status.utxo_sat
    problems: list[str] = []
    level = "ok"
    if moves_left == 0:
        level = "critical"
        problems.append(
            "Kulüp cüzdanında taşıma ücretini ödeyecek para kalmadı; "
            "bilet devirleri başarısız olur."
        )
    elif moves_left < warn_moves:
        level = "low"
        problems.append(f"Yalnızca {moves_left} taşımaya yetecek ücret kaldı (eşik {warn_moves}).")
    short_sat = status.missing * status.utxo_sat - status.spendable_sat
    if status.missing and short_sat > 0:
        level = "critical" if level == "critical" else "low"
        problems.append(
            f"Havuzu tamamlamak için en az {short_sat} sat daha gerekiyor "
            f"({status.missing} coin eksik)."
        )
    elif status.missing and pool_coins == 0:
        level = "critical" if level == "critical" else "low"
        problems.append("Ücret havuzu boş; `split` ile yedek bakiyeden havuz coin'i oluşturun.")
    return FundingHealth(level, moves_left, warn_moves, tuple(problems))


# --- CLI --------------------------------------------------------------------------


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m campus_tickets_chain.funding",
        description="Fund the club wallet and keep its fee UTXO pool full (regtest/signet).",
    )
    parser.add_argument("--rpc", default="http://127.0.0.1:38332", help="node RPC URL")
    parser.add_argument("--user", help="RPC user")
    parser.add_argument("--password", help="RPC password")
    parser.add_argument("--cookie", help="RPC .cookie file instead of user/password")
    parser.add_argument("--wallet", default="club", help="wallet name (created if missing)")
    parser.add_argument("--count", type=int, default=DEFAULT_POOL_COUNT)
    parser.add_argument("--utxo-sat", type=int, default=DEFAULT_UTXO_SAT)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="balance and pool state")
    check = commands.add_parser(
        "check", help="low balance warning; exit code 0 ok, 2 low, 3 critical (for cron)"
    )
    check.add_argument(
        "--warn-moves", type=int, help="warn below this many moves (default count/2)"
    )
    commands.add_parser("address", help="an address for the signet faucet")
    mine = commands.add_parser("mine", help="regtest: mine coins to the wallet")
    mine.add_argument("--blocks", type=int, default=COINBASE_MATURITY + 1)
    wait = commands.add_parser("wait", help="wait for a confirmed balance")
    wait.add_argument("--min-sat", type=int, required=True)
    wait.add_argument("--timeout", type=float, default=3600)
    refill = commands.add_parser("refill", help="top the fee pool up to --count coins")
    refill.add_argument("--fee-rate", type=int, default=2, help="sat/vB")
    split = commands.add_parser("split", help="break spare coins into the missing pool coins")
    split.add_argument("--fee-rate", type=int, default=2, help="sat/vB")
    return parser


def _describe(status: PoolStatus, health: FundingHealth | None = None) -> str:
    state = "hazır" if status.ready else f"{status.missing} eksik"
    health = health or funding_health(status)
    lines = [
        f"ağ: {status.network}",
        f"havuz: {status.confirmed}/{status.target_count} onaylı, "
        f"{status.unconfirmed} onay bekliyor ({state}), {status.pool_sat} sat",
        f"havuz dışı kullanılabilir bakiye: {status.spendable_sat} sat",
        f"kalan taşıma: {status_label(health)}",
    ]
    lines += [f"UYARI: {problem}" for problem in health.problems]
    return "\n".join(lines)


def status_label(health: FundingHealth) -> str:
    word = {"ok": "yeterli", "low": "düşük", "critical": "kritik"}[health.level]
    return f"{health.moves_left} ({word})"


def main(argv: list[str] | None = None, *, node_factory=BitcoinRpc, out=None) -> int:
    out = out or sys.stdout  # looked up per call, so redirection and capture work
    args = _parser().parse_args(argv)
    try:
        node = node_factory(
            args.rpc, user=args.user, password=args.password, cookie_file=args.cookie
        )
        wallet = open_wallet(node, args.wallet)
        if args.command == "status":
            print(
                _describe(pool_status(wallet, count=args.count, utxo_sat=args.utxo_sat)), file=out
            )
        elif args.command == "check":
            status = pool_status(wallet, count=args.count, utxo_sat=args.utxo_sat)
            health = funding_health(status, warn_moves=args.warn_moves)
            print(_describe(status, health), file=out)
            return EXIT_CODES[health.level]
        elif args.command == "address":
            print(receive_address(wallet), file=out)
        elif args.command == "mine":
            print(f"{len(mine_to_wallet(wallet, args.blocks))} blok kazıldı", file=out)
        elif args.command == "wait":
            balance = wait_for_balance(wallet, args.min_sat, timeout_s=args.timeout)
            print(f"bakiye: {balance} sat", file=out)
        elif args.command == "refill":
            txid = refill_pool(
                wallet, count=args.count, utxo_sat=args.utxo_sat, fee_rate_sat_vb=args.fee_rate
            )
            print(txid or "havuz zaten dolu", file=out)
        elif args.command == "split":
            result = split_fee_coins(
                wallet, count=args.count, utxo_sat=args.utxo_sat, fee_rate_sat_vb=args.fee_rate
            )
            if result is None:
                print("havuz zaten dolu", file=out)
            else:
                print(result.txid, file=out)
                print(
                    f"{result.created} ücret coin'i oluşturuldu, ücret {result.fee_sat} sat"
                    + (f", {result.still_missing} eksik kaldı" if result.still_missing else ""),
                    file=out,
                )
    except (FundingError, ValueError) as exc:
        print(f"hata: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
