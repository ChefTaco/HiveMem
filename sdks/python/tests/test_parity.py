"""The Python SDK covers the TypeScript SDK (sdks/typescript): methods, options and behaviour."""

from __future__ import annotations

import asyncio
import inspect
import re
from pathlib import Path

import httpx
import pytest

import hivemem_sdk
from hivemem_sdk import AsyncHiveMemClient, ContextPackage, HiveMemClient, sign_webhook_body, verify_webhook_signature
from hivemem_sdk.errors import HiveMemHTTPError

SDKS = Path(__file__).resolve().parents[2]
TS_SOURCE = SDKS / "typescript" / "src"

# TypeScript option -> Python constructor argument.
OPTIONS = {
    "baseUrl": "base_url",
    "token": "token",
    "workspaceId": "workspace_id",
    "timeoutMs": "timeout",
    "maxRetries": "max_retries",
    "retryBaseDelayMs": "retry_base_delay",
    "retryMaxDelayMs": "retry_max_delay",
    "idempotencyKeys": "idempotency_keys",
    "fetchImpl": "transport",
    "requestIdProvider": "request_id_provider",
    "authRefresh": "auth_refresh",
    "tokenProvider": "token_provider",
    "headers": "headers",
    "onRequest": "on_request",
    "onResponse": "on_response",
}


def _snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def _public_methods(cls: type) -> set[str]:
    return {name for name, value in inspect.getmembers(cls, inspect.isfunction) if not name.startswith("_")}


def _typescript(path: str) -> str:
    source = TS_SOURCE / path
    if not source.exists():
        pytest.skip("the TypeScript SDK source is not next to this package")
    return source.read_text(encoding="utf-8")


def test_every_typescript_method_has_a_python_counterpart() -> None:
    names = [name for name in re.findall(r"^  ([a-z][A-Za-z]*)\(", _typescript("client.ts"), re.MULTILINE) if name != "constructor"]
    assert "exportAudit" in names and "getQueueOperation" in names
    missing = [name for name in names if not hasattr(HiveMemClient, _snake(name)) or not hasattr(AsyncHiveMemClient, _snake(name))]
    assert missing == []


def test_every_typescript_option_has_a_python_argument() -> None:
    block = re.search(r"export interface HiveMemOptions \{(.*?)\n\}", _typescript("types.ts"), re.DOTALL)
    assert block
    options = re.findall(r"^  ([a-zA-Z]+)\?:", block.group(1), re.MULTILINE)
    assert sorted(options) == sorted(OPTIONS)
    accepted = set(inspect.signature(hivemem_sdk.client._BaseClient.__init__).parameters) | {"transport"}
    assert [OPTIONS[name] for name in options if OPTIONS[name] not in accepted] == []


def test_the_sync_and_async_clients_have_the_same_methods() -> None:
    sync_methods = _public_methods(HiveMemClient) - {"close"}
    async_methods = _public_methods(AsyncHiveMemClient) - {"close"}
    assert sync_methods == async_methods
    assert all(inspect.iscoroutinefunction(getattr(AsyncHiveMemClient, name)) for name in async_methods)
    for name in sync_methods:
        assert inspect.signature(getattr(HiveMemClient, name)).parameters.keys() == inspect.signature(getattr(AsyncHiveMemClient, name)).parameters.keys(), name


def test_the_version_matches_pyproject() -> None:
    pyproject = (SDKS / "python" / "pyproject.toml").read_text(encoding="utf-8")
    declared = re.search(r'^version = "([^"]+)"$', pyproject, re.MULTILINE)
    assert declared and declared.group(1) == hivemem_sdk.__version__


def _recording(responses: dict[str, httpx.Response] | None = None):
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return (responses or {}).get(request.url.path, httpx.Response(200, json={"ok": True}))

    return seen, httpx.MockTransport(handler)


def test_new_methods_send_what_the_typescript_sdk_sends() -> None:
    seen, transport = _recording()
    with HiveMemClient(base_url="https://hivemem.example", token="t", workspace_id="ws", transport=transport) as client:
        client.get_queue_operation("op-1", "dream")
        client.list_conclusions_page("peer-1", cursor="c2")
        client.get_conclusion("con-1", include_history=True)
        client.get_conclusion("con-2")
        client.get_memory("mem-1", include_history=True)
        with pytest.raises(ValueError):
            client.get_queue_operation("op-1", "other")
    params = [(request.url.path, dict(request.url.params)) for request in seen]
    assert params == [
        ("/v1/queue/operations/op-1", {"workspace_id": "ws", "task_type": "dream"}),
        ("/v1/peers/peer-1/conclusions", {"cursor": "c2", "workspace_id": "ws", "paginate": "true"}),
        ("/v1/conclusions/con-1", {"include_history": "true"}),
        ("/v1/conclusions/con-2", {}),
        ("/v1/memories/mem-1", {"include_deleted": "false", "include_history": "true"}),
    ]


