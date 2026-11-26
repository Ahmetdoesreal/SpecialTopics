"""RFC 9457 problem+json responses (contracts/schemas/error.schema.json)."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.routing import Match

PROBLEM_MEDIA_TYPE = "application/problem+json"


class ProblemError(Exception):
    """Raise to answer with a problem+json body."""

    def __init__(
        self,
        status: int,
        code: str,
        title: str,
        *,
        detail: str | None = None,
        errors: list[dict[str, str]] | None = None,
        problem_type: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(detail or title)
        self.status = status
        self.code = code
        self.title = title
        self.detail = detail
        self.errors = errors
        self.problem_type = problem_type or "/problems/" + code.replace("_", "-")
        self.headers = dict(headers or {})

    def body(self) -> dict[str, Any]:
        body: dict[str, Any] = {
            "type": self.problem_type,
            "title": self.title,
            "status": self.status,
            "code": self.code,
        }
        if self.detail is not None:
            body["detail"] = self.detail
        if self.errors is not None:
            body["errors"] = self.errors
        return body


def validation_failed(errors: list[dict[str, str]]) -> ProblemError:
    return ProblemError(
        422,
        "validation_failed",
        "Validation failed",
        errors=errors,
        problem_type="/problems/validation",
    )


def not_found(detail: str) -> ProblemError:
    return ProblemError(404, "not_found", "Not found", detail=detail)


def conflict(code: str, detail: str) -> ProblemError:
    return ProblemError(409, code, "Conflict", detail=detail, problem_type="/problems/conflict")


def problem_response(problem: ProblemError) -> JSONResponse:
    return JSONResponse(
        problem.body(),
        status_code=problem.status,
        media_type=PROBLEM_MEDIA_TYPE,
        headers=problem.headers or None,
    )


_HTTP_CODES = {
    400: ("bad_request", "Bad request"),
    401: ("unauthorized", "Unauthorized"),
    403: ("forbidden", "Forbidden"),
    404: ("not_found", "Not found"),
    405: ("method_not_allowed", "Method not allowed"),
    406: ("not_acceptable", "Not acceptable"),
    413: ("payload_too_large", "Payload too large"),
    414: ("uri_too_long", "URI too long"),
    415: ("unsupported_media_type", "Unsupported media type"),
}

# Every top-level ``code`` the API answers with, and its HTTP status (API-03).
# A code means one thing at one status everywhere; clients switch on it, so a new
# code is added here and to contracts/README.md (tests/api/test_error_codes.py
# checks both against the source).
ERROR_CODES: dict[str, int] = {
    "bad_request": 400,
    "unauthorized": 401,
    "forbidden": 403,
    "role_not_allowed": 403,
    "gate_mismatch": 403,
    "not_found": 404,
    "method_not_allowed": 405,
    "not_acceptable": 406,
    "already_released": 409,
    "assignment_pending": 409,
    "event_not_draft": 409,
    "event_not_editable": 409,
    "lock_not_open": 409,
    "no_lock_height": 409,
    "output_spent": 409,
    "ticket_changed": 409,
    "ticket_not_assigned": 409,
    "ticket_not_unassigned": 409,
    "ticket_used": 409,
    "ticket_void": 409,
    "transfer_not_flagged": 409,
    "transfer_not_pending": 409,
    "transfer_pending": 409,
    "payload_too_large": 413,
    "uri_too_long": 414,
    "unsupported_media_type": 415,
    "validation_failed": 422,
    "rule_violation": 422,
    "invalid_psbt": 422,
    "invalid_tx": 422,
    "internal_error": 500,
    "chain_error": 502,
    "store_unavailable": 503,
    "chain_outcome_unknown": 503,
}


def internal_error() -> ProblemError:
    """A bug or an unexpected failure: no detail, so nothing internal leaks."""
    return ProblemError(500, "internal_error", "Internal server error")


def _pointer(loc: tuple[Any, ...]) -> str:
    parts = [str(part) for part in loc if part != "body"]
    return "/" + "/".join(parts) if parts else ""


def install(app: FastAPI) -> None:
    """Make every error, including framework ones, a problem+json response."""

    @app.exception_handler(ProblemError)
    async def _problem(_request: Request, exc: ProblemError) -> JSONResponse:
        return problem_response(exc)

    @app.exception_handler(RequestValidationError)
    async def _request_validation(_request: Request, exc: RequestValidationError) -> JSONResponse:
        errors = []
        for error in exc.errors():
            if error.get("type") == "json_invalid":
                errors.append(
                    {"field": "", "code": "invalid_json", "message": "Body is not valid JSON"}
                )
                continue
            if error.get("type") == "missing" and tuple(error.get("loc", ())) == ("body",):
                errors.append(
                    {"field": "", "code": "invalid_body", "message": "Body must be a JSON object"}
                )
                continue
            field = _pointer(tuple(error.get("loc", ())))
            errors.append({"field": field, "code": "invalid", "message": error["msg"]})
        return problem_response(validation_failed(errors))

    @app.exception_handler(Exception)
    async def _unexpected(_request: Request, _exc: Exception) -> JSONResponse:
        # Starlette logs the traceback; the client gets a problem, never the trace.
        return problem_response(internal_error())

    @app.exception_handler(StarletteHTTPException)
    async def _http(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        code, title = _HTTP_CODES.get(exc.status_code, ("http_error", "HTTP error"))
        detail = exc.detail if isinstance(exc.detail, str) else None
        if detail is not None and detail.lower() == title.lower():
            detail = None
        response = problem_response(ProblemError(exc.status_code, code, title, detail=detail))
        for key, value in (exc.headers or {}).items():
            response.headers[key] = value
        if exc.status_code == 405:
            response.headers["Allow"] = ", ".join(_allowed_methods(request))
        return response


def _allowed_methods(request: Request) -> list[str]:
    """Methods of every route on this path (Starlette names only the first route's)."""
    methods: set[str] = set()
    for route in request.app.router.routes:
        match, _ = route.matches({**request.scope, "method": "GET"})
        if match is not Match.NONE:
            methods |= getattr(route, "methods", None) or set()
    return sorted(methods)
