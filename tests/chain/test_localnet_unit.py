"""CHAIN-15: the local network's plan, node command lines and config files."""

import io
import json
import stat

from campus_tickets_chain import localnet


def test_plan_gives_every_role_its_own_ports_credentials_and_directory(tmp_path):
    nodes = localnet.plan(tmp_path)
    assert [n.name for n in nodes] == ["club", "gate-north", "gate-south", "campus"]
    assert len({n.rpc_port for n in nodes} | {n.p2p_port for n in nodes}) == 8
    assert len({n.password for n in nodes}) == 4
    assert {n.datadir for n in nodes} == {str(tmp_path / n.name) for n in nodes}
    assert nodes[1].rest_url == "http://127.0.0.1:18502/rest"


def test_each_node_links_to_every_other_node_and_serves_rest():
    nodes = localnet.plan(localnet.DEFAULT_DIR)
    args = localnet.bitcoind_args(nodes[0], nodes)
    addnodes = [a for a in args if a.startswith("-addnode=")]
    assert addnodes == [f"-addnode=127.0.0.1:{n.p2p_port}" for n in nodes[1:]]
    for flag in ("-regtest", "-rest", "-txindex=1", "-rpcbind=127.0.0.1", "-dnsseed=0"):
        assert flag in args
    assert f"-bind=127.0.0.1:{nodes[0].p2p_port}" in args


def test_each_node_names_its_role_in_its_user_agent():
    nodes = localnet.plan(localnet.DEFAULT_DIR)
    for node in nodes:
        assert f"-uacomment={node.name}" in localnet.bitcoind_args(node, nodes)


def test_config_round_trips_and_is_private(tmp_path):
    nodes = localnet.plan(tmp_path, ("club", "campus"))
    localnet.write_config(
        tmp_path, nodes, {"BITCOIND_RPC_URL": nodes[0].rpc_url, "CLUB_PUBKEY": "02" + "ab" * 32}
    )
    assert localnet.read_config(tmp_path) == nodes
    described = json.loads((tmp_path / "localnet.json").read_text())
    assert described["nodes"][1]["rest_url"] == nodes[1].rest_url
    assert (tmp_path / "api.env").read_text().splitlines()[
        0
    ] == f"BITCOIND_RPC_URL={nodes[0].rpc_url}"
    for name in ("localnet.json", "api.env"):
        assert stat.S_IMODE((tmp_path / name).stat().st_mode) == 0o600


def test_status_without_a_network_says_so(tmp_path, capsys):
    assert localnet.main(["--dir", str(tmp_path), "status"]) == 1
    assert "not started" in capsys.readouterr().err


def test_status_marks_a_node_that_does_not_answer(tmp_path):
    nodes = localnet.plan(tmp_path, ("club",), base_rpc=1, base_p2p=2)  # nothing listens on port 1
    localnet.write_config(tmp_path, nodes, {})
    out = io.StringIO()
    assert localnet.main(["--dir", str(tmp_path), "status"], out=out) == 1
    assert "club        unreachable" in out.getvalue()


def test_down_without_a_running_network(tmp_path):
    out = io.StringIO()
    assert localnet.main(["--dir", str(tmp_path), "down"], out=out) == 0
    assert "not running" in out.getvalue()
