"""CHAIN-06: confirmation tracking, fee bump checks and mint notices, on a fake wallet."""

from __future__ import annotations

import json
import logging
from decimal import Decimal

import pytest
from campus_tickets_chain import mint_notices
from campus_tickets_chain.confirmations import ConfirmationTracker, fee_rate_of
from campus_tickets_chain.mint import MintResult
from campus_tickets_chain.mint_notices import JsonlSink, MintMonitor, log_sink, message_for
from campus_tickets_chain.rbf import (
    FeeBump,
    RbfError,
    _check_outputs,
    bump_fee,
    incremental_relay_rate,
    replacement_rate,
)
from campus_tickets_chain.rpc import RpcError

A = "aa" * 32
B = "bb" * 32
C = "cc" * 32


class FakeWallet:
    """``gettransaction`` and ``getmempoolentry`` over a dict of transactions."""

    def __init__(self, tip=200):
        self.tip = tip
        self.txs = {}  # txid -> gettransaction result
        self.mempool = {}  # txid -> getmempoolentry result
        self.estimate = None  # BTC/kvB
        self.network = {"incrementalfee": Decimal("0.00001")}
        self.calls = []

    def send(self, txid, *, fee_btc="0.00000500", vsize=250):
        self.txs[txid] = {"txid": txid, "confirmations": 0, "walletconflicts": [], "hex": "00"}
        self.mempool[txid] = {"vsize": vsize, "fees": {"base": Decimal(fee_btc)}}

    def mine(self, txid, height=None):
        self.tip += 1
        self.mempool.pop(txid, None)
        self.txs[txid].update(
            confirmations=1, blockheight=height or self.tip, blockhash=f"h{self.tip}"
        )

    def bury(self, txid, depth):
        self.tip += depth
        self.txs[txid]["confirmations"] += depth

    def unmine(self, txid, back_in_mempool=True):
        tx = self.txs[txid]
        tx.update(confirmations=0)
        tx.pop("blockheight", None)
        tx.pop("blockhash", None)
        if back_in_mempool:
            self.mempool[txid] = {"vsize": 250, "fees": {"base": Decimal("0.000005")}}

    def call(self, method, *params):
        self.calls.append(method)
        if method == "getblockcount":
            return self.tip
        if method == "gettransaction":
            return dict(self.txs[params[0]])
        if method == "getmempoolentry":
            if params[0] not in self.mempool:
                raise RpcError(method, {"code": -5, "message": "Transaction not in mempool"})
            return self.mempool[params[0]]
        if method == "getnetworkinfo":
            return self.network
        if method == "estimatesmartfee":
            return {"feerate": self.estimate} if self.estimate is not None else {"errors": ["none"]}
        if method == "getmempoolinfo":
            return {"mempoolminfee": Decimal("0.00001"), "minrelaytxfee": Decimal("0.00001")}
        raise AssertionError(method)


def kinds(events):
    return [e.kind for e in events]


# --- ConfirmationTracker --------------------------------------------------------------


def test_seen_confirmed_final_with_two_confirmations_required():
    wallet = FakeWallet()
    wallet.send(A)
    tracker = ConfirmationTracker(wallet, required=2)
    tracker.track(A, label="spring")
    (seen,) = tracker.poll()
    assert (seen.kind, seen.label, seen.fee_rate) == ("seen", "spring", Decimal("2.000"))
    assert tracker.poll() == []  # nothing changed
    wallet.mine(A)
    (confirmed,) = tracker.poll()
    assert (confirmed.kind, confirmed.block_height, confirmed.confirmations) == (
        "confirmed",
        201,
        1,
    )
    assert tracker.state(A) == "confirmed"
    wallet.bury(A, 1)
    (final,) = tracker.poll()
    assert (final.kind, final.confirmations) == ("final", 2)
    assert tracker.tracked() == []  # done with it


def test_one_confirmation_is_confirmed_and_final_at_once():
    wallet = FakeWallet()
    wallet.send(A)
    tracker = ConfirmationTracker(wallet)
    tracker.track(A.upper())  # ids are compared in lower case
    wallet.mine(A)
    assert kinds(tracker.poll()) == ["confirmed", "final"]


def test_stuck_once_per_wait_after_the_given_blocks():
    wallet = FakeWallet()
    wallet.send(A, fee_btc="0.00000250")
    tracker = ConfirmationTracker(wallet, stuck_after=3)
    tracker.track(A)
    assert kinds(tracker.poll()) == ["seen"]
    wallet.tip += 2
    assert tracker.poll() == []
    wallet.tip += 1
    (stuck,) = tracker.poll()
    assert (stuck.kind, stuck.waited_blocks, stuck.fee_rate) == ("stuck", 3, Decimal("1.000"))
    wallet.tip += 5
    assert tracker.poll() == []  # reported once


