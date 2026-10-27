def pytest_configure(config):
    config.addinivalue_line(
        "markers", "stack: needs the docker compose stack (CAMPUS_TICKETS_STACK=1)"
    )
