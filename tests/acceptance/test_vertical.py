"""Product journeys through MCP against disposable Odoo + PostgreSQL."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import uuid
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport

pytestmark = [pytest.mark.integration, pytest.mark.asyncio(loop_scope="session")]


async def _call(
    client: httpx.AsyncClient,
    name: str,
    /,
    *,
    release_on_ping: asyncio.Event | None = None,
    **arguments: Any,
) -> dict[str, Any]:
    async with client.stream(
        "POST",
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
            "id": 1,
        },
    ) as response:
        assert response.status_code == 200, await response.aread()
        assert "mcp-session-id" not in response.headers
        lines = []
        async for line in response.aiter_lines():
            lines.append(line)
            if line.startswith(":") and release_on_ping is not None:
                release_on_ping.set()
    text = "\n".join(lines)
    payload = next((line[5:].strip() for line in lines if line.startswith("data:")), text)
    return json.loads(payload)["result"]


def _value(result: dict[str, Any]) -> Any:
    assert result.get("isError") is not True, result
    return json.loads(result["content"][0]["text"])


def _events(log: str, **matching: str) -> list[dict[str, Any]]:
    events = [json.loads(line) for line in log.splitlines() if line.startswith("{")]
    return [event for event in events if all(event.get(k) == v for k, v in matching.items())]


async def _drained_log(client: httpx.AsyncClient, log: Path) -> str:
    """Return everything a running server logged before this call.

    An image's output reaches the file through Docker, so it can trail the HTTP reply.
    The stream keeps its order: once a later call's final event is in the file, so is
    every earlier line, and an event still absent was never logged.
    """
    barrier = str(uuid.uuid4())
    client.headers["x-request-id"] = barrier
    await _call(client, "guidance_get")
    try:
        async with asyncio.timeout(10):
            while True:
                # The last line may still be partly written.
                text = log.read_text().rpartition("\n")[0]
                if _events(text, event="tool_call_finished", request_id=barrier):
                    break
                await asyncio.sleep(0.05)
    except TimeoutError:
        raise AssertionError(f"MCP log did not reach the barrier call: {log.read_text()}") from None
    return "\n".join(line for line in text.splitlines() if barrier not in line)


async def _assert_user_isolation(clients: Any, credentials: tuple[str, str], **kwargs: Any) -> None:
    async with (
        clients(**kwargs) as admin,
        clients(username=credentials[0], password=credentials[1], **kwargs) as portal,
    ):
        identities = await asyncio.gather(
            _call(admin, "users_whoami"), _call(portal, "users_whoami")
        )
        assert _value(identities[0])["uid"] != _value(identities[1])["uid"]
        assert _value(identities[1])["username"] == credentials[0]
        allowed, denied = await asyncio.gather(
            _call(admin, "record_search", model="res.users", max_return_bytes=None),
            _call(portal, "record_search", model="res.users", max_return_bytes=None),
        )
        assert allowed.get("isError") is not True
        assert denied.get("isError") is True


async def _assert_single_write(reply: Any, harness: Any) -> None:
    assert reply.writes == 1
    assert len(reply.ids) == 1
    rows = await harness.client.search_read(
        "res.partner.category", [["name", "=", reply.marker]], fields=["id", "name"]
    )
    assert rows == [{"id": reply.ids[0], "name": reply.marker}]


async def test_tools_list(odoo_mcp: httpx.AsyncClient) -> None:
    response = await odoo_mcp.post(
        "/mcp", json={"jsonrpc": "2.0", "method": "tools/list", "params": {}, "id": 1}
    )
    assert response.status_code == 200
    assert "users_whoami" in response.text


async def test_identity(odoo_mcp: httpx.AsyncClient) -> None:
    identity = _value(await _call(odoo_mcp, "users_whoami"))
    assert identity["uid"] > 0
    assert identity["database"] == "test_odoo"
    assert identity["username"] == "admin"
    assert identity["url"] == odoo_mcp.headers["x-odoo-url"].rstrip("/")


async def test_document_with_child(odoo_mcp: httpx.AsyncClient, odoo_harness: Any) -> None:
    """Save and read a contact with a child. atlas: base/web-document-read-save"""
    model = "res.partner"
    schema = _value(await _call(odoo_mcp, "document_schema", model=model, detail="full"))
    assert schema["fields"]["child_ids"]["relation"] == model
    assert schema["fields"]["name"]["string"]
    specification = {"child_ids": {"fields": {"name": {}}}}
    values = {
        "name": "Parent",
        "child_ids": {"$commands": [{"op": "create", "values": {"name": "Child"}}]},
    }
    saved = _value(
        await _call(
            odoo_mcp, "document_save", model=model, values=values, specification=specification
        )
    )["records"][0]
    child = saved["child_ids"][0]
    assert child["name"] == "Child"
    stored = (await odoo_harness.client.read(model, child["id"], ["parent_id"]))[0]
    assert stored["parent_id"][0] == saved["id"]
    result = _value(
        await _call(
            odoo_mcp, "document_read", model=model, ids=[saved["id"]], specification=specification
        )
    )
    assert result["records"] == [saved]


async def _check_document(client, model, specification, saved):
    query = {"model": model, "specification": specification}
    record_id = saved["id"]
    page = _value(
        await _call(
            client, "document_search_read", **query, domain=[["id", "=", record_id]], limit=2
        )
    )
    assert page["length"] == 1
    assert page["records"] == [saved]
    result = _value(await _call(client, "document_read", **query, ids=[record_id]))
    assert result["records"] == [saved]


async def _analytic_account(client):
    plan = await client.call("ir.config_parameter", "get_param", ["analytic.project_plan"], {})
    return await client.create(
        "account.analytic.account", {"name": "Field work", "plan_id": int(plan)}
    )


async def test_lead_document(odoo_mcp: httpx.AsyncClient, odoo_harness: Any) -> None:
    """Check the lead's contact. See atlas:modules/document-crm-lead."""
    model = "crm.lead"
    fields = _value(await _call(odoo_mcp, "document_schema", model=model))["fields"]
    assert fields["partner_id"]["relation"] == "res.partner"
    assert any(key == "lead" for key, _ in fields["type"]["selection"])
    client = odoo_harness.client
    contact = await client.create("res.partner", {"name": "Workshop contact"})
    spec = {"name": {}, "type": {}, "partner_id": {"fields": {"name": {}}}}
    values = {"name": "Workshop request", "type": "lead", "partner_id": contact}
    (saved,) = _value(
        await _call(odoo_mcp, "document_save", model=model, values=values, specification=spec)
    )["records"]
    assert saved["type"] == "lead"
    assert saved["partner_id"] == {"id": contact, "name": "Workshop contact"}
    await _check_document(odoo_mcp, model, spec, saved)
    (stored,) = await client.read(model, saved["id"], ["partner_id"])
    assert stored["partner_id"][0] == contact


