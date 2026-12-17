from __future__ import annotations

from typing import Any


def build_search_doc(values: list[Any]) -> str:
    """Build a normalized lowercase multi-token search document string."""
    parts: list[str] = []
    seen: set[str] = set()
    for val in values:
        if val is None:
            continue
        if isinstance(val, list):
            for item in val:
                if isinstance(item, dict):
                    token = str(item.get("name") or item.get("id") or "").strip()
                else:
                    token = str(item).strip()
                if token and token.lower() not in seen:
                    seen.add(token.lower())
                    parts.append(token)
            continue
        text = str(val).strip()
        if not text:
            continue
        lowered = text.lower()
        if lowered not in seen:
            seen.add(lowered)
            parts.append(text)
    return " | ".join(parts)
