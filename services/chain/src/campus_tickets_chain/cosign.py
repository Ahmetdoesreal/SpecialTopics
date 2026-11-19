"""Club co-signature, fee inputs, finalize and broadcast for a ticket move (CHAIN-08).

The move PSBT comes from CHAIN-07 (``build_move_psbt``). For a transfer the
current holder signs the ticket input in their wallet (WALLET-11) and the API
hands the PSBT back here (API-08). This module then

1. checks that the PSBT is still exactly the move that was built: the same
   ticket input and witness UTXO, vout 0 to the new holder's script, at most one
   change output that is not a ticket script;
2. checks the holder's signature against the BIP143 digest (a wrong or missing
   one is refused before the club signs anything);
3. adds the club's signature (:class:`ClubSigner`) and finalizes the ticket
   input with the cooperative witness;
4. has the club wallet sign and finalize its fee inputs (``walletprocesspsbt``);
5. checks the fee against ``max_fee_sat``, runs ``testmempoolaccept`` and, with
   ``broadcast=True``, sends the transaction (signet or regtest only).

:func:`add_fee_inputs` funds a move that was built without fee inputs (only the
ticket input and output): the club wallet adds one or more inputs and change.
It must run before anyone signs, because SIGHASH_ALL covers every input.

For the first assignment there is no holder signature: the ticket input is the
club's own P2WPKH mint output, which the wallet signs with the fee inputs.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

from campus_tickets_chain.club_signer import ClubSigner, verify_signature
from campus_tickets_chain.mint import Rpc
from campus_tickets_chain.move import (
    CHANGE_VOUT,
    MoveError,
    MovePsbt,
    TicketInput,
    _network,
    _unlock,
    build_move_psbt,
    check_move_psbt,
)
from campus_tickets_chain.psbt import Psbt, PsbtError, Tx
from campus_tickets_chain.sighash import ticket_sighash
from campus_tickets_chain.ticket_script import TicketScript
from campus_tickets_chain.witness import (
    COOPERATIVE,
    WitnessError,
    add_partial_signature,
    finalize_ticket_input,
    partial_signature,
)

PSBT_IN_PARTIAL_SIG = 0x02
PSBT_IN_FINAL_SCRIPTWITNESS = 0x08
DEFAULT_MAX_FEE_SAT = 50_000  # a move is ~200-300 vB; this is far above any sane fee


class CosignError(RuntimeError):
    """The PSBT is refused; ``code`` says why (API-08 maps it to a problem code)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class CosignResult:
    txid: str
    hex: str
    fee_sat: int
    vsize: int
    broadcast: bool

    @property
    def ticket_outpoint(self) -> str:
        return f"{self.txid}:0"


def _parse(psbt: Psbt | str) -> Psbt:
    if isinstance(psbt, Psbt):
        return psbt
    try:
        return Psbt.from_base64(psbt)
    except (PsbtError, ValueError) as exc:
        raise CosignError("invalid_psbt", f"not a valid PSBT: {exc}") from None


def _is_signed(psbt: Psbt) -> bool:
    signed = (PSBT_IN_PARTIAL_SIG, PSBT_IN_FINAL_SCRIPTWITNESS)
    return any(key and key[0] in signed for entries in psbt.inputs for key in entries)


def add_fee_inputs(
    wallet: Rpc,
    psbt: Psbt | str,
    ticket: TicketInput,
    new_script: TicketScript,
    *,
    fee_rate_sat_vb: Decimal | int = 2,
) -> MovePsbt:
    """Fund a fee-less move PSBT (ticket input -> vout 0 only) from the club wallet.

    The result is the CHAIN-07 move with the same ticket input and new output,
    fee inputs and change at vout 1; its fee inputs are locked in the wallet.
    """
    unfunded = _parse(psbt)
    if _is_signed(unfunded):
        raise CosignError("already_signed", "fee inputs can only be added before anyone signs")
    try:
        check_move_psbt(unfunded, ticket, new_script)
    except MoveError as exc:
        raise CosignError("not_this_move", str(exc)) from None
    if len(unfunded.tx.inputs) != 1 or len(unfunded.tx.outputs) != 1:
        raise CosignError("already_funded", "the PSBT already has fee inputs or change")
    try:
        return build_move_psbt(
            wallet,
            ticket,
            new_script.holder_pubkey.hex(),
            new_script.club_pubkey.hex(),
            new_script.lock_height,
            fee_rate_sat_vb=fee_rate_sat_vb,
        )
    except MoveError as exc:
        raise CosignError("cannot_fund", str(exc)) from None