async def test_quotation_document(odoo_mcp: httpx.AsyncClient, odoo_harness: Any) -> None:
    """Allocate and revise one draft line. See atlas:modules/document-sale-order."""
    model = "sale.order"
    fields = _value(await _call(odoo_mcp, "document_schema", model=model))["fields"]
    assert fields["order_line"]["relation"] == "sale.order.line"
    line_schema = _value(await _call(odoo_mcp, "document_schema", model="sale.order.line"))
    assert line_schema["fields"]["analytic_distribution"]["type"] == "json"
    client = odoo_harness.client
    account = str(await _analytic_account(client))
    buyer = await client.create("res.partner", {"name": "Workshop buyer"})
    product = await client.create("product.product", {"name": "Site visit"})
    spec = {"state": {}, "order_line": {"fields": {"analytic_distribution": {}}}}
    line = {"product_id": product, "analytic_distribution": {account: 100}}
    values = {"partner_id": buyer, "order_line": {"$commands": [{"op": "create", "values": line}]}}
    (saved,) = _value(
        await _call(odoo_mcp, "document_save", model=model, values=values, specification=spec)
    )["records"]
    assert saved["state"] == "draft"
    refused = await _call(
        odoo_mcp, "record_update", model=model, ids=[saved["id"]], values={"state": "sale"}
    )
    assert refused["isError"] is True
    assert "readonly field: sale.order.state" in refused["content"][0]["text"]
    (order,) = await client.read(model, saved["id"], ["state"])
    assert order["state"] == "draft"
    (item,) = saved["order_line"]
    assert item["analytic_distribution"] == {account: 100}
    change = {"op": "update", "id": item["id"], "values": {"analytic_distribution": {account: 75}}}
    (updated,) = _value(
        await _call(
            odoo_mcp,
            "document_save",
            model=model,
            id=saved["id"],
            values={"order_line": {"$commands": [change]}},
            specification=spec,
        )
    )["records"]
    assert updated["id"] == saved["id"]
    assert updated["state"] == "draft"
    assert updated["order_line"] == [{"id": item["id"], "analytic_distribution": {account: 75}}]
    await _check_document(odoo_mcp, model, spec, updated)
    (stored,) = await client.read("sale.order.line", item["id"], ["analytic_distribution"])
    assert stored["analytic_distribution"] == {account: 75}


async def test_project_and_task_documents(odoo_mcp: httpx.AsyncClient, odoo_harness: Any) -> None:
    """Follow a tagged task to its project budget.

    See atlas:modules/document-project and atlas:modules/document-task.
    """
    client = odoo_harness.client
    model = "project.project"
    fields = _value(await _call(odoo_mcp, "document_schema", model=model))["fields"]
    assert fields["account_id"]["relation"] == "account.analytic.account"
    account = await _analytic_account(client)
    project_spec = {"account_id": {"fields": {"name": {}}}}
    (project,) = _value(
        await _call(
            odoo_mcp,
            "document_save",
            model=model,
            values={"name": "Site survey", "account_id": account},
            specification=project_spec,
        )
    )["records"]
    assert project["account_id"] == {"id": account, "name": "Field work"}
    await _check_document(odoo_mcp, model, project_spec, project)
    (stored,) = await client.read(model, project["id"], ["account_id"])
    assert stored["account_id"][0] == account

    model = "project.task"
    fields = _value(await _call(odoo_mcp, "document_schema", model=model))["fields"]
    assert fields["project_id"]["relation"] == "project.project"
    assert fields["tag_ids"]["relation"] == "project.tags"
    tag = await client.create("project.tags", {"name": "Survey visit"})
    spec = {"project_id": {"fields": project_spec}, "tag_ids": {"fields": {"name": {}}}}
    values = {
        "name": "Measure site",
        "project_id": project["id"],
        "tag_ids": {"$commands": [{"op": "link", "id": tag}]},
    }
    (task,) = _value(
        await _call(odoo_mcp, "document_save", model=model, values=values, specification=spec)
    )["records"]
    assert task["project_id"] == project
    assert task["tag_ids"] == [{"id": tag, "name": "Survey visit"}]
    await _check_document(odoo_mcp, model, spec, task)
    (stored,) = await client.read(model, task["id"], ["project_id", "tag_ids"])
    assert stored["project_id"][0] == project["id"]
    assert stored["tag_ids"] == [tag]