def test_reorg_then_confirmed_again():
    wallet = FakeWallet()
    wallet.send(A)
    tracker = ConfirmationTracker(wallet, required=6)
    tracker.track(A)
    wallet.mine(A)
    assert kinds(tracker.poll()) == ["confirmed"]  # mined before the first poll
    wallet.unmine(A)
    reorged, seen = tracker.poll()
    assert (reorged.kind, reorged.block_height) == ("reorged", 201)
    assert seen.kind == "seen"
    wallet.mine(A)
    assert kinds(tracker.poll()) == ["confirmed"]


def test_replaced_by_the_wallets_own_bump_or_a_conflict_in_the_mempool():
    wallet = FakeWallet()
    for txid in (A, B):
        wallet.send(txid)
    tracker = ConfirmationTracker(wallet)
    tracker.track(A)
    tracker.track(B)
    tracker.poll()
    # A: bumpfee sets replaced_by_txid. B: replaced by C, which only shows as a conflict.
    wallet.mempool.pop(A)
    wallet.txs[A]["replaced_by_txid"] = C
    wallet.mempool.pop(B)
    wallet.send(C)
    wallet.txs[B]["walletconflicts"] = [C]
    events = {e.txid: e for e in tracker.poll()}
    assert (events[A].kind, events[A].replaced_by) == ("replaced", C)
    assert (events[B].kind, events[B].replaced_by) == ("replaced", C)
    assert tracker.tracked() == []


def test_conflicted_when_a_conflict_is_mined():
    wallet = FakeWallet()
    wallet.send(A)
    tracker = ConfirmationTracker(wallet)
    tracker.track(A)
    wallet.mempool.pop(A)
    wallet.txs[A].update(confirmations=-1, walletconflicts=[B])
    (event,) = tracker.poll()
    assert (event.kind, event.replaced_by, event.confirmations) == ("conflicted", B, -1)
    assert tracker.tracked() == []


def test_dropped_once_then_seen_again_when_rebroadcast():
    wallet = FakeWallet()
    wallet.send(A)
    tracker = ConfirmationTracker(wallet, stuck_after=2)
    tracker.track(A)
    tracker.poll()
    entry = wallet.mempool.pop(A)
    assert kinds(tracker.poll()) == ["dropped"]
    assert tracker.poll() == []
    wallet.tip += 5
    wallet.mempool[A] = entry
    assert kinds(tracker.poll()) == ["seen"]  # the stuck clock starts again
    wallet.tip += 2
    assert kinds(tracker.poll()) == ["stuck"]


def test_snapshot_round_trips_through_json():
    wallet = FakeWallet()
    wallet.send(A)
    tracker = ConfirmationTracker(wallet, required=3, stuck_after=4)
    tracker.track(A, label="spring")
    tracker.poll()
    data = json.loads(json.dumps(tracker.snapshot()))
    again = ConfirmationTracker.restore(wallet, data)
    assert again.snapshot() == tracker.snapshot()
    assert again.poll() == []  # "seen" is not reported twice
    wallet.tip += 4
    assert kinds(again.poll()) == ["stuck"]


def test_rejects_bad_settings_and_passes_other_rpc_errors():
    with pytest.raises(ValueError):
        ConfirmationTracker(FakeWallet(), required=0)
    with pytest.raises(ValueError):
        ConfirmationTracker(FakeWallet(), stuck_after=0)
    wallet = FakeWallet()
    wallet.send(A)
    original = wallet.call

    def broken(method, *params):
        if method == "getmempoolentry":
            raise RpcError(method, {"code": -1, "message": "boom"})
        return original(method, *params)

    wallet.call = broken
    tracker = ConfirmationTracker(wallet)
    tracker.track(A)
    with pytest.raises(RpcError):
        tracker.poll()


def test_fee_rate_of_a_mempool_entry():
    assert fee_rate_of({"vsize": 141, "fees": {"base": Decimal("0.00000282")}}) == Decimal("2.000")
    assert fee_rate_of({"vsize": 3, "fees": {"base": Decimal("0.00000010")}}) == Decimal("3.333")


# --- Fee bump checks (the replacement itself is tested on regtest) ---------------------


def out(n, sat, script):
    return {"n": n, "value": Decimal(sat) / Decimal(100_000_000), "scriptPubKey": {"hex": script}}


