"""PSBTs that move a ticket to its next holder (CHAIN-07).

Used for both moves in a ticket's life:

* **assignment**: the club's P2WPKH mint output -> the buyer's ticket output;
* **transfer**: the current holder's ticket output -> the next holder's.

The ticket keeps its value and always lands at **vout 0** as a
``TicketScript`` P2WSH (holder + club, CLTV). The fee comes from the club
wallet: ``walletcreatefundedpsbt`` adds wallet inputs and puts change at vout 1.
The PSBT is then completed with what signers need for the ticket input (its
witness UTXO and, for a transfer, the witness script) and checked before it is
returned. Signing is left to the signers (club wallet, holder wallet).
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from campus_tickets_chain.bech32 import encode_segwit_v0
from campus_tickets_chain.mint import Rpc, btc_to_sat
from campus_tickets_chain.psbt import OutPoint, Psbt, PsbtError
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.tx import TxOut, check_not_dust, p2wpkh_script, varint

TICKET_VOUT = 0
CHANGE_VOUT = 1
NETWORKS = {"regtest": "regtest", "signet": "signet"}


class MoveError(RuntimeError):
    """The move cannot be built, or the PSBT does not do what it should."""


@dataclass(frozen=True)
class TicketInput:
    """The output the ticket currently sits in.

    ``witness_script`` is the holder's ``TicketScript`` for a transfer; for an
    assignment the input is the club's P2WPKH mint output and it is ``None``.
    """

    outpoint: OutPoint
    value_sat: int
    script_pubkey: bytes
    witness_script: bytes | None = None

    @classmethod
    def mint_output(cls, outpoint: str, club_pubkey: str, value_sat: int) -> TicketInput:
        script = p2wpkh_script(bytes.fromhex(club_pubkey))
        return cls(OutPoint.parse(outpoint), value_sat, script)

    @classmethod
    def holder_output(cls, outpoint: str, holder: TicketScript, value_sat: int) -> TicketInput:
        return cls(OutPoint.parse(outpoint), value_sat, holder.script_pubkey, holder.witness_script)

    @property
    def kind(self) -> str:
        return "transfer" if self.witness_script is not None else "assignment"

    @property
    def prevout(self) -> TxOut:
        return TxOut(self.value_sat, self.script_pubkey)


@dataclass(frozen=True)
class MovePsbt:
    psbt: Psbt
    kind: str  # "assignment" or "transfer"
    ticket_input_index: int
    new_outpoint_vout: int
    new_script: TicketScript
    fee_sat: int
    change_vout: int | None

    @property
    def base64(self) -> str:
        return self.psbt.to_base64()

    @property
    def txid(self) -> str:
        """The move's txid (segwit: known before signing); the ticket lands at ``txid:0``."""
        return self.psbt.tx.txid


def check_move_psbt(psbt: Psbt, ticket: TicketInput, new_script: TicketScript) -> int:
    """Check that ``psbt`` moves ``ticket`` to ``new_script`` at vout 0; returns the input index.

    Raises MoveError if the ticket input is missing or doubled, if vout 0 is not
    the new ticket output with the same value, if another output also pays a
    ticket script, or if there are outputs beyond the change.
    """
    try:
        index = psbt.input_index(ticket.outpoint)
    except PsbtError as exc:
        raise MoveError(str(exc)) from None
    if index is None:
        raise MoveError(f"the PSBT does not spend the ticket output {ticket.outpoint}")
    outputs = psbt.tx.outputs
    if not outputs or outputs[TICKET_VOUT] != TxOut(ticket.value_sat, new_script.script_pubkey):
        raise MoveError(
            f"vout {TICKET_VOUT} must pay {ticket.value_sat} sat to the new holder's ticket script"
        )
    if len(outputs) > CHANGE_VOUT + 1:
        raise MoveError(f"unexpected outputs: {len(outputs)} (ticket + at most one change)")
    for out in outputs[1:]:
        if out.script_pubkey in (new_script.script_pubkey, ticket.script_pubkey):
            raise MoveError("change must not pay to a ticket script")
    return index


def _network(wallet: Rpc) -> str:
    chain = wallet.call("getblockchaininfo")["chain"]
    if chain not in NETWORKS:
        raise MoveError(f"tickets move only on regtest or signet, not {chain!r}")
    return NETWORKS[chain]