async def test_record_crud(odoo_mcp: httpx.AsyncClient) -> None:
    model = "res.partner.category"
    created = _value(await _call(odoo_mcp, "record_create", model=model, values={"name": "CRUD"}))
    record_id = created["id"]
    assert record_id > 0
    url = f"{odoo_mcp.headers['x-odoo-url'].rstrip('/')}/mail/view?model={model}&res_id={record_id}"
    assert created["web_url"] == url
    found = _value(
        await _call(
            odoo_mcp,
            "record_search",
            model=model,
            domain=[["id", "=", record_id]],
            max_return_bytes=None,
        )
    )
    assert [row["id"] for row in found["records"]] == [record_id]
    assert found["web_urls"] == {str(record_id): url}
    read = _value(
        await _call(odoo_mcp, "record_read", model=model, ids=[record_id], max_return_bytes=None)
    )
    assert read["records"][0]["name"] == "CRUD"
    assert read["web_urls"] == {str(record_id): url}
    updated = _value(
        await _call(
            odoo_mcp, "record_update", model=model, ids=[record_id], values={"name": "Updated"}
        )
    )
    assert updated["success"] is True
    assert updated["web_urls"] == {str(record_id): url}
    read = _value(
        await _call(odoo_mcp, "record_read", model=model, ids=[record_id], max_return_bytes=None)
    )
    assert read["records"][0]["name"] == "Updated"
    assert _value(await _call(odoo_mcp, "record_delete", model=model, ids=[record_id]))["success"]
    remaining = _value(
        await _call(
            odoo_mcp,
            "record_search",
            model=model,
            domain=[["id", "=", record_id]],
            max_return_bytes=None,
        )
    )
    assert remaining["records"] == []


async def test_invalid_domain(odoo_mcp: httpx.AsyncClient) -> None:
    result = await _call(
        odoo_mcp,
        "record_search",
        model="res.partner",
        domain=[["nonexistent_field_xyz", "=", "value"]],
    )
    assert result["isError"] is True
    error = result["content"][0]["text"]
    assert error and "Traceback" not in error
    assert "nonexistent_field_xyz" not in error


async def test_mail(odoo_mcp: httpx.AsyncClient) -> None:
    result = _value(
        await _call(
            odoo_mcp, "mail_post_message", model="res.partner", res_id=1, body="MCP integration"
        )
    )
    assert result["message_id"] > 0


async def test_activity_schedule_result_and_completion(
    odoo_mcp: httpx.AsyncClient, odoo_harness: Any
) -> None:
    """A real schedule creates exactly one activity and returns its ID."""
    partner_id = _value(
        await _call(
            odoo_mcp,
            "record_create",
            model="res.partner",
            values={"name": "Activity result regression"},
        )
    )["id"]
    activity_type = await odoo_harness.client.search_read(
        "ir.model.data",
        [["module", "=", "mail"], ["name", "=", "mail_activity_data_todo"]],
        fields=["res_id"],
    )
    assert len(activity_type) == 1
    # Never replay scheduling if the reply is lost or cannot be parsed.
    result = await _call(
        odoo_mcp,
        "mail_schedule_activity",
        model="res.partner",
        res_id=partner_id,
        activity_type_id=activity_type[0]["res_id"],
        date_deadline="2026-12-31",
        note="Disposable regression activity",
    )
    domain = [["res_model", "=", "res.partner"], ["res_id", "=", partner_id]]
    activities = await odoo_harness.client.search_read("mail.activity", domain, fields=["id"])
    assert len(activities) == 1
    activity_id = _value(result)["activity_id"]
    assert activity_id == activities[0]["id"]
    listed = _value(
        await _call(odoo_mcp, "mail_list_activities", model="res.partner", res_id=partner_id)
    )
    assert [row["id"] for row in listed["activities"]] == [activity_id]
    completed = _value(await _call(odoo_mcp, "mail_mark_activity_done", activity_id=activity_id))
    assert completed["success"] is True
    assert await odoo_harness.client.search_read("mail.activity", domain, fields=["id"]) == []
    assert (
        _value(await _call(odoo_mcp, "record_delete", model="res.partner", ids=[partner_id]))[
            "success"
        ]
        is True
    )


