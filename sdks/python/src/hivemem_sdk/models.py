"""Lightweight type aliases for SDK consumers.

HiveMem's server is the source of truth for full Pydantic schemas. The SDK keeps
runtime dependencies small and exposes JSON-compatible dictionaries for forward
compatibility.
"""

from __future__ import annotations

from typing import Any, Literal, TypeAlias, get_args

JSONDict: TypeAlias = dict[str, Any]
Memory: TypeAlias = JSONDict
Session: TypeAlias = JSONDict
SearchResponse: TypeAlias = JSONDict
QueueStatus: TypeAlias = JSONDict
WebhookEndpoint: TypeAlias = JSONDict
WebhookDelivery: TypeAlias = JSONDict

MemoryType: TypeAlias = Literal["episodic", "semantic", "procedural", "self_knowledge", "developmental"]
"""``self_knowledge`` and ``developmental`` need HiveMem 1.13.0 or later (an older server answers 422)."""
MEMORY_TYPES: tuple[str, ...] = get_args(MemoryType)
REFLECTIVE_MEMORY_TYPES: tuple[str, ...] = ("self_knowledge", "developmental")
"""Types the server never consolidates, reasons over or turns into conflicts to resolve."""
RelationshipType: TypeAlias = Literal[
    "supports", "contradicts", "updates", "duplicates", "causes", "part_of", "derived_from", "about_entity"
]
"""Relationship types. Supersession is the ``supersedes`` field on create, not a relationship."""