def check_move(
    psbt: Psbt, ticket: TicketInput, new_script: TicketScript, current: TicketScript | None
) -> int:
    """The PSBT is the expected move; returns the ticket input's index."""
    try:
        index = check_move_psbt(psbt, ticket, new_script)
    except MoveError as exc:
        raise CosignError("not_this_move", str(exc)) from None
    if psbt.witness_utxo(index) != ticket.prevout:
        raise CosignError("not_this_move", "the ticket input's witness UTXO was changed")
    if ticket.kind == "transfer":
        if current is None or current.script_pubkey != ticket.script_pubkey:
            raise CosignError("not_this_move", "the current holder's ticket script is needed")
        if psbt.input_witness_script(index) not in (None, current.witness_script):
            raise CosignError("not_this_move", "the ticket input carries another witness script")
    for i in range(len(psbt.inputs)):
        if i != index and psbt.witness_utxo(i) is None:
            raise CosignError("not_this_move", f"input {i} has no witness UTXO")
    return index


def cosign_move(
    wallet: Rpc,
    psbt: Psbt | str,
    ticket: TicketInput,
    new_script: TicketScript,
    signer: ClubSigner | None,
    *,
    current: TicketScript | None = None,
    max_fee_sat: int = DEFAULT_MAX_FEE_SAT,
    broadcast: bool = True,
) -> CosignResult:
    """Co-sign, finalize and (optionally) broadcast a ticket move. See the module doc."""
    network = _network(wallet)  # signet or regtest only
    move = _parse(psbt)
    index = check_move(move, ticket, new_script, current)
    if ticket.kind == "transfer":
        if signer is None or signer.pubkey != current.club_pubkey:
            raise CosignError(
                "wrong_club_key", "the club signer does not hold this ticket's club key"
            )
        digest = ticket_sighash(move.tx, index, current, ticket.value_sat)
        holder_sig = partial_signature(move, index, current.holder_pubkey)
        if holder_sig is None:
            raise CosignError(
                "holder_signature_missing", "the holder has not signed the ticket input"
            )
        if not verify_signature(current.holder_pubkey, digest, holder_sig):
            raise CosignError("bad_holder_signature", "the holder's signature does not verify")
        try:
            add_partial_signature(move, index, current.club_pubkey, signer.sign(digest))
            finalize_ticket_input(move, index, current, COOPERATIVE)
        except WitnessError as exc:
            raise CosignError("cannot_finalize", str(exc)) from None
    fee = move.fee()
    if fee is None or fee <= 0:
        raise CosignError("not_this_move", "the PSBT's fee cannot be accounted for")
    if fee > max_fee_sat:
        raise CosignError("fee_too_high", f"fee {fee} sat is above the limit of {max_fee_sat} sat")

    processed = wallet.call("walletprocesspsbt", move.to_base64(), True, "ALL", True, True)
    final = wallet.call("finalizepsbt", processed["psbt"], True)
    if not final.get("complete"):
        raise CosignError("incomplete", "the club wallet could not sign every fee input")
    raw = final["hex"]
    signed = Tx.parse(bytes.fromhex(raw))
    if signed.txid != move.tx.txid:
        raise CosignError("not_this_move", "signing changed the transaction")
    (accepted,) = wallet.call("testmempoolaccept", [raw])
    if not accepted.get("allowed"):
        _unlock(wallet, move)
        raise CosignError(
            "rejected", f"rejected by {network} node: {accepted.get('reject-reason')}"
        )
    if broadcast:
        wallet.call("sendrawtransaction", raw)
    return CosignResult(
        txid=signed.txid, hex=raw, fee_sat=fee, vsize=accepted["vsize"], broadcast=broadcast
    )


__all__ = [
    "CHANGE_VOUT",
    "DEFAULT_MAX_FEE_SAT",
    "CosignError",
    "CosignResult",
    "add_fee_inputs",
    "check_move",
    "cosign_move",
]