async def test_attachments(
    odoo_mcp: httpx.AsyncClient,
    odoo_clients: Any,
    odoo_harness: Any,
    second_user_credentials: tuple[str, str],
    artifact_store,
) -> None:
    before = await artifact_store.keys()
    uploads_before = await artifact_store.keys("uploads/v1/")
    record_id = await odoo_harness.client.create(
        "res.partner.category", {"name": "Private attachment"}
    )
    content = b"MCP attachment roundtrip"
    prepared = _value(
        await _call(
            odoo_mcp,
            "attachments_upload_prepare",
            filename="integration.txt",
            mimetype="text/plain",
        )
    )
    assert prepared["upload_key"].startswith("uploads/v1/")
    assert prepared["expires_in_seconds"] == 900
    await artifact_store.upload(prepared["upload_url"], content, "text/plain")
    assert set(await artifact_store.keys("uploads/v1/")) - set(uploads_before) == {
        prepared["upload_key"]
    }
    uploaded = _value(
        await _call(
            odoo_mcp,
            "attachments_upload",
            name="integration.txt",
            upload_key=prepared["upload_key"],
            res_model="res.partner.category",
            res_id=record_id,
            mimetype="text/plain",
        )
    )
    assert uploaded["size_bytes"] == len(content)
    assert uploaded["sha256"] == hashlib.sha256(content).hexdigest()
    assert set(await artifact_store.keys("uploads/v1/")) == set(uploads_before)
    stored = await odoo_harness.client.read("ir.attachment", uploaded["id"], ["datas"])
    assert base64.b64decode(stored[0]["datas"]) == content

    downloaded = _value(await _call(odoo_mcp, "attachments_download", attachment_id=uploaded["id"]))
    assert "content_base64" not in downloaded
    assert downloaded["delivery"] == "artifact"
    assert downloaded["source"] == {
        "tool": "attachments_download",
        "model": "ir.attachment",
        "id": uploaded["id"],
    }
    assert downloaded["size_bytes"] == len(content)
    assert downloaded["sha256"] == hashlib.sha256(content).hexdigest()
    key = f"exports/v1/5400/{downloaded['artifact_id']}.bin"
    assert await artifact_store.download(downloaded["download_url"]) == content
    assert set(await artifact_store.keys()) - set(before) == {key}

    # Caller URLs on private addresses are refused before any transfer, without echoing them.
    private_put = await _call(
        odoo_mcp,
        "attachments_download",
        attachment_id=uploaded["id"],
        upload_url=prepared["upload_url"],
    )
    assert private_put["isError"] is True
    assert "X-Amz-Signature" not in private_put["content"][0]["text"]
    private_get = await _call(
        odoo_mcp,
        "attachments_upload",
        name="never.txt",
        source_url=downloaded["download_url"],
        res_model="res.partner.category",
        res_id=record_id,
    )
    assert private_get["isError"] is True
    assert set(await artifact_store.keys()) - set(before) == {key}

    async with odoo_clients(
        username=second_user_credentials[0], password=second_user_credentials[1]
    ) as portal:
        denied = await _call(portal, "attachments_download", attachment_id=uploaded["id"])
    assert denied["isError"] is True
    assert set(await artifact_store.keys()) - set(before) == {key}


async def test_identity_acl_and_safe_telemetry(
    odoo_clients: Any, second_user_credentials: tuple[str, str], default_mcp
) -> None:
    await _assert_user_isolation(odoo_clients, second_user_credentials)
    async with odoo_clients(
        username=second_user_credentials[0], password=second_user_credentials[1]
    ) as portal:
        denied = await _call(
            portal, "record_create", model="res.partner.category", values={"name": "must be denied"}
        )
    assert denied["isError"] is True
    async with odoo_clients() as client:
        text = await _drained_log(client, default_mcp[1])
    events = _events(text, event="tool_call_finished")
    assert {e["category"] for e in events} >= {"success", "access_denied"}
    assert second_user_credentials[1] not in text
    assert "must be denied" not in text


async def test_process_credentials_and_correlation(
    mcp_process: Any, odoo_clients: Any, second_user_credentials: tuple[str, str]
) -> None:
    url, log = mcp_process
    request_id = "0084a94f-b12b-4019-b5e6-62f6fe71ef10"
    await _assert_user_isolation(odoo_clients, second_user_credentials, server_url=url)
    async with odoo_clients(server_url=url) as client:
        client.headers["x-request-id"] = request_id
        await _call(client, "users_whoami")
        text = await _drained_log(client, log)
    assert _events(text, event="tool_call_finished", request_id=request_id)
    assert second_user_credentials[1] not in text
    assert "res.users" not in text