def test_path_ids_cannot_change_the_route() -> None:
    seen, transport = _recording()
    with HiveMemClient(base_url="https://hivemem.example", token="t", transport=transport) as client:
        client.get_memory("../admin/users?x=1")
        client.delete_webhook("a/b")
        client.get_peer_card("peer#1")
    assert [request.url.raw_path.split(b"?")[0] for request in seen] == [
        b"/v1/memories/..%2Fadmin%2Fusers%3Fx%3D1",
        b"/v1/webhooks/a%2Fb",
        b"/v1/peers/peer%231/card",
    ]


# Values for the other required arguments of methods that take an ID.
_ARGUMENTS = {"content": "x", "task_type": "dream", "bundle": {}, "query": "q"}


def _id_methods(cls: type) -> list[tuple[str, list[str]]]:
    methods = []
    for name in sorted(_public_methods(cls)):
        parameters = [parameter for parameter in inspect.signature(getattr(cls, name)).parameters.values() if parameter.name != "self"]
        # create_workspace sends its ID in the body, which the server validates; every other
        # method that takes an ID first puts it in the path.
        if name != "create_workspace" and parameters and parameters[0].name.endswith("_id") and parameters[0].kind is inspect.Parameter.POSITIONAL_OR_KEYWORD:
            others = [parameter.name for parameter in parameters[1:] if parameter.default is inspect.Parameter.empty and parameter.kind is inspect.Parameter.POSITIONAL_OR_KEYWORD]
            methods.append((name, others))
    return methods


@pytest.mark.parametrize("bad_id", ["", ".", ".."])
def test_dot_segment_ids_are_refused_before_any_request(bad_id: str) -> None:
    # httpx removes dot segments: /v1/sessions/../chat would be POST /v1/chat.
    seen, transport = _recording()
    methods = _id_methods(HiveMemClient)
    assert {"get_memory", "delete_memory", "get_session", "session_context", "session_chat", "get_queue_operation"} <= {name for name, _ in methods}
    with HiveMemClient(base_url="https://hivemem.example", token="t", transport=transport) as client:
        for name, others in methods:
            with pytest.raises(ValueError):
                getattr(client, name)(bad_id, *(_ARGUMENTS[other] for other in others))

    async def run() -> None:
        async with AsyncHiveMemClient(base_url="https://hivemem.example", token="t", transport=transport) as client:
            for name, others in _id_methods(AsyncHiveMemClient):
                with pytest.raises(ValueError):
                    await getattr(client, name)(bad_id, *(_ARGUMENTS[other] for other in others))

    asyncio.run(run())
    assert seen == []


def test_ids_with_dots_inside_still_work() -> None:
    seen, transport = _recording()
    with HiveMemClient(base_url="https://hivemem.example", token="t", transport=transport) as client:
        client.get_session("...")
        client.get_memory("v1.2")
    assert [request.url.raw_path for request in seen] == [b"/v1/sessions/...", b"/v1/memories/v1.2?include_deleted=false"]


def test_a_header_the_function_stops_returning_is_not_sent_again() -> None:
    seen, transport = _recording()
    returned = [{"traceparent": "00-first", "x-tenant": "t1"}, {"x-tenant": "t1"}]
    with HiveMemClient(base_url="https://hivemem.example", token="own", transport=transport, headers=lambda: returned.pop(0)) as client:
        client.health()
        client.health()
    assert [request.headers.get("traceparent") for request in seen] == ["00-first", None]
    assert [request.headers.get("x-tenant") for request in seen] == ["t1", "t1"]


def test_extra_headers_are_sent_but_never_replace_authorization_or_accept() -> None:
    seen, transport = _recording()
    calls = 0

    def per_attempt() -> dict[str, str]:
        nonlocal calls
        calls += 1
        return {"traceparent": f"00-trace-{calls}", "Authorization": "Bearer stolen", "Accept": "text/html"}

    with HiveMemClient(base_url="https://hivemem.example", token="own", transport=transport, headers={"x-tenant": "t1"}) as client:
        client.health()
    with HiveMemClient(base_url="https://hivemem.example", token="own", transport=transport, headers=per_attempt) as client:
        client.health()
        client.health()
    assert seen[0].headers["x-tenant"] == "t1"
    assert [request.headers.get("traceparent") for request in seen[1:]] == ["00-trace-1", "00-trace-2"]
    assert {request.headers["authorization"] for request in seen} == {"Bearer own"}
    assert {request.headers["accept"] for request in seen} == {"application/json"}


@pytest.mark.parametrize(
    ("response", "message"),
    [
        (httpx.Response(403, json={"detail": "Forbidden scope"}), "Forbidden scope"),
        (httpx.Response(409, json={"error": "conflict"}), "Conflict"),
        (httpx.Response(502, text="<html>bad gateway</html>"), "<html>bad gateway</html>"),
        (httpx.Response(599, content=b""), "HiveMem answered HTTP 599"),
    ],
)
def test_error_messages_match_the_typescript_sdk(response: httpx.Response, message: str) -> None:
    with HiveMemClient(base_url="https://hivemem.example", token="t", max_retries=0, transport=httpx.MockTransport(lambda _request: response)) as client:
        with pytest.raises(HiveMemHTTPError) as failure:
            client.health()
    assert str(failure.value) == message
    assert failure.value.status_code == response.status_code