def build_move_psbt(
    wallet: Rpc,
    ticket: TicketInput,
    new_holder_pubkey: str,
    club_pubkey: str,
    lock_height: int,
    *,
    fee_rate_sat_vb: Decimal | int = 2,
) -> MovePsbt:
    """Create the PSBT that moves ``ticket`` to ``new_holder_pubkey`` (club wallet pays the fee).

    The PSBT's inputs are locked in the wallet while it is outstanding: broadcast
    it, or call ``release_move``. They are released at once if it is rejected here.
    """
    new_script = TicketScript.from_hex(new_holder_pubkey, club_pubkey, lock_height)
    check_not_dust(TxOut(ticket.value_sat, new_script.script_pubkey))
    if ticket.witness_script is not None:
        if _p2wsh_script(ticket.witness_script) != ticket.script_pubkey:
            raise MoveError("the ticket input's witness script does not match its scriptPubKey")
    network = _network(wallet)
    _check_unspent(wallet, ticket)
    club_script = p2wpkh_script(bytes.fromhex(club_pubkey))
    value_btc = Decimal(ticket.value_sat) / Decimal(100_000_000)
    options: dict[str, Any] = {
        "add_inputs": True,
        "changePosition": CHANGE_VOUT,
        "fee_rate": fee_rate_sat_vb,
        "lockUnspents": True,
    }
    ticket_ref: dict[str, Any] = {"txid": ticket.outpoint.txid, "vout": ticket.outpoint.vout}
    if ticket.witness_script is not None:
        # Core cannot size the IF/ELSE ticket script, so give it the worst case.
        ticket_ref["weight"] = ticket_input_weight(ticket.witness_script)
    else:
        options["solving_data"] = {"pubkeys": [club_pubkey]}
    # The club's unassigned tickets are wallet coins too: keep coin selection off them.
    shielded = _lock_ticket_outputs(wallet, club_script, network, keep=ticket.outpoint)
    try:
        funded = wallet.call(
            "walletcreatefundedpsbt",
            [ticket_ref],
            [{new_script.address(network): str(value_btc)}],
            0,  # locktime: Core may still set the current height (anti fee sniping)
            options,
            True,  # bip32derivs
        )
    finally:
        if shielded:
            wallet.call("lockunspent", True, shielded)
    psbt = Psbt.from_base64(funded["psbt"])
    try:
        index = check_move_psbt(psbt, ticket, new_script)
        for i, txin in enumerate(psbt.tx.inputs):
            utxo = psbt.witness_utxo(i)
            if i != index and (utxo is None or utxo.script_pubkey == club_script):
                raise MoveError(f"fee input {txin.prevout} is a ticket output or unknown")
        known = psbt.witness_utxo(index)
        if known is not None and known != ticket.prevout:
            raise MoveError(f"{ticket.outpoint} on chain is not the expected ticket output")
        psbt.set_witness_utxo(index, ticket.prevout)
        if ticket.witness_script is not None:
            psbt.set_input_witness_script(index, ticket.witness_script)
        psbt.set_output_witness_script(TICKET_VOUT, new_script.witness_script)
        fee = psbt.fee()
        if fee is None or fee != btc_to_sat(funded["fee"]):
            raise MoveError("could not account for the PSBT's fee")
    except Exception:
        _unlock(wallet, psbt)
        raise
    change = CHANGE_VOUT if len(psbt.tx.outputs) > CHANGE_VOUT else None
    return MovePsbt(
        psbt=psbt,
        kind=ticket.kind,
        ticket_input_index=index,
        new_outpoint_vout=TICKET_VOUT,
        new_script=new_script,
        fee_sat=fee,
        change_vout=change,
    )


MAX_DER_SIGNATURE = 72  # DER signature with sighash byte, worst case
_INPUT_BASE_WEIGHT = 4 * (32 + 4 + 1 + 4)  # outpoint, empty scriptSig, sequence


def ticket_input_weight(witness_script: bytes) -> int:
    """Worst-case weight of spending a ticket output via the 2-of-2 branch.

    Witness: ``<club sig> <holder sig> OP_TRUE(0x01) <witness script>``; the CLTV
    branch (one signature, empty selector) is never larger.
    """
    items = [MAX_DER_SIGNATURE, MAX_DER_SIGNATURE, 1, len(witness_script)]
    witness = len(varint(len(items))) + sum(len(varint(n)) + n for n in items)
    return _INPUT_BASE_WEIGHT + witness


def _p2wsh_script(witness_script: bytes) -> bytes:
    return bytes([0x00, 0x20]) + hashlib.sha256(witness_script).digest()


def _check_unspent(wallet: Rpc, ticket: TicketInput) -> None:
    """The ticket output must exist, unspent (mempool included), with the expected value/script."""
    out = wallet.call("gettxout", ticket.outpoint.txid, ticket.outpoint.vout, True)
    if out is None:
        raise MoveError(f"ticket output {ticket.outpoint} is spent or does not exist")
    if (
        btc_to_sat(out["value"]) != ticket.value_sat
        or out["scriptPubKey"]["hex"] != ticket.script_pubkey.hex()
    ):
        raise MoveError(f"{ticket.outpoint} on chain is not the expected ticket output")


def _lock_ticket_outputs(
    wallet: Rpc, club_script: bytes, network: str, *, keep: OutPoint
) -> list[dict[str, Any]]:
    """Temporarily lock the wallet's other club-key outputs; returns what was locked."""
    address = encode_segwit_v0(network, club_script[2:])
    already = {(c["txid"], c["vout"]) for c in wallet.call("listlockunspent")}
    coins = [
        {"txid": c["txid"], "vout": c["vout"]}
        for c in wallet.call("listunspent", 0, 9_999_999, [address], True)
        if (c["txid"], c["vout"]) not in already and OutPoint(c["txid"], c["vout"]) != keep
    ]
    if coins:
        wallet.call("lockunspent", False, coins)
    return coins


def _unlock(wallet: Rpc, psbt: Psbt) -> None:
    """Unlock every input Core locked for the PSBT (fee inputs and, if it is a wallet
    coin, the ticket input). Coins that are not locked are skipped: Core refuses them."""
    locked = {(c["txid"], c["vout"]) for c in wallet.call("listlockunspent")}
    coins = [
        {"txid": txin.prevout.txid, "vout": txin.prevout.vout}
        for txin in psbt.tx.inputs
        if (txin.prevout.txid, txin.prevout.vout) in locked
    ]
    if coins:
        wallet.call("lockunspent", True, coins)


def release_move(wallet: Rpc, move: MovePsbt) -> None:
    """Unlock the inputs of a move PSBT that will not be broadcast."""
    _unlock(wallet, move.psbt)