@pytest.mark.parametrize("guidance_route", ["resource", "tool"])
async def test_sdk_guidance_chatter_workflow(
    guidance_route: str, mcp_process: Any, odoo_clients: Any, odoo_harness: Any
) -> None:
    """A real SDK consumer executes the served recipe against disposable Odoo."""
    url, log = mcp_process
    request_id = str(uuid.uuid4())
    marker = f"SDK guidance {uuid.uuid4().hex}"
    async with odoo_clients(server_url=url) as connection:
        headers = dict(connection.headers)
    headers["x-request-id"] = request_id
    async with Client(
        StreamableHttpTransport(f"{url}/mcp", headers=headers), mode="2026-07-28", timeout=20
    ) as client:
        tools = {tool.name: tool for tool in await client.list_tools()}
        assert tools["guidance_get"].annotations.read_only_hint is True
        assert tools["mail_post_message"].annotations.read_only_hint is False
        assert "partner_ids" not in tools["mail_log_note"].input_schema["properties"]
        formats = tools["mail_post_message"].input_schema["properties"]["body_format"]
        assert formats["default"] == "md" and "html" in formats["enum"]

        for path in ("SKILL.md", "mail/chatter.md"):
            if guidance_route == "resource":
                contents = await client.read_resource(f"skill://odoo/{path}")
            else:
                result = await client.call_tool("guidance_get", {"path": path})
                assert not result.is_error
                contents = result.content
            text = contents[0].text
            assert text
            if path == "SKILL.md":
                assert "(mail/chatter.md)" in text

        identity = (await client.call_tool("users_whoami")).structured_content
        found = (
            await client.call_tool(
                "users_search_users",
                {
                    "domain": [["login", "=", identity["username"]]],
                    "fields": ["id", "name", "login", "partner_id"],
                    "limit": 2,
                },
            )
        ).structured_content
        assert found["count"] == 1
        user = found["users"][0]
        assert user["id"] == identity["uid"]
        partner_id = user["partner_id"][0]
        target = (
            await client.call_tool(
                "record_create", {"model": "res.partner", "values": {"name": marker}}
            )
        ).structured_content["id"]
        body = (
            "<p><strong>Review</strong> "
            f'<a href="#" data-oe-model="res.partner" data-oe-id="{partner_id}">'
            "@Reviewer</a></p>"
        )
        posted = await client.call_tool(
            "mail_post_message",
            {
                "model": "res.partner",
                "res_id": target,
                "body": body,
                "body_format": "html",
                "is_internal": True,
                "partner_ids": [partner_id],
            },
        )
        assert not posted.is_error
        message_id = posted.structured_content["message_id"]

    message = (
        await odoo_harness.client.read(
            "mail.message", message_id, ["body", "partner_ids", "is_internal", "res_id", "model"]
        )
    )[0]
    assert message["partner_ids"] == [partner_id]
    assert message["is_internal"] is True
    assert (message["model"], message["res_id"]) == ("res.partner", target)
    assert "<strong>Review</strong>" in message["body"]
    assert f'data-oe-id="{partner_id}"' in message["body"]
    assert "&lt;" not in message["body"]
    async with odoo_clients(server_url=url) as connection:
        text = await _drained_log(connection, log)
    finished = _events(text, event="tool_call_finished", request_id=request_id)
    assert all(event["category"] == "success" for event in finished)
    assert sum(event["tool"] == "mail_post_message" for event in finished) == 1
    assert any(event["tool"] == "guidance_get" for event in finished) is (guidance_route == "tool")
    assert marker not in text


async def test_sdk_acl_denial_has_no_write(
    mcp_process: Any,
    odoo_clients: Any,
    second_user_credentials: tuple[str, str],
    odoo_harness: Any,
) -> None:
    """An Odoo refusal is an error reply with no record, unlike a lost write reply."""
    url, log = mcp_process
    request_id = str(uuid.uuid4())
    marker = f"SDK denied {uuid.uuid4().hex}"
    async with odoo_clients(
        username=second_user_credentials[0], password=second_user_credentials[1]
    ) as connection:
        headers = dict(connection.headers)
    headers["x-request-id"] = request_id
    async with Client(
        StreamableHttpTransport(f"{url}/mcp", headers=headers), mode="2026-07-28", timeout=20
    ) as client:
        result = await client.call_tool(
            "record_create",
            {"model": "res.partner.category", "values": {"name": marker}},
            raise_on_error=False,
        )
        assert result.is_error
        assert "Odoo access denied" in result.content[0].text
    assert not await odoo_harness.client.search_read(
        "res.partner.category", [["name", "=", marker]], fields=["id"]
    )
    async with odoo_clients(server_url=url) as connection:
        text = await _drained_log(connection, log)
    events = _events(text, event="tool_call_finished", request_id=request_id)
    assert len(events) == 1
    assert events[0]["tool"] == "record_create"
    assert events[0]["category"] == "access_denied"
    assert events[0]["outcome"] == "error"
    assert marker not in text