def test_outputs_must_stay_at_their_vouts():
    original = {"vout": [out(0, 1000, "0014aa"), out(1, 1000, "0014aa"), out(2, 50_000, "0014cc")]}
    same = {"vout": [out(0, 1000, "0014aa"), out(1, 1000, "0014aa"), out(2, 49_000, "0014cc")]}
    assert _check_outputs(original, same, {2}) == (0, 1)
    shuffled = {"vout": [out(0, 1000, "0014aa"), out(1, 49_000, "0014cc"), out(2, 1000, "0014aa")]}
    with pytest.raises(RbfError) as caught:
        _check_outputs(original, shuffled, {2})
    assert caught.value.code == "outputs_changed"
    smaller = {"vout": [out(0, 999, "0014aa"), out(1, 1000, "0014aa"), out(2, 50_000, "0014cc")]}
    with pytest.raises(RbfError):
        _check_outputs(original, smaller, {2})
    extra = {"vout": [*same["vout"], out(3, 1000, "0014dd")]}
    with pytest.raises(RbfError):
        _check_outputs(original, extra, {2})


def test_replacement_rate_adds_at_least_the_incremental_relay_fee():
    wallet = FakeWallet()
    assert incremental_relay_rate(wallet) == Decimal(1)
    assert replacement_rate(wallet, Decimal(2)) == Decimal(3)  # fallback 1 sat/vB < 2 + 1
    assert replacement_rate(wallet, Decimal(2), fee_rate=10) == Decimal(10)
    assert replacement_rate(wallet, Decimal("2.0004"), fee_rate=2) == Decimal("3.001")  # rounded up
    wallet.estimate = Decimal("0.00012")  # 12 sat/vB
    assert replacement_rate(wallet, Decimal(2)) == Decimal(12)
    wallet.network = {}
    assert incremental_relay_rate(wallet) == Decimal(1)


@pytest.mark.parametrize(
    ("setup", "code"),
    [
        (lambda w: w.mine(A), "confirmed"),
        (lambda w: w.txs[A].update(confirmations=-2), "conflicted"),
        (lambda w: w.mempool.pop(A), "not_in_mempool"),
        (lambda w: setattr(w, "estimate", Decimal("0.005")), "fee_too_high"),  # 500 sat/vB
    ],
    ids=["confirmed", "conflicted", "not in mempool", "estimate above the limit"],
)
def test_bump_fee_refuses_before_building_anything(setup, code):
    wallet = FakeWallet()
    wallet.send(A)
    setup(wallet)
    with pytest.raises(RbfError) as caught:
        bump_fee(wallet, A)
    assert caught.value.code == code
    assert "sendrawtransaction" not in wallet.calls


def test_fee_bump_maps_ticket_ids():
    bump = FeeBump(A, B, "00", 500, 1300, Decimal(2), Decimal(5), (0, 1, 2))
    assert bump.moved == {f"{A}:0": f"{B}:0", f"{A}:1": f"{B}:1", f"{A}:2": f"{B}:2"}


# --- Mint notices ----------------------------------------------------------------------


def mint_result(txid, count=3, broadcast=True):
    return MintResult(txid, "00", tuple(range(count)), 1000, "0014aa", 500, count, broadcast)


def test_notices_from_sent_to_final():
    wallet = FakeWallet()
    wallet.send(A)
    got = []
    monitor = MintMonitor(wallet, sinks=[got.append])
    sent = monitor.add(mint_result(A), event_id="bahar-2027")
    assert sent.kind == "mint_sent"
    assert sent.ticket_ids == (f"{A}:0", f"{A}:1", f"{A}:2")
    assert sent.message == f"bahar-2027: 3 biletlik mint ({A[:8]}…) yayınlandı."
    (seen,) = monitor.poll()
    assert seen.message.endswith("mempool'da, 2 sat/vB ücretle onay bekliyor.")
    assert seen.ticket_ids == ()
    wallet.mine(A)
    confirmed, final = monitor.poll()
    assert confirmed.message.endswith("201. blokta onaylandı.")
    assert final.kind == "mint_final"
    assert final.ticket_ids == sent.ticket_ids
    assert "kesinleşti (1 onay)" in final.message
    assert [n.kind for n in got] == ["mint_sent", "mint_seen", "mint_confirmed", "mint_final"]
    assert monitor.following() == []


def test_a_dry_run_cannot_be_followed():
    with pytest.raises(ValueError):
        MintMonitor(FakeWallet()).add(mint_result(A, broadcast=False))


def test_split_mint_is_followed_per_transaction():
    wallet = FakeWallet()
    wallet.send(A)
    wallet.send(B)
    monitor = MintMonitor(wallet)
    sent = monitor.add_all([mint_result(A, 250), mint_result(B, 50)], event_id="e")
    assert [n.tickets for n in sent] == [250, 50]
    assert monitor.following() == sorted([A, B])


