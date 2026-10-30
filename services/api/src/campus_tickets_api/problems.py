"""RFC 9457 problem+json responses (contracts/schemas/error.schema.json)."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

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
    415: ("unsupported_media_type", "Unsupported media type"),
}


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

    @app.exception_handler(StarletteHTTPException)
    async def _http(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
        code, title = _HTTP_CODES.get(exc.status_code, ("http_error", "HTTP error"))
        detail = exc.detail if isinstance(exc.detail, str) else None
        if detail is not None and detail.lower() == title.lower():
            detail = None
        response = problem_response(ProblemError(exc.status_code, code, title, detail=detail))
        for key, value in (exc.headers or {}).items():
            response.headers[key] = value
        return response