@pytest.mark.parametrize("interruption", ["drop", "disconnect", "kill", "keepalive"])
async def test_committed_write_is_not_replayed(
    interruption: str,
    mcp_process_factory: Any,
    odoo_clients: Any,
    odoo_reply: Any,
    odoo_harness: Any,
    second_user_credentials: tuple[str, str],
) -> None:
    """Interrupt only the reply from real Odoo; independently read back the committed row."""
    reply = odoo_reply
    reply.drop = interruption == "drop"
    request_id = "0084a94f-b12b-4019-b5e6-62f6fe71ef10"
    async with (
        mcp_process_factory() as (url, log, process),
        odoo_clients(server_url=url, url=reply.url, timeout=35) as client,
    ):
        client.headers["x-request-id"] = request_id
        call = asyncio.create_task(
            _call(
                client,
                "record_create",
                release_on_ping=reply.release if interruption == "keepalive" else None,
                model="res.partner.category",
                values={"name": reply.marker},
            )
        )
        try:
            await asyncio.wait_for(reply.committed.wait(), timeout=20)
            await _assert_single_write(reply, odoo_harness)
            if interruption == "drop":
                result = await asyncio.wait_for(call, timeout=10)
                assert result["isError"] is True
                assert "unknown" in result["content"][0]["text"].lower()
            elif interruption == "keepalive":
                assert not call.done()
                result = await asyncio.wait_for(call, timeout=25)
                assert reply.release.is_set(), "no SSE keepalive arrived"
                assert _value(result)["id"] == reply.ids[0]
            elif interruption == "disconnect":
                call.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await call
            else:
                process.kill()
                await process.wait()
                with pytest.raises(httpx.TransportError):
                    await call
            await asyncio.wait_for(reply.closed.wait(), timeout=10)
            if interruption == "kill":
                async with mcp_process_factory("restarted") as (new_url, _, _):
                    await _assert_user_isolation(
                        odoo_clients, second_user_credentials, server_url=new_url
                    )
            else:
                await _assert_user_isolation(odoo_clients, second_user_credentials, server_url=url)
            await _assert_single_write(reply, odoo_harness)
            # A killed server takes no barrier call; its log ended with the awaited process.
            text = log.read_text() if interruption == "kill" else await _drained_log(client, log)
            finished = _events(text, event="tool_call_finished", request_id=request_id)
            if interruption == "kill":
                assert not finished, "a killed process cannot emit final telemetry"
            else:
                assert len(finished) == 1
                assert finished[0]["category"] == (
                    "success" if interruption == "keepalive" else "unknown_write"
                )
            assert _events(text, event="tool_call_started", request_id=request_id)
            assert reply.marker not in text
        finally:
            reply.release.set()
            call.cancel()
            await asyncio.gather(call, return_exceptions=True)


async def test_mail_html_escaping_reproduction(odoo_harness: Any) -> None:
    """The same RPC payload without body_is_html reproduces the reported defect."""
    partner_id = await odoo_harness.client.create("res.partner", {"name": "HTML regression"})
    body = "<p><b>x</b></p><ul><li>Item</li></ul>"
    message_id = await odoo_harness.client.call(
        "res.partner",
        "message_post",
        [partner_id],
        {"body": body, "message_type": "comment", "subtype_xmlid": "mail.mt_note"},
    )
    message = (await odoo_harness.client.read("mail.message", message_id, ["body"]))[0]
    assert "&lt;p&gt;" in message["body"]
    assert "<b>x</b>" not in message["body"]


@pytest.mark.parametrize("tool", ["mail_log_note", "mail_post_message"])
@pytest.mark.parametrize(
    ("body_format", "body", "fragments"),
    [
        ("html", "<p><b>x</b></p><ul><li>Item</li></ul>", ["<b>x</b>", "<li>Item</li>"]),
        (None, "<p><b>x</b></p>", ["<b>x</b>"]),
        ("txt", "<p>**x**</p> &\nnext", ["&lt;p&gt;**x**&lt;/p&gt; &amp;", "<br>", "next"]),
        (
            "md",
            (
                "# Title\n\n**bold** and *emphasis*\n\n- Item\n\n"
                "[Link](https://example.com)\n\n> Quote\n\n```\nx < 2\n```\n\n"
                "| A | B |\n| - | - |\n| 1 | 2 |\n\n~~old~~"
            ),
            [
                "<h1>Title</h1>",
                "<strong>bold</strong>",
                "<em>emphasis</em>",
                "<li>Item</li>",
                'href="https://example.com"',
                "<blockquote",
                "<p>Quote</p>",
                "</blockquote>",
                "<pre><code>x &lt; 2",
                "<table>",
                "<s>old</s>",
            ],
        ),
    ],
)
async def test_mail_body_format_readback(
    odoo_mcp: httpx.AsyncClient,
    odoo_harness: Any,
    tool: str,
    body_format: str | None,
    body: str,
    fragments: list[str],
) -> None:
    partner_id = await odoo_harness.client.create("res.partner", {"name": "Format regression"})
    arguments: dict[str, Any] = {"model": "res.partner", "res_id": partner_id, "body": body}
    if body_format is not None:
        arguments["body_format"] = body_format
    result = _value(await _call(odoo_mcp, tool, **arguments))
    message = (
        await odoo_harness.client.read(
            "mail.message",
            result["message_id"],
            ["body", "is_internal", "model", "res_id"],
        )
    )[0]
    assert message["is_internal"] is (tool == "mail_log_note")
    assert message["model"] == "res.partner"
    assert message["res_id"] == partner_id
    for fragment in fragments:
        assert fragment in message["body"], message["body"]
    if body_format != "txt":
        assert "&lt;" not in message["body"].replace("x &lt; 2", "x < 2")