def test_stuck_mint_is_bumped_and_the_replacement_followed(monkeypatch):
    wallet = FakeWallet()
    wallet.send(A)
    calls = []

    def fake_bump(w, txid, **kwargs):
        calls.append((txid, kwargs))
        wallet.mempool.pop(A)
        wallet.txs[A]["replaced_by_txid"] = B
        wallet.send(B, fee_btc="0.00001300")
        return FeeBump(A, B, "00", 500, 1300, Decimal(2), Decimal("5.2"), (0, 1, 2))

    monkeypatch.setattr(mint_notices, "bump_fee", fake_bump)
    monitor = MintMonitor(
        wallet,
        tracker=ConfirmationTracker(wallet, stuck_after=2),
        auto_bump=True,
        max_fee_rate=Decimal(20),
    )
    monitor.add(mint_result(A), event_id="e")
    monitor.poll()
    wallet.tip += 2
    stuck, bumped = monitor.poll()
    assert stuck.kind == "mint_stuck"
    assert "2 bloktur onay bekliyor (2 sat/vB)" in stuck.message
    assert calls == [(A, {"fee_rate": None, "conf_target": 6, "max_fee_rate": Decimal(20)})]
    assert bumped.kind == "mint_bumped"
    assert bumped.details["moved"][f"{A}:1"] == f"{B}:1"
    assert bumped.ticket_ids == (f"{B}:0", f"{B}:1", f"{B}:2")
    assert "500 → 1300 sat artırıldı" in bumped.message
    assert monitor.following() == [B]
    assert monitor.tracker.tracked() == [B]  # the old one is not reported as replaced
    wallet.mine(B)
    assert [n.kind for n in monitor.poll()] == ["mint_confirmed", "mint_final"]


def test_a_failed_bump_is_a_notice_and_the_mint_stays_followed(monkeypatch):
    wallet = FakeWallet()
    wallet.send(A)

    def refuse(*_args, **_kwargs):
        raise RbfError("no_change", "no change")

    monkeypatch.setattr(mint_notices, "bump_fee", refuse)
    monitor = MintMonitor(wallet)
    monitor.add(mint_result(A))
    notice = monitor.bump(A)
    assert (notice.kind, notice.details["code"]) == ("mint_bump_failed", "no_change")
    assert notice.message == f"mint: 3 biletlik mint ({A[:8]}…) ücreti artırılamadı: no change."
    assert monitor.following() == [A]
    with pytest.raises(KeyError):
        monitor.bump(C)


def test_dropped_conflicted_reorged_and_replaced_notices():
    wallet = FakeWallet()
    for txid in (A, B, C):
        wallet.send(txid)
    monitor = MintMonitor(wallet, tracker=ConfirmationTracker(wallet, required=3))
    for txid in (A, B, C):
        monitor.add(mint_result(txid), event_id=txid[:2])
    monitor.poll()
    wallet.mempool.pop(A)  # dropped
    wallet.mempool.pop(B)
    wallet.txs[B].update(confirmations=-1, walletconflicts=["dd" * 32])  # conflicted
    wallet.mine(C)
    by_tx = {n.txid: n for n in monitor.poll()}
    assert by_tx[A].kind == "mint_dropped"
    assert by_tx[B].kind == "mint_conflicted"
    assert by_tx[C].kind == "mint_confirmed"
    wallet.unmine(C)
    reorged = [n for n in monitor.poll() if n.kind == "mint_reorged"]
    assert reorged[0].message.endswith("bloğu zincirden çıktı; yeniden onay bekleniyor.")
    assert message_for("mint_replaced", name="e", txid=A, tickets=1, replaced_by=None).endswith(
        "değiştirildi (?…)."
    )


def test_unrelated_transactions_give_no_notices():
    wallet = FakeWallet()
    wallet.send(A)
    tracker = ConfirmationTracker(wallet)
    tracker.track(A)  # followed, but not a mint of this monitor
    monitor = MintMonitor(wallet, tracker=tracker)
    assert monitor.poll() == []


def test_sinks_jsonl_log_and_a_broken_sink(tmp_path, caplog):
    wallet = FakeWallet()
    wallet.send(A)
    path = tmp_path / "notices.jsonl"

    def broken(_notice):
        raise OSError("disk full")

    got = []
    monitor = MintMonitor(wallet, sinks=[broken, JsonlSink(path), log_sink, got.append])
    with caplog.at_level(logging.INFO, logger="campus_tickets_chain.mint_notices"):
        monitor.add(mint_result(A), event_id="bahar")
        monitor.poll()
    assert len(got) == 2  # the broken sink did not stop the others
    lines = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    assert [line["kind"] for line in lines] == ["mint_sent", "mint_seen"]
    assert lines[1]["details"] == {"fee_rate": "2.000"}
    assert lines[0]["ticket_ids"][0] == f"{A}:0"
    assert "yayınlandı" in lines[0]["message"]  # UTF-8, not escaped
    assert "mint notice sink failed" in caplog.text
    assert any(r.levelno == logging.INFO and "mempool'da" in r.message for r in caplog.records)
