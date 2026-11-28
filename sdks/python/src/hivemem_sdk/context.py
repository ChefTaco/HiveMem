"""Context package helpers for LLM provider formats."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class ContextPackage:
    """Wrapper around HiveMem context responses with format helpers."""

    data: dict[str, Any]

    def to_openai(self, *, assistant_peer_id: str | None = None) -> list[dict[str, str]]:
        formatted = self.data.get("formatted_context")
        if isinstance(formatted, list):
            return formatted
        if isinstance(formatted, dict) and isinstance(formatted.get("messages"), list):
            return formatted["messages"]
        messages: list[dict[str, str]] = []
        if assistant_peer_id:
            messages.append({"role": "system", "content": f"Assistant peer id: {assistant_peer_id}"})
        if isinstance(formatted, dict) and formatted.get("format") == "markdown" and isinstance(formatted.get("content"), str):
            # Use the server's selected context verbatim, preserving citations and its token budget.
            if formatted["content"]:
                messages.append({"role": "system", "content": formatted["content"]})
            return messages
        summary = self.data.get("summary")
        if summary:
            content = summary.get("content", "") if isinstance(summary, dict) else str(summary)
            messages.append({"role": "system", "content": f"HiveMem summary:\n{content}"})
        representation = self.data.get("representation")
        if representation:
            context = representation.get("context") if isinstance(representation, dict) else str(representation)
            if context:
                messages.append({"role": "system", "content": f"HiveMem peer context:\n{context}"})
        for entry in self.data.get("memories", []) or []:
            # Context entries wrap the memory with its selection details: {"memory": {...}, ...}.
            memory = entry.get("memory") if isinstance(entry, dict) and isinstance(entry.get("memory"), dict) else entry
            content = memory.get("content") if isinstance(memory, dict) else None
            if isinstance(content, str):
                messages.append({"role": "system", "content": f"Memory: {content}"})
        return messages

    def to_anthropic(self, *, assistant_peer_id: str | None = None) -> list[dict[str, str]]:
        formatted = self.data.get("formatted_context")
        if isinstance(formatted, list):
            return formatted
        chunks = [message["content"] for message in self.to_openai(assistant_peer_id=assistant_peer_id)]
        return [{"role": "user", "content": "\n\n".join(chunks)}] if chunks else []

    def raw(self) -> dict[str, Any]:
        return self.data