@pytest.mark.parametrize("is_internal", [False, True])
async def test_mail_recipient_attachment_and_mention_readback(
    odoo_mcp: httpx.AsyncClient, odoo_harness: Any, is_internal: bool
) -> None:
    target = await odoo_harness.client.create("res.partner", {"name": "Chatter target"})
    recipient = await odoo_harness.client.create("res.partner", {"name": "Chatter recipient"})
    attachment = await odoo_harness.client.create(
        "ir.attachment",
        {
            "name": "review.txt",
            "datas": base64.b64encode(b"Disposable review attachment").decode(),
            "res_model": "res.partner",
            "res_id": target,
        },
    )
    body = f'<p><a href="#" data-oe-model="res.partner" data-oe-id="{recipient}">@Review</a></p>'
    result = _value(
        await _call(
            odoo_mcp,
            "mail_post_message",
            model="res.partner",
            res_id=target,
            body=body,
            body_format="html",
            is_internal=is_internal,
            partner_ids=[recipient],
            attachment_ids=[attachment],
        )
    )
    message = (
        await odoo_harness.client.read(
            "mail.message",
            result["message_id"],
            ["body", "partner_ids", "attachment_ids", "is_internal", "subtype_id"],
        )
    )[0]
    assert message["is_internal"] is is_internal
    assert message["partner_ids"] == [recipient]
    assert message["attachment_ids"] == [attachment]
    assert 'data-oe-model="res.partner"' in message["body"]
    assert f'data-oe-id="{recipient}"' in message["body"]
    assert "&lt;" not in message["body"]
    subtype = await odoo_harness.client.search_read(
        "ir.model.data",
        [["module", "=", "mail"], ["name", "=", "mt_note" if is_internal else "mt_comment"]],
        fields=["res_id"],
    )
    assert message["subtype_id"][0] == subtype[0]["res_id"]


async def test_friendly_properties_workflow(
    odoo_harness: Any,
    mcp_process: Any,
    odoo_clients: Any,
    odoo_mcp: httpx.AsyncClient,
    second_user_credentials: tuple[str, str],
    artifact_store,
) -> None:
    """Discover readable choices, patch and search through real HTTP, then inspect Odoo."""
    client = odoo_harness.client
    keys = {
        name: uuid.uuid4().hex[:16]
        for name in (
            "priority",
            "high",
            "normal",
            "effort",
            "channels",
            "email",
            "phone",
            "approved",
        )
    }
    definitions = [
        {
            "name": keys["priority"],
            "string": "Priority",
            "type": "selection",
            "selection": [[keys["high"], "High"], [keys["normal"], "Normal"]],
        },
        {"name": keys["effort"], "string": "Estimated effort", "type": "float"},
        {
            "name": keys["channels"],
            "string": "Channels",
            "type": "tags",
            "tags": [[keys["email"], "Email", 1], [keys["phone"], "Phone", 2]],
        },
        {"name": keys["approved"], "string": "Approved", "type": "boolean"},
    ]
    projects: list[int] = []
    tasks: list[int] = []
    try:
        for suffix in ("A", "B"):
            projects.append(
                await client.create(
                    "project.project",
                    {
                        "name": f"Friendly properties {suffix} {uuid.uuid4().hex}",
                        "task_properties_definition": definitions,
                    },
                )
            )
        for index in range(4):
            tasks.append(
                await client.create(
                    "project.task",
                    {
                        "name": f"Friendly task {index}",
                        "project_id": projects[0],
                        "task_properties": {
                            keys["priority"]: keys["high"] if index > 0 else keys["normal"],
                            keys["effort"]: 3.5,
                            keys["channels"]: [keys["email"]],
                            keys["approved"]: True,
                        },
                    },
                )
            )
        url, _log = mcp_process
        async with odoo_clients(server_url=url) as connection:
            headers = dict(connection.headers)
        async with Client(
            StreamableHttpTransport(f"{url}/mcp", headers=headers), mode="2026-07-28", timeout=30
        ) as sdk:
            schema = (
                await sdk.call_tool(
                    "discovery_get_fields",
                    {
                        "model": "project.task",
                        "record_id": tasks[0],
                    },
                )
            ).structured_content
            properties = schema["properties"]["task_properties"]
            priority = next(item for item in properties if item["name"] == "priority")
            assert priority["values"] == [
                {"name": "high", "label": "High"},
                {"name": "normal", "label": "Normal"},
            ]
            # Friendly definitions contain no opaque property/option/tag IDs.
            for key in keys.values():
                assert key not in json.dumps(schema["properties"])
            before = (
                await sdk.call_tool(
                    "discovery_get_fields",
                    {
                        "model": "project.task",
                        "property_field": "task_properties",
                        "parent_id": projects[1],
                    },
                )
            ).structured_content
            assert before["properties"] == schema["properties"]
            read_args = {
                "model": "project.task",
                "ids": [tasks[0]],
                "fields": ["name", "properties.task_properties"],
                "max_return_bytes": None,
            }
            result = (await sdk.call_tool("record_read", read_args)).structured_content
            row = result["records"][0]
            assert set(row) == {"id", "name", "properties"}
            assert row["properties"]["task_properties"] == {
                "priority": "normal",
                "estimated_effort": 3.5,
                "channels": ["email"],
                "approved": True,
            }
            updated = await sdk.call_tool(
                "record_update",
                {
                    "model": "project.task",
                    "ids": [tasks[0]],
                    "values": {"name": "Friendly changed"},
                    "properties": {"task_properties": {"estimated_effort": 0, "approved": False}},
                },
            )
            assert updated.structured_content["success"] is True
            raw = (await client.read("project.task", tasks[0], ["name", "task_properties"]))[0]
            values = {entry["name"]: entry["value"] for entry in raw["task_properties"]}
            assert raw["name"] == "Friendly changed"
            assert values[keys["effort"]] == 0 and values[keys["approved"]] is False
            assert values[keys["priority"]] == keys["normal"]
            assert values[keys["channels"]] == [keys["email"]]
            for invalid in (
                {"project_id": projects[1]},
                {"task_properties": {keys["priority"]: keys["high"]}},
            ):
                denied = await sdk.call_tool(
                    "record_update",
                    {
                        "model": "project.task",
                        "ids": [tasks[0]],
                        "values": invalid,
                        "properties": {"task_properties": {"priority": "high"}},
                    },
                    raise_on_error=False,
                )
                assert denied.is_error
            denied = await sdk.call_tool(
                "record_update",
                {
                    "model": "project.task",
                    "ids": [tasks[0]],
                    "properties": {"task_properties": {"priority": "missing"}},
                },
                raise_on_error=False,
            )
            assert denied.is_error and keys["priority"] not in denied.content[0].text
            after = (
                await client.read("project.task", tasks[0], ["project_id", "task_properties"])
            )[0]
            assert after["project_id"][0] == projects[0]
            assert after["task_properties"] == raw["task_properties"]
            found = (
                await sdk.call_tool(
                    "record_search",
                    {
                        "model": "project.task",
                        "domain": [
                            ["project_id", "=", projects[0]],
                            ["properties.task_properties.priority", "=", "high"],
                        ],
                        "fields": ["name", "properties.task_properties.priority"],
                        "limit": 1,
                        "offset": 1,
                        "order": "id asc",
                        "max_return_bytes": None,
                    },
                )
            ).structured_content
            assert found["count"] == 1 and found["records"][0]["id"] == tasks[2]
            assert found["records"][0]["properties"] == {"task_properties": {"priority": "high"}}
            await sdk.call_tool(
                "record_update",
                {
                    "model": "project.task",
                    "ids": [tasks[0]],
                    "properties": {"task_properties": {"estimated_effort": None, "channels": []}},
                },
            )
            cleared = (await sdk.call_tool("record_read", read_args)).structured_content
            assert (
                cleared["records"][0]["properties"]["task_properties"]["estimated_effort"] is None
            )
            assert cleared["records"][0]["properties"]["task_properties"]["channels"] == []
        artifact = _value(
            await _call(odoo_mcp, "record_read", **{**read_args, "max_return_bytes": 0})
        )
        assert "records" not in artifact
        key = f"exports/v1/5400/{artifact['artifact_id']}.json"
        assert key in await artifact_store.keys()
        data = await artifact_store.download(artifact["download_url"])
        assert json.loads(bytes(data)) == cleared
        async with odoo_clients(
            username=second_user_credentials[0], password=second_user_credentials[1]
        ) as portal:
            rejected = await _call(
                portal,
                "record_update",
                model="project.task",
                ids=[tasks[0]],
                properties={"task_properties": {"priority": "high"}},
            )
            assert rejected["isError"] is True
        final = (await client.read("project.task", tasks[0], ["task_properties"]))[0]
        assert (
            next(
                entry["value"]
                for entry in final["task_properties"]
                if entry["name"] == keys["priority"]
            )
            == keys["normal"]
        )
    finally:
        if tasks:
            await client.unlink("project.task", tasks)
        if projects:
            await client.unlink("project.project", projects)


