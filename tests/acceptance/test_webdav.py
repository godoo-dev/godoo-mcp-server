"""End-to-end WebDAV acceptance tests: real Odoo Testcontainers + MCP + rclone client."""

from __future__ import annotations

import asyncio
import base64
import json
import shutil
import subprocess
from typing import TYPE_CHECKING

import pytest

if TYPE_CHECKING:
    from collections.abc import Callable
    from typing import Any

    from godoo.testcontainers import TestHarness

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]

RCLONE_IMAGE = "rclone/rclone:1.69.1"


def _rclone_base_cmd() -> list[str]:
    binary = shutil.which("rclone")
    if binary:
        return [binary]
    return ["docker", "run", "--rm", "--network", "host", "-i", RCLONE_IMAGE]


def _webdav_headers(
    odoo_url: str,
    database: str,
    username: str,
    password: str,
    webdav_mode: str | None = None,
) -> str:
    pairs = [
        "X-Odoo-Url",
        odoo_url,
        "X-Odoo-Database",
        database,
        "X-Odoo-Username",
        username,
        "X-Odoo-Password",
        password,
    ]
    if webdav_mode is not None:
        pairs.extend(["X-Odoo-Webdav-Mode", webdav_mode])
    return ",".join(pairs)


async def _run_rclone(
    subcommand: list[str],
    *,
    webdav_url: str,
    headers: str,
    stdin_bytes: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    cmd = [
        *_rclone_base_cmd(),
        *subcommand,
        "--webdav-url",
        webdav_url,
        "--webdav-headers",
        headers,
        "--retries",
        "1",
        "--low-level-retries",
        "1",
    ]
    return await asyncio.to_thread(
        subprocess.run,
        cmd,
        input=stdin_bytes,
        capture_output=True,
        timeout=60,
        check=False,
    )


async def _create_attachment(
    odoo_harness: TestHarness,
    *,
    name: str,
    data: bytes,
    res_model: str,
    res_id: int,
    mimetype: str = "application/octet-stream",
) -> int:
    att_id = await odoo_harness.client.create(
        "ir.attachment",
        {
            "name": name,
            "datas": base64.b64encode(data).decode("ascii"),
            "res_model": res_model,
            "res_id": res_id,
            "mimetype": mimetype,
        },
    )
    assert isinstance(att_id, int) and att_id > 0
    return att_id


async def _seed_partner_attachments(odoo_harness: TestHarness) -> dict[str, Any]:
    partner_id = await odoo_harness.client.create("res.partner", {"name": "WebDAV E2E Partner"})
    assert isinstance(partner_id, int) and partner_id > 0

    await _create_attachment(
        odoo_harness,
        name="notes.txt",
        data=b"detached-notes",
        res_model="res.partner",
        res_id=partner_id,
        mimetype="text/plain",
    )
    dup1 = await _create_attachment(
        odoo_harness,
        name="dup.pdf",
        data=b"dup-one",
        res_model="res.partner",
        res_id=partner_id,
        mimetype="application/pdf",
    )
    dup2 = await _create_attachment(
        odoo_harness,
        name="dup.pdf",
        data=b"dup-two",
        res_model="res.partner",
        res_id=partner_id,
        mimetype="application/pdf",
    )

    chatter1 = await _create_attachment(
        odoo_harness,
        name="invoice.pdf",
        data=b"v1-from-email-1",
        res_model="res.partner",
        res_id=partner_id,
        mimetype="application/pdf",
    )
    msg1 = await odoo_harness.client.call(
        "res.partner",
        "message_post",
        [partner_id],
        {"body": "<p>First invoice</p>", "attachment_ids": [chatter1]},
    )
    chatter2 = await _create_attachment(
        odoo_harness,
        name="invoice.pdf",
        data=b"v2-from-email-2",
        res_model="res.partner",
        res_id=partner_id,
        mimetype="application/pdf",
    )
    msg2 = await odoo_harness.client.call(
        "res.partner",
        "message_post",
        [partner_id],
        {"body": "<p>Revised invoice</p>", "attachment_ids": [chatter2]},
    )
    return {
        "partner_id": partner_id,
        "dup1": dup1,
        "dup2": dup2,
        "chatter1": chatter1,
        "msg1": int(msg1[0] if isinstance(msg1, list) else msg1),
        "msg2": int(msg2[0] if isinstance(msg2, list) else msg2),
    }


async def test_webdav_rclone_ro_chatter_and_detached_listing(
    odoo_harness: TestHarness,
    mcp_process_factory: Callable[..., Any],
) -> None:
    """Real rclone lists detached + chatter buckets, reads exact bytes, and respects RO ceiling."""
    seeded = await _seed_partner_attachments(odoo_harness)
    headers = _webdav_headers(odoo_harness.url, odoo_harness._database, "admin", "admin")
    rw_attempt_headers = _webdav_headers(
        odoo_harness.url, odoo_harness._database, "admin", "admin", webdav_mode="rw"
    )

    async with mcp_process_factory("webdav-ro") as (mcp_url, _log, _proc):
        dav_url = f"{mcp_url}/webdav/res.partner/{seeded['partner_id']}/"

        listed = await _run_rclone(
            ["lsjson", "-R", ":webdav:"], webdav_url=dav_url, headers=headers
        )
        assert listed.returncode == 0, listed.stderr.decode("utf-8", "replace")
        entries = json.loads(listed.stdout.decode("utf-8"))
        by_path = {entry["Path"]: entry for entry in entries}

        assert "notes.txt" in by_path
        assert by_path["notes.txt"]["Size"] == len(b"detached-notes")
        assert by_path["notes.txt"]["ModTime"].endswith("Z")
        assert f"dup ({seeded['dup1']}).pdf" in by_path
        assert f"dup ({seeded['dup2']}).pdf" in by_path

        msg1_dirs = [
            p for p, e in by_path.items() if e["IsDir"] and p.endswith(f"-{seeded['msg1']}")
        ]
        msg2_dirs = [
            p for p, e in by_path.items() if e["IsDir"] and p.endswith(f"-{seeded['msg2']}")
        ]
        assert len(msg1_dirs) == 1
        assert len(msg2_dirs) == 1
        assert f"{msg1_dirs[0]}/invoice.pdf" in by_path
        assert f"{msg2_dirs[0]}/invoice.pdf" in by_path

        cat_notes = await _run_rclone(
            ["cat", ":webdav:notes.txt"], webdav_url=dav_url, headers=headers
        )
        assert cat_notes.returncode == 0
        assert cat_notes.stdout == b"detached-notes"

        cat_v1 = await _run_rclone(
            ["cat", f":webdav:{msg1_dirs[0]}/invoice.pdf"], webdav_url=dav_url, headers=headers
        )
        assert cat_v1.returncode == 0
        assert cat_v1.stdout == b"v1-from-email-1"

        cat_v2 = await _run_rclone(
            ["cat", f":webdav:{msg2_dirs[0]}/invoice.pdf"], webdav_url=dav_url, headers=headers
        )
        assert cat_v2.returncode == 0
        assert cat_v2.stdout == b"v2-from-email-2"

        # Default server mode is a hard RO ceiling even with X-Odoo-Webdav-Mode: rw
        blocked_put = await _run_rclone(
            ["rcat", ":webdav:blocked.txt"],
            webdav_url=dav_url,
            headers=rw_attempt_headers,
            stdin_bytes=b"must-not-write",
        )
        assert blocked_put.returncode != 0


async def test_webdav_rclone_rw_put_move_delete_and_binary_fidelity(
    odoo_harness: TestHarness,
    mcp_process_factory: Callable[..., Any],
) -> None:
    """Real rclone exercises header-delegated RW: binary PUT, MOVE, DELETE, and chatter guards."""
    seeded = await _seed_partner_attachments(odoo_harness)
    ro_headers = _webdav_headers(odoo_harness.url, odoo_harness._database, "admin", "admin")
    rw_headers = _webdav_headers(
        odoo_harness.url, odoo_harness._database, "admin", "admin", webdav_mode="rw"
    )
    raw_binary = b"\xff\x00\x80\xfe\x01\xc0\xaf\x89PNG\r\n\x1a\nraw-bytes"

    async with mcp_process_factory("webdav-header", webdav_mode="header") as (
        mcp_url,
        _log,
        _proc,
    ):
        dav_url = f"{mcp_url}/webdav/res.partner/{seeded['partner_id']}/"

        # Without X-Odoo-Webdav-Mode: rw, header mode stays RO
        ro_put = await _run_rclone(
            ["rcat", ":webdav:nope.bin"],
            webdav_url=dav_url,
            headers=ro_headers,
            stdin_bytes=b"nope",
        )
        assert ro_put.returncode != 0

        # Non-UTF-8 binary PUT + GET round-trip
        put_bin = await _run_rclone(
            ["rcat", ":webdav:binary.bin"],
            webdav_url=dav_url,
            headers=rw_headers,
            stdin_bytes=raw_binary,
        )
        assert put_bin.returncode == 0, put_bin.stderr.decode("utf-8", "replace")
        get_bin = await _run_rclone(
            ["cat", ":webdav:binary.bin"], webdav_url=dav_url, headers=rw_headers
        )
        assert get_bin.returncode == 0
        assert get_bin.stdout == raw_binary

        # MOVE detached file -> free name
        move_res = await _run_rclone(
            ["moveto", ":webdav:binary.bin", ":webdav:renamed.bin"],
            webdav_url=dav_url,
            headers=rw_headers,
        )
        assert move_res.returncode == 0, move_res.stderr.decode("utf-8", "replace")
        get_moved = await _run_rclone(
            ["cat", ":webdav:renamed.bin"], webdav_url=dav_url, headers=rw_headers
        )
        assert get_moved.returncode == 0
        assert get_moved.stdout == raw_binary

        # DELETE detached file
        del_detached = await _run_rclone(
            ["deletefile", ":webdav:renamed.bin"], webdav_url=dav_url, headers=rw_headers
        )
        assert del_detached.returncode == 0, del_detached.stderr.decode("utf-8", "replace")

        # Locate msg1 chatter dir, confirm binary.bin & renamed.bin are absent, then test chatter
        listed = await _run_rclone(["lsjson", ":webdav:"], webdav_url=dav_url, headers=rw_headers)
        assert listed.returncode == 0
        root_names = [e["Path"] for e in json.loads(listed.stdout.decode("utf-8"))]
        assert "binary.bin" not in root_names
        assert "renamed.bin" not in root_names
        msg1_dir = next(name for name in root_names if name.endswith(f"-{seeded['msg1']}"))
        chatter_put = await _run_rclone(
            ["rcat", f":webdav:{msg1_dir}/blocked.txt"],
            webdav_url=dav_url,
            headers=rw_headers,
            stdin_bytes=b"blocked",
        )
        assert chatter_put.returncode != 0

        del_chatter = await _run_rclone(
            ["deletefile", f":webdav:{msg1_dir}/invoice.pdf"],
            webdav_url=dav_url,
            headers=rw_headers,
        )
        assert del_chatter.returncode == 0, del_chatter.stderr.decode("utf-8", "replace")
        remaining = await odoo_harness.client.search_read(
            "ir.attachment", [["id", "=", seeded["chatter1"]]], fields=["id"]
        )
        assert remaining == []

        # MKCOL rejected
        mkcol = await _run_rclone(
            ["mkdir", ":webdav:subdir"], webdav_url=dav_url, headers=rw_headers
        )
        assert mkcol.returncode != 0


async def test_webdav_portal_user_acl_enforced(
    odoo_harness: TestHarness,
    second_user_credentials: tuple[str, str],
    mcp_process_factory: Callable[..., Any],
) -> None:
    """A portal user without partner read ACL cannot list another record's WebDAV root."""
    partner_id = await odoo_harness.client.create("res.partner", {"name": "Private Partner"})
    assert isinstance(partner_id, int) and partner_id > 0
    await _create_attachment(
        odoo_harness,
        name="secret.txt",
        data=b"top-secret",
        res_model="res.partner",
        res_id=partner_id,
        mimetype="text/plain",
    )
    login, password = second_user_credentials
    admin_headers = _webdav_headers(odoo_harness.url, odoo_harness._database, "admin", "admin")
    portal_headers = _webdav_headers(odoo_harness.url, odoo_harness._database, login, password)

    async with mcp_process_factory("webdav-acl") as (mcp_url, _log, _proc):
        dav_url = f"{mcp_url}/webdav/res.partner/{partner_id}/"
        admin_listed = await _run_rclone(
            ["lsf", ":webdav:"], webdav_url=dav_url, headers=admin_headers
        )
        assert admin_listed.returncode == 0, admin_listed.stderr.decode("utf-8", "replace")
        assert b"secret.txt" in admin_listed.stdout

        portal_listed = await _run_rclone(
            ["lsf", ":webdav:"], webdav_url=dav_url, headers=portal_headers
        )
        assert portal_listed.returncode != 0
        assert b"secret.txt" not in portal_listed.stdout
        assert b"403" in portal_listed.stderr or b"Forbidden" in portal_listed.stderr
