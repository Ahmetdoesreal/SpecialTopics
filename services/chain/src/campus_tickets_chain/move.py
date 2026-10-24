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

    The wallet's fee inputs are locked while the PSBT is outstanding; they are
    released again if the PSBT is rejected here.
    """
    new_script = TicketScript.from_hex(new_holder_pubkey, club_pubkey, lock_height)
    check_not_dust(TxOut(ticket.value_sat, new_script.script_pubkey))
    if ticket.witness_script is not None:
        if _p2wsh_script(ticket.witness_script) != ticket.script_pubkey:
            raise MoveError("the ticket input's witness script does not match its scriptPubKey")
    network = _network(wallet)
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
    funded = wallet.call(
        "walletcreatefundedpsbt",
        [ticket_ref],
        [{new_script.address(network): str(value_btc)}],
        0,  # locktime: Core may still set the current height (anti fee sniping)
        options,
        True,  # bip32derivs
    )
    psbt = Psbt.from_base64(funded["psbt"])
    try:
        index = check_move_psbt(psbt, ticket, new_script)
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
        _unlock(wallet, psbt, keep=ticket.outpoint)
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


def _unlock(wallet: Rpc, psbt: Psbt, *, keep: OutPoint) -> None:
    coins = [
        {"txid": txin.prevout.txid, "vout": txin.prevout.vout}
        for txin in psbt.tx.inputs
        if txin.prevout != keep
    ]
    if coins:
        wallet.call("lockunspent", True, coins)


def release_move(wallet: Rpc, move: MovePsbt) -> None:
    """Unlock the fee inputs of a move PSBT that will not be broadcast."""
    keep = move.psbt.tx.inputs[move.ticket_input_index].prevout
    _unlock(wallet, move.psbt, keep=keep)