SERVER_CONTEXT = {
    "memories": [{"memory": {"id": "m1", "content": "Prefers concise notes."}, "score": 0.9}],
    "summary": {"content": "1 memories selected for context.", "memory_count": 1},
    "representation": {"query": "notes", "workspace_id": "default", "session_id": None},
    "formatted_context": {"format": "markdown", "content": "- [memory:m1] Prefers concise notes."},
}


def test_context_uses_the_server_markdown_verbatim() -> None:
    package = ContextPackage(SERVER_CONTEXT)
    assert package.to_openai() == [{"role": "system", "content": "- [memory:m1] Prefers concise notes."}]
    assert package.to_openai(assistant_peer_id="hermes") == [
        {"role": "system", "content": "Assistant peer id: hermes"},
        {"role": "system", "content": "- [memory:m1] Prefers concise notes."},
    ]
    assert package.to_anthropic() == [{"role": "user", "content": "- [memory:m1] Prefers concise notes."}]
    assert ContextPackage({**SERVER_CONTEXT, "formatted_context": {"format": "markdown", "content": ""}}).to_openai() == []


def test_context_without_markdown_unwraps_memories_and_joins_messages_for_anthropic() -> None:
    legacy = {key: value for key, value in SERVER_CONTEXT.items() if key != "formatted_context"}
    legacy["memories"] = [*legacy["memories"], {"content": "Bare entry."}, {"memory": {"id": "m3"}}]
    assert ContextPackage(legacy).to_openai() == [
        {"role": "system", "content": "HiveMem summary:\n1 memories selected for context."},
        {"role": "system", "content": "Memory: Prefers concise notes."},
        {"role": "system", "content": "Memory: Bare entry."},
    ]
    messages = {"formatted_context": {"messages": [{"role": "system", "content": "a"}, {"role": "system", "content": "b"}]}}
    assert ContextPackage(messages).to_openai() == messages["formatted_context"]["messages"]
    assert ContextPackage(messages).to_anthropic() == [{"role": "user", "content": "a\n\nb"}]
    listed = {"formatted_context": [{"role": "user", "content": "x"}]}
    assert ContextPackage(listed).to_anthropic() == listed["formatted_context"]


def test_the_async_client_covers_the_methods_it_lacked() -> None:
    seen, _ = _recording()

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path.endswith("/context"):
            return httpx.Response(200, json=SERVER_CONTEXT)
        return httpx.Response(200, json=[] if request.url.path in {"/v1/sessions", "/v1/webhooks"} else {"ok": True})

    async def run() -> None:
        async with AsyncHiveMemClient(base_url="https://hivemem.example", token="t", workspace_id="ws", transport=httpx.MockTransport(handler)) as client:
            assert await client.list_sessions() == []
            assert await client.list_webhooks() == []
            package = await client.session_context("s/1")
            assert isinstance(package, ContextPackage)
            await client.get_queue_operation("op-1", "consolidation")
            await client.import_agent_bundle("agent-1", {"format_version": 1})
            await client.webhook_deliveries(limit=5)

    asyncio.run(run())
    assert [request.url.raw_path.split(b"?")[0] for request in seen] == [
        b"/v1/sessions",
        b"/v1/webhooks",
        b"/v1/sessions/s%2F1/context",
        b"/v1/queue/operations/op-1",
        b"/v1/agents/agent-1/bundle",
        b"/v1/webhooks/deliveries",
    ]


def test_webhook_helpers_accept_text_bodies() -> None:
    timestamp = str(int(__import__("time").time()))
    signature = sign_webhook_body("secret", '{"event":"memory.created"}', timestamp=timestamp, nonce="n1")
    assert signature == sign_webhook_body("secret", b'{"event":"memory.created"}', timestamp=timestamp, nonce="n1")
    assert verify_webhook_signature(secret="secret", body='{"event":"memory.created"}', signature=signature, timestamp=timestamp, nonce="n1")


def _ts_union(name: str) -> tuple[str, ...]:
    source = (TS_SOURCE / "types.ts").read_text(encoding="utf-8")
    match = re.search(r"export type " + name + r" = ([^;]+);", source)
    assert match, name
    return tuple(re.findall(r'"([^"]+)"', match.group(1)))


def test_memory_and_relationship_types_match_the_typescript_sdk() -> None:
    from hivemem_sdk.models import MEMORY_TYPES, REFLECTIVE_MEMORY_TYPES, RelationshipType

    from typing import get_args

    assert MEMORY_TYPES == _ts_union("MemoryType")
    assert set(REFLECTIVE_MEMORY_TYPES) <= set(MEMORY_TYPES)
    assert get_args(RelationshipType) == _ts_union("MemoryRelationshipType")
