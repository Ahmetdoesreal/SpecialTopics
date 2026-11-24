"""Input limits checked before a request reaches a route (API-03).

* The request target (path and query) is at most ``MAX_TARGET_LENGTH`` bytes:
  longer is ``414 uri_too_long``. No id, filter or cursor comes near it.
* A body is at most ``MAX_BODY_BYTES``: larger is ``413 payload_too_large``,
  whether ``Content-Length`` says so or a chunked body grows past it. The
  largest real body (a signed transfer PSBT) is a few kilobytes.
* A body must be declared JSON (``application/json`` or ``application/*+json``):
  any other type, or none (``fetch`` sends a string body as text/plain), is
  ``415 unsupported_media_type``.
* JSON nests at most ``MAX_JSON_DEPTH`` arrays/objects deep: deeper is a 422
  ``validation_failed`` with the error code ``too_deep``. No request shape needs
  more than 3; the limit stops the parser's recursion from failing with a 400.

Every refusal is a problem+json response from ``problems``.
"""

from __future__ import annotations

from typing import Any

from campus_tickets_api.problems import ProblemError, problem_response, validation_failed

MAX_BODY_BYTES = 64 * 1024
MAX_TARGET_LENGTH = 2048
MAX_JSON_DEPTH = 32
BODY_METHODS = frozenset({"POST", "PUT", "PATCH"})

Scope = dict[str, Any]


def payload_too_large(size: int | None = None) -> ProblemError:
    detail = f"The body may be at most {MAX_BODY_BYTES} bytes"
    if size is not None:
        detail += f"; this one is {size}"
    return ProblemError(413, "payload_too_large", "Payload too large", detail=detail)


def uri_too_long(length: int) -> ProblemError:
    return ProblemError(
        414,
        "uri_too_long",
        "URI too long",
        detail=f"Path and query may be at most {MAX_TARGET_LENGTH} bytes; this one is {length}",
    )


def unsupported_media_type(content_type: str) -> ProblemError:
    return ProblemError(
        415,
        "unsupported_media_type",
        "Unsupported media type",
        detail=f"Send the body as application/json (got {content_type[:100]})",
        headers={"Accept-Post": "application/json"},
    )


def too_deep() -> ProblemError:
    return validation_failed(
        [
            {
                "field": "",
                "code": "too_deep",
                "message": f"JSON may nest at most {MAX_JSON_DEPTH} arrays or objects deep",
            }
        ]
    )


def is_json_type(content_type: str) -> bool:
    media = content_type.split(";", 1)[0].strip().lower()
    if media == "application/json":
        return True
    top, _, sub = media.partition("/")
    return top == "application" and sub.endswith("+json")


def json_depth(body: bytes) -> int:
    """Deepest array/object nesting in ``body``, ignoring brackets inside strings."""
    depth = deepest = 0
    in_string = escaped = False
    for byte in body:
        if in_string:
            if escaped:
                escaped = False
            elif byte == 0x5C:  # backslash
                escaped = True
            elif byte == 0x22:  # quote
                in_string = False
        elif byte == 0x22:
            in_string = True
        elif byte in (0x5B, 0x7B):  # [ {
            depth += 1
            deepest = max(deepest, depth)
        elif byte in (0x5D, 0x7D):  # ] }
            depth -= 1
    return deepest


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers", ()):
        if key.lower() == name:
            return value.decode("latin-1")
    return None


class RequestLimits:
    """ASGI middleware enforcing the limits above."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        target = len(scope.get("raw_path") or scope["path"].encode()) + len(
            scope.get("query_string", b"")
        )
        if scope.get("query_string"):
            target += 1  # the "?"
        if target > MAX_TARGET_LENGTH:
            await problem_response(uri_too_long(target))(scope, receive, send)
            return
        if scope["method"] not in BODY_METHODS:
            await self.app(scope, receive, send)
            return

        declared = _header(scope, b"content-length")
        if declared is not None and declared.strip().isdigit():
            if int(declared) > MAX_BODY_BYTES:
                await problem_response(payload_too_large(int(declared)))(scope, receive, send)
                return
        body = bytearray()
        more = True
        while more:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body += message.get("body", b"")
            more = message.get("more_body", False)
            if len(body) > MAX_BODY_BYTES:
                await problem_response(payload_too_large())(scope, receive, send)
                return

        problem = None
        content_type = _header(scope, b"content-type")
        if body and not is_json_type(content_type or ""):
            problem = unsupported_media_type(content_type or "no Content-Type")
        elif body and json_depth(bytes(body)) > MAX_JSON_DEPTH:
            problem = too_deep()
        if problem is not None:
            await problem_response(problem)(scope, receive, send)
            return

        replayed = False

        async def replay() -> dict[str, Any]:
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            return await receive()

        await self.app(scope, replay, send)
