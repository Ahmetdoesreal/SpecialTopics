"""GATE-13: the gate challenge lifetime can be set from the environment."""

from __future__ import annotations

import pytest
from campus_tickets_api.app import create_app
from campus_tickets_api.gate.challenges import (
    DEFAULT_LIFETIME_S,
    LIFETIME_ENV,
    StoredChallenges,
    lifetime_from_env,
)
from campus_tickets_api.gate.message import MAX_CHALLENGE_LIFETIME_S


def test_default_and_configured_lifetime():
    assert lifetime_from_env({}) == DEFAULT_LIFETIME_S
    assert lifetime_from_env({LIFETIME_ENV: " "}) == DEFAULT_LIFETIME_S
    assert lifetime_from_env({LIFETIME_ENV: "15"}) == 15
    assert lifetime_from_env({LIFETIME_ENV: str(MAX_CHALLENGE_LIFETIME_S)}) == 120


@pytest.mark.parametrize("raw", ["0", "-5", "121", "1.5", "soon"])
def test_bad_values_stop_the_api_from_starting(raw):
    with pytest.raises(ValueError, match=LIFETIME_ENV):
        lifetime_from_env({LIFETIME_ENV: raw})


def test_the_app_issues_challenges_with_it(monkeypatch):
    monkeypatch.setenv(LIFETIME_ENV, "15")
    app = create_app()
    assert isinstance(app.state.challenges, StoredChallenges)
    assert app.state.challenges.lifetime_s == 15