async def test_model_call_native_rpc_and_context(odoo_mcp, odoo_harness):
    """Native arguments/results cross MCP unchanged; Python independently reads effects."""
    marker = f"Native method {uuid.uuid4().hex}"
    created = _value(
        await _call(
            odoo_mcp,
            "model_call",
            model="res.partner.category",
            method="create",
            args=[{"name": marker}],
            kwargs={"context": {"lang": "en_US"}},
        )
    )
    record_id = created["result"]
    assert type(record_id) is int and record_id > 0
    try:
        independent = await odoo_harness.client.read("res.partner.category", record_id, ["name"])
        read = _value(
            await _call(
                odoo_mcp,
                "model_call",
                model="res.partner.category",
                method="read",
                args=[[record_id], ["name"]],
                kwargs={"context": {"lang": "en_US"}},
            )
        )
        assert read["result"] == independent == [{"id": record_id, "name": marker}]
        count = _value(
            await _call(
                odoo_mcp,
                "model_call",
                model="res.partner.category",
                method="search_count",
                args=[[["id", "=", record_id]]],
                kwargs=None,
            )
        )
        assert count == {"result": 1}
        invalid = await _call(
            odoo_mcp,
            "model_call",
            model="res.partner.category",
            method="write",
            args=[[record_id], {"name": "must not change"}],
            kwargs={"context": None},
        )
        assert invalid["isError"]
        assert (
            await odoo_harness.client.read("res.partner.category", record_id, ["name"])
            == independent
        )
    finally:
        await odoo_harness.client.unlink("res.partner.category", record_id)


async def test_model_call_committed_write_is_not_replayed(odoo_reply, odoo_harness, odoo_clients):
    reply = odoo_reply
    reply.drop = True
    async with odoo_clients(url=reply.url) as connection:
        result = await _call(
            connection,
            "model_call",
            model=reply.model,
            method="create",
            args=[{"name": reply.marker}],
        )
    await asyncio.wait_for(reply.committed.wait(), timeout=10)
    await asyncio.wait_for(reply.closed.wait(), timeout=10)
    assert result["isError"]
    assert "unknown" in result["content"][0]["text"]
    assert "do not retry" in result["content"][0]["text"]
    await _assert_single_write(reply, odoo_harness)
