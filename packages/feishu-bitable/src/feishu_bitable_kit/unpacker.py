from __future__ import annotations

import datetime as dt
import math
from dataclasses import dataclass
from typing import Any

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))


@dataclass(frozen=True)
class ParsedDateResult:
    iso_date: str | None
    warning: str | None = None


class MixedDateParser:
    """Parse millisecond timestamps, ISO-8601 strings, and slash/dash text dates."""

    @staticmethod
    def parse(raw: Any) -> ParsedDateResult:
        if raw is None or raw == "":
            return ParsedDateResult(iso_date=None)

        if isinstance(raw, bool):
            return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{raw!r}")

        if isinstance(raw, (int, float)):
            val = float(raw)
            if not math.isfinite(val):
                return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{raw!r}")
            seconds = val / 1000.0 if abs(val) > 1e11 else val
            try:
                parsed = dt.datetime.fromtimestamp(seconds, tz=TZ_UTC8).date()
            except (OverflowError, OSError, ValueError):
                return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{raw!r}")
            return ParsedDateResult(iso_date=parsed.isoformat())

        text = str(raw).strip()
        if not text:
            return ParsedDateResult(iso_date=None)

        for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M"):
            try:
                return ParsedDateResult(iso_date=dt.datetime.strptime(text, fmt).date().isoformat())
            except ValueError:
                continue

        try:
            iso_candidate = f"{text[:-1]}+00:00" if text.endswith(("Z", "z")) else text
            parsed_dt = dt.datetime.fromisoformat(iso_candidate)
            if parsed_dt.tzinfo is not None:
                parsed_dt = parsed_dt.astimezone(TZ_UTC8)
            return ParsedDateResult(iso_date=parsed_dt.date().isoformat())
        except ValueError:
            return ParsedDateResult(iso_date=None, warning=f"unparseable_date:{text}")


class FieldUnpacker:
    """Normalize values across all 11 supported Feishu Bitable field types."""

    SUPPORTED_TYPES = {1, 2, 3, 4, 5, 7, 11, 17, 18, 19, 20}

    @classmethod
    def unpack(cls, field_type: int, raw: Any) -> Any:
        if raw is None:
            return None

        if field_type == 1:
            if isinstance(raw, list):
                return "".join(str(seg.get("text", "")) if isinstance(seg, dict) else str(seg) for seg in raw)
            return str(raw)

        if field_type == 2:
            if isinstance(raw, (int, float)):
                return float(raw)
            try:
                return float(str(raw).replace(",", ""))
            except ValueError:
                return None

        if field_type == 3:
            if isinstance(raw, list):
                return str(raw[0]) if raw else None
            return str(raw)

        if field_type == 4:
            if isinstance(raw, list):
                return [str(x) for x in raw if str(x)]
            return [str(raw)] if str(raw) else []

        if field_type == 5:
            return MixedDateParser.parse(raw).iso_date

        if field_type == 7:
            return bool(raw)

        if field_type == 11:
            if not isinstance(raw, list):
                return []
            return [
                {
                    "id": str(item.get("id") or item.get("open_id") or ""),
                    "name": str(item.get("name") or item.get("en_name") or ""),
                }
                for item in raw
                if isinstance(item, dict) and (item.get("id") or item.get("open_id"))
            ]

        if field_type == 17:
            if not isinstance(raw, list):
                return []
            return [
                {
                    "name": str(item.get("name") or ""),
                    "size": int(item.get("size") or 0),
                    "file_token": str(item.get("file_token") or ""),
                }
                for item in raw
                if isinstance(item, dict)
            ]

        if field_type == 18:
            if isinstance(raw, dict):
                return list(raw.get("link_record_ids") or [])
            if isinstance(raw, list):
                out: list[str] = []
                for item in raw:
                    if isinstance(item, dict) and "record_ids" in item:
                        out.extend(str(rid) for rid in item["record_ids"])
                    else:
                        out.append(str(item))
                return out
            return [str(raw)]

        if field_type in (19, 20):
            if isinstance(raw, dict) and "value" in raw:
                inner = raw["value"]
                if isinstance(inner, list) and len(inner) == 1:
                    return inner[0]
                return inner
            if isinstance(raw, list) and len(raw) == 1 and isinstance(raw[0], dict) and "text" in raw[0]:
                return raw[0]["text"]
            return raw

        raise ValueError(f"Unsupported Feishu Bitable field type: {field_type}")
