"""API-13: every protected operation names its roles; 401/403 are documented."""

from __future__ import annotations

from openapi_schemas import openapi

ROLES = {"organizer", "gate"}
PUBLIC = {
    "listEvents",
    "getEvent",
    "listTickets",
    "getTicket",
    "getTicketDocument",
    "getTransactionDocument",
    "requestTicketTransfer",
    "getTransferRequest",
    "submitTransferPsbt",
    "getTicketSouvenir",
    "releaseTicketSouvenir",
    "getChainStatus",
}


def operations():
    for path, item in openapi()["paths"].items():
        for method, operation in item.items():
            if isinstance(operation, dict) and "operationId" in operation:
                yield path, method, operation


def test_bearer_scheme_is_defined():
    scheme = openapi()["components"]["securitySchemes"]["bearerAuth"]
    assert scheme == {**scheme, "type": "http", "scheme": "bearer"}


def test_security_and_roles_go_together():
    for path, method, operation in operations():
        label = f"{method.upper()} {path}"
        if operation["operationId"] in PUBLIC:
            assert "security" not in operation and "x-roles" not in operation, label
            continue
        assert operation["security"] == [{"bearerAuth": []}], label
        roles = operation["x-roles"]
        assert roles and set(roles) <= ROLES and len(set(roles)) == len(roles), label
        responses = operation["responses"]
        assert responses["401"] == {"$ref": "#/components/responses/Unauthorized"}, label
        assert responses["403"] == {"$ref": "#/components/responses/Forbidden"}, label


def test_every_operation_is_classified():
    ids = {operation["operationId"] for _, _, operation in operations()}
    assert PUBLIC <= ids


def test_gate_and_organizer_operations():
    roles = {op["operationId"]: op.get("x-roles") for _, _, op in operations()}
    assert roles["createGateChallenge"] == roles["verifyGateResponse"] == ["gate"]
    assert roles["getGateTicketList"] == ["gate"]
    for operation_id in ("createEvent", "replaceEvent", "deleteEvent"):
        assert roles[operation_id] == ["organizer"]
    assert roles["mintEventTickets"] == roles["assignTicket"] == ["organizer"]


def test_unauthorized_documents_the_challenge_header():
    response = openapi()["components"]["responses"]["Unauthorized"]
    assert "WWW-Authenticate" in response["headers"]
