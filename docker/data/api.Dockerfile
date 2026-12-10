# services/api for the local stack (DATA-12). Build context: the repository root.
# Base images pinned by digest (cutoff 5 June 2026); Python deps come from uv.lock.
FROM ghcr.io/astral-sh/uv:0.7.3@sha256:87a04222b228501907f487b338ca6fc1514a93369bfce6930eb06c8d576e58a4 AS uv

FROM python:3.12.10-slim-bookworm@sha256:fd95fa221297a88e1cf49c55ec1828edd7c5a428187e67b5d1805692d11588db

# Release metadata (DATA-14): docker/release.py and the release workflow pass these.
ARG VERSION=1.0.1
ARG REVISION=unknown
ARG SOURCE=https://github.com/Ahmetdoesreal/SpecialTopics
LABEL org.opencontainers.image.title="campus-tickets/api" \
      org.opencontainers.image.description="Campus Tickets API (services/api)" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="${SOURCE}"

COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_DOWNLOADS=never \
    UV_PYTHON=/usr/local/bin/python3.12 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    PYTHONUNBUFFERED=1 \
    CAMPUS_TICKETS_VERSION=${VERSION}

WORKDIR /app
# The whole uv workspace is needed to check the lock; only the API's packages are installed.
COPY pyproject.toml uv.lock README.md ./
COPY packages/model packages/model
COPY services services
RUN uv sync --locked --no-dev --no-editable --package campus-tickets-api \
 && useradd --system --no-create-home api

USER api
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=5s --retries=6 \
  CMD ["/app/.venv/bin/python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/events', timeout=4)"]
CMD ["/app/.venv/bin/uvicorn", "campus_tickets_api.app:app", "--host", "0.0.0.0", "--port", "8000"]
