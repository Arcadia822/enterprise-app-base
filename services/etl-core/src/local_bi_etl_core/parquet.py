from __future__ import annotations

import gzip
import json
import math
import struct
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Literal, Mapping, Sequence

PARQUET_MAGIC = b"PAR1"

PhysicalType = Literal["BOOLEAN", "INT32", "INT64", "FLOAT", "DOUBLE", "BYTE_ARRAY"]
CompressionName = Literal["uncompressed", "gzip"]
DEFAULT_PARQUET_COMPRESSION: CompressionName = "gzip"

_TYPE_TO_ID: dict[str, int] = {
    "BOOLEAN": 0,
    "INT32": 1,
    "INT64": 2,
    "FLOAT": 4,
    "DOUBLE": 5,
    "BYTE_ARRAY": 6,
}
_ID_TO_TYPE: dict[int, PhysicalType] = {
    0: "BOOLEAN",
    1: "INT32",
    2: "INT64",
    4: "FLOAT",
    5: "DOUBLE",
    6: "BYTE_ARRAY",
}

_CONVERTED_UTF8 = 0
_CONVERTED_DECIMAL = 5
_REP_REQUIRED = 0
_REP_OPTIONAL = 1
_ENC_PLAIN = 0
_ENC_RLE = 3
_CODEC_TO_ID: dict[str, int] = {"uncompressed": 0, "gzip": 2}
_ID_TO_CODEC: dict[int, str] = {0: "uncompressed", 2: "gzip"}
_PAGE_DATA_PAGE = 0
_PAGE_DATA_PAGE_V2 = 3

_CT_STOP = 0
_CT_BOOL_TRUE = 1
_CT_BOOL_FALSE = 2
_CT_BYTE = 3
_CT_I16 = 4
_CT_I32 = 5
_CT_I64 = 6
_CT_DOUBLE = 7
_CT_BINARY = 8
_CT_LIST = 9
_CT_SET = 10
_CT_MAP = 11
_CT_STRUCT = 12


class ParquetError(ValueError):
    """Raised when encoding, decoding, or verifying Apache Parquet bytes fails."""


@dataclass(frozen=True)
class ParquetColumnSpec:
    name: str
    physical_type: PhysicalType
    nullable: bool = True
    logical_utf8: bool = False
    decimal_precision: int | None = None
    decimal_scale: int | None = None

    def __post_init__(self) -> None:
        if (self.decimal_precision is None) != (self.decimal_scale is None):
            raise ParquetError(
                f"Column {self.name!r}: decimal_precision and decimal_scale must be set together"
            )
        if self.decimal_precision is not None and self.decimal_scale is not None:
            if isinstance(self.decimal_precision, bool) or isinstance(self.decimal_scale, bool):
                raise ParquetError(f"Column {self.name!r}: decimal precision/scale must be integers")
            if self.logical_utf8:
                raise ParquetError(f"Column {self.name!r}: DECIMAL column cannot set logical_utf8=True")
            max_prec = 9 if self.physical_type == "INT32" else (18 if self.physical_type == "INT64" else 0)
            if max_prec == 0:
                raise ParquetError(
                    f"Column {self.name!r}: DECIMAL logical type requires INT32 or INT64 physical_type, got {self.physical_type!r}"
                )
            if not (1 <= self.decimal_precision <= max_prec):
                raise ParquetError(
                    f"Column {self.name!r}: decimal_precision={self.decimal_precision} out of range 1..{max_prec} for {self.physical_type}"
                )
            if not (0 <= self.decimal_scale <= self.decimal_precision):
                raise ParquetError(
                    f"Column {self.name!r}: decimal_scale={self.decimal_scale} must be between 0 and precision={self.decimal_precision}"
                )


@dataclass(frozen=True)
class ParquetMetadata:
    version: int
    num_rows: int
    row_group_count: int
    columns: tuple[ParquetColumnSpec, ...]
    codec: str
    created_by: str


def _zigzag_encode(n: int) -> int:
    return (n << 1) if n >= 0 else ((-n) << 1) - 1


def _zigzag_decode(u: int) -> int:
    return (u >> 1) ^ -(u & 1)


def _encode_varint(u: int) -> bytes:
    if u < 0:
        raise ParquetError(f"Negative varint value: {u}")
    out = bytearray()
    while u >= 0x80:
        out.append((u & 0x7F) | 0x80)
        u >>= 7
    out.append(u)
    return bytes(out)


class _CompactWriter:
    """Minimal Thrift Compact Protocol encoder."""

    def __init__(self) -> None:
        self._buf = bytearray()
        self._last_field_id = 0

    def to_bytes(self) -> bytes:
        return bytes(self._buf)

    def _write_field_header(self, field_id: int, type_id: int) -> None:
        delta = field_id - self._last_field_id
        if 0 < delta <= 15:
            self._buf.append((delta << 4) | type_id)
        else:
            self._buf.append(type_id)
            self._buf.extend(_encode_varint(_zigzag_encode(field_id)))
        self._last_field_id = field_id

    def write_stop(self) -> None:
        self._buf.append(_CT_STOP)

    def write_i32(self, field_id: int, value: int) -> None:
        self._write_field_header(field_id, _CT_I32)
        self._buf.extend(_encode_varint(_zigzag_encode(int(value))))

    def write_i64(self, field_id: int, value: int) -> None:
        self._write_field_header(field_id, _CT_I64)
        self._buf.extend(_encode_varint(_zigzag_encode(int(value))))

    def write_binary(self, field_id: int, data: bytes) -> None:
        self._write_field_header(field_id, _CT_BINARY)
        self._buf.extend(_encode_varint(len(data)))
        self._buf.extend(data)

    def write_string(self, field_id: int, text: str) -> None:
        self.write_binary(field_id, text.encode("utf-8"))

    def write_struct_bytes(self, field_id: int, encoded_struct: bytes) -> None:
        self._write_field_header(field_id, _CT_STRUCT)
        self._buf.extend(encoded_struct)

    def write_list_header(self, field_id: int, elem_type_id: int, count: int) -> None:
        self._write_field_header(field_id, _CT_LIST)
        if count < 15:
            self._buf.append((count << 4) | elem_type_id)
        else:
            self._buf.append(0xF0 | elem_type_id)
            self._buf.extend(_encode_varint(count))

    def write_raw_i32_item(self, value: int) -> None:
        self._buf.extend(_encode_varint(_zigzag_encode(int(value))))

    def write_raw_string_item(self, text: str) -> None:
        raw = text.encode("utf-8")
        self._buf.extend(_encode_varint(len(raw)))
        self._buf.extend(raw)

    def write_raw_bytes(self, data: bytes) -> None:
        self._buf.extend(data)


class _CompactReader:
    """Minimal Thrift Compact Protocol decoder."""

    def __init__(self, data: bytes, pos: int = 0) -> None:
        self._data = memoryview(data)
        self.pos = pos

    def _read_u8(self) -> int:
        if self.pos >= len(self._data):
            raise ParquetError("Unexpected EOF in Thrift compact stream")
        val = self._data[self.pos]
        self.pos += 1
        return val

    def _read_bytes(self, length: int) -> bytes:
        if length < 0 or self.pos + length > len(self._data):
            raise ParquetError("Unexpected EOF reading Thrift binary field")
        out = bytes(self._data[self.pos : self.pos + length])
        self.pos += length
        return out

    def read_varint(self) -> int:
        result = 0
        shift = 0
        while True:
            byte = self._read_u8()
            result |= (byte & 0x7F) << shift
            if (byte & 0x80) == 0:
                return result
            shift += 7
            if shift > 70:
                raise ParquetError("Varint overflow in Thrift stream")

    def read_zigzag(self) -> int:
        return _zigzag_decode(self.read_varint())

    def read_binary(self) -> bytes:
        length = self.read_varint()
        return self._read_bytes(length)

    def read_string(self) -> str:
        try:
            return self.read_binary().decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ParquetError(f"Invalid UTF-8 string in Thrift metadata: {exc}") from exc

    def read_list_header(self) -> tuple[int, int]:
        head = self._read_u8()
        size = (head >> 4) & 0x0F
        elem_type = head & 0x0F
        if size == 15:
            size = self.read_varint()
        return elem_type, size

    def read_field_header(self, last_field_id: int) -> tuple[int, int] | None:
        byte = self._read_u8()
        if byte == _CT_STOP:
            return None
        type_id = byte & 0x0F
        delta = (byte >> 4) & 0x0F
        field_id = (last_field_id + delta) if delta != 0 else self.read_zigzag()
        return field_id, type_id

    def skip_value(self, type_id: int) -> None:
        if type_id in (_CT_BOOL_TRUE, _CT_BOOL_FALSE):
            return
        if type_id == _CT_BYTE:
            self._read_u8()
        elif type_id in (_CT_I16, _CT_I32, _CT_I64):
            self.read_varint()
        elif type_id == _CT_DOUBLE:
            self._read_bytes(8)
        elif type_id == _CT_BINARY:
            self.read_binary()
        elif type_id in (_CT_LIST, _CT_SET):
            elem_type, count = self.read_list_header()
            for _ in range(count):
                self.skip_value(elem_type)
        elif type_id == _CT_MAP:
            count = self.read_varint()
            if count > 0:
                kv_byte = self._read_u8()
                key_type = (kv_byte >> 4) & 0x0F
                val_type = kv_byte & 0x0F
                for _ in range(count):
                    self.skip_value(key_type)
                    self.skip_value(val_type)
        elif type_id == _CT_STRUCT:
            last_id = 0
            while True:
                hdr = self.read_field_header(last_id)
                if hdr is None:
                    break
                fid, ftype = hdr
                last_id = fid
                self.skip_value(ftype)
        else:
            raise ParquetError(f"Unsupported Thrift compact type id: {type_id}")


def _encode_schema_element(
    *,
    name: str,
    physical_type: PhysicalType | None = None,
    repetition_type: int | None = None,
    num_children: int | None = None,
    converted_type: int | None = None,
    scale: int | None = None,
    precision: int | None = None,
) -> bytes:
    w = _CompactWriter()
    if physical_type is not None:
        w.write_i32(1, _TYPE_TO_ID[physical_type])
    if repetition_type is not None:
        w.write_i32(3, repetition_type)
    w.write_string(4, name)
    if num_children is not None:
        w.write_i32(5, num_children)
    if converted_type is not None:
        w.write_i32(6, converted_type)
    if scale is not None:
        w.write_i32(7, scale)
    if precision is not None:
        w.write_i32(8, precision)
    w.write_stop()
    return w.to_bytes()


def _encode_data_page_header(num_values: int) -> bytes:
    w = _CompactWriter()
    w.write_i32(1, num_values)
    w.write_i32(2, _ENC_PLAIN)
    w.write_i32(3, _ENC_RLE)
    w.write_i32(4, _ENC_RLE)
    w.write_stop()
    return w.to_bytes()


def _encode_page_header(
    *,
    num_values: int,
    uncompressed_size: int,
    compressed_size: int,
) -> bytes:
    w = _CompactWriter()
    w.write_i32(1, _PAGE_DATA_PAGE)
    w.write_i32(2, uncompressed_size)
    w.write_i32(3, compressed_size)
    w.write_struct_bytes(5, _encode_data_page_header(num_values))
    w.write_stop()
    return w.to_bytes()


def _encode_column_metadata(
    *,
    col: ParquetColumnSpec,
    codec_id: int,
    num_values: int,
    total_uncompressed_size: int,
    total_compressed_size: int,
    data_page_offset: int,
) -> bytes:
    w = _CompactWriter()
    w.write_i32(1, _TYPE_TO_ID[col.physical_type])
    w.write_list_header(2, _CT_I32, 2)
    w.write_raw_i32_item(_ENC_PLAIN)
    w.write_raw_i32_item(_ENC_RLE)
    w.write_list_header(3, _CT_BINARY, 1)
    w.write_raw_string_item(col.name)
    w.write_i32(4, codec_id)
    w.write_i64(5, num_values)
    w.write_i64(6, total_uncompressed_size)
    w.write_i64(7, total_compressed_size)
    w.write_i64(9, data_page_offset)
    w.write_stop()
    return w.to_bytes()


def _encode_column_chunk(*, file_offset: int, meta_bytes: bytes) -> bytes:
    w = _CompactWriter()
    w.write_i64(2, file_offset)
    w.write_struct_bytes(3, meta_bytes)
    w.write_stop()
    return w.to_bytes()


def _encode_row_group(*, chunks: Sequence[bytes], total_byte_size: int, num_rows: int) -> bytes:
    w = _CompactWriter()
    w.write_list_header(1, _CT_STRUCT, len(chunks))
    for chunk in chunks:
        w.write_raw_bytes(chunk)
    w.write_i64(2, total_byte_size)
    w.write_i64(3, num_rows)
    w.write_stop()
    return w.to_bytes()


def _encode_file_metadata(
    *,
    schema_elements: Sequence[bytes],
    num_rows: int,
    row_groups: Sequence[bytes],
    created_by: str,
) -> bytes:
    w = _CompactWriter()
    w.write_i32(1, 1)
    w.write_list_header(2, _CT_STRUCT, len(schema_elements))
    for elem in schema_elements:
        w.write_raw_bytes(elem)
    w.write_i64(3, num_rows)
    w.write_list_header(4, _CT_STRUCT, len(row_groups))
    for rg in row_groups:
        w.write_raw_bytes(rg)
    w.write_string(6, created_by)
    w.write_stop()
    return w.to_bytes()


def _encode_rle_hybrid(values: Sequence[int], bit_width: int) -> bytes:
    """Encode non-negative integers using Parquet RLE/Bit-Packed Hybrid stream."""
    if not values or bit_width == 0:
        return b""
    byte_width = max(1, (bit_width + 7) // 8)
    out = bytearray()
    i = 0
    n = len(values)
    while i < n:
        val = values[i]
        run_end = i + 1
        while run_end < n and values[run_end] == val:
            run_end += 1
        run_len = run_end - i
        out.extend(_encode_varint(run_len << 1))
        out.extend(int(val).to_bytes(byte_width, "little"))
        i = run_end
    return bytes(out)


def _decode_rle_hybrid(stream: bytes, num_values: int, bit_width: int) -> list[int]:
    """Decode Parquet RLE/Bit-Packed Hybrid stream into num_values integers."""
    if num_values == 0:
        return []
    if bit_width == 0:
        return [0] * num_values
    out: list[int] = []
    pos = 0
    view = memoryview(stream)
    byte_width = max(1, (bit_width + 7) // 8)
    mask = (1 << bit_width) - 1

    while len(out) < num_values:
        if pos >= len(view):
            raise ParquetError("Truncated RLE/Bit-Packed stream")
        header = 0
        shift = 0
        while True:
            if pos >= len(view):
                raise ParquetError("Truncated RLE header varint")
            b = view[pos]
            pos += 1
            header |= (b & 0x7F) << shift
            if (b & 0x80) == 0:
                break
            shift += 7
            if shift > 63:
                raise ParquetError("RLE header varint overflow")

        if (header & 1) == 0:
            count = header >> 1
            if count <= 0:
                raise ParquetError(f"Invalid RLE run count: {count}")
            if pos + byte_width > len(view):
                raise ParquetError("Truncated RLE run value")
            val = int.from_bytes(view[pos : pos + byte_width], "little") & mask
            pos += byte_width
            take = min(count, num_values - len(out))
            out.extend([val] * take)
        else:
            groups = header >> 1
            if groups <= 0:
                raise ParquetError(f"Invalid bit-packed run groups: {groups}")
            total_bits = groups * 8 * bit_width
            packed_bytes = (total_bits + 7) // 8
            if pos + packed_bytes > len(view):
                raise ParquetError("Truncated bit-packed run")
            chunk = view[pos : pos + packed_bytes]
            pos += packed_bytes
            bit_cursor = 0
            for _ in range(groups * 8):
                if len(out) >= num_values:
                    break
                val = 0
                for bit_idx in range(bit_width):
                    byte_idx = bit_cursor >> 3
                    in_byte = bit_cursor & 7
                    if (chunk[byte_idx] >> in_byte) & 1:
                        val |= 1 << bit_idx
                    bit_cursor += 1
                out.append(val)

    return out


def _decimal_to_unscaled_int(col: ParquetColumnSpec, value: Any) -> int:
    assert col.decimal_precision is not None and col.decimal_scale is not None
    if isinstance(value, bool):
        raise ParquetError(f"Boolean value cannot be encoded as DECIMAL in column {col.name!r}")
    if isinstance(value, Decimal):
        dec = value
    elif isinstance(value, int):
        dec = Decimal(value)
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise ParquetError(f"Non-finite float value ({value!r}) cannot be encoded as DECIMAL in column {col.name!r}")
        dec = Decimal(str(value))
    elif isinstance(value, str):
        try:
            dec = Decimal(value.strip())
        except InvalidOperation as exc:
            raise ParquetError(f"Invalid DECIMAL string {value!r} in column {col.name!r}") from exc
    else:
        raise ParquetError(f"Unsupported DECIMAL value {value!r} in column {col.name!r}")

    if not dec.is_finite():
        raise ParquetError(f"Non-finite DECIMAL value ({value!r}) cannot be encoded in column {col.name!r}")

    quant = Decimal(1).scaleb(-col.decimal_scale)
    quantized = dec.quantize(quant, rounding=ROUND_HALF_UP)
    unscaled = int((quantized * (Decimal(10) ** col.decimal_scale)).to_integral_exact())
    limit = 10 ** col.decimal_precision
    if abs(unscaled) >= limit:
        raise ParquetError(
            f"DECIMAL value {value!r} exceeds precision={col.decimal_precision}, scale={col.decimal_scale} in column {col.name!r}"
        )
    return unscaled


def _encode_plain_values(col: ParquetColumnSpec, values: Sequence[Any]) -> bytes:
    ptype = col.physical_type
    if ptype == "BOOLEAN":
        byte_len = (len(values) + 7) // 8
        buf = bytearray(byte_len)
        for idx, v in enumerate(values):
            if bool(v):
                buf[idx >> 3] |= 1 << (idx & 7)
        return bytes(buf)

    if ptype == "INT32":
        buf = bytearray()
        for v in values:
            if col.decimal_precision is not None:
                iv = _decimal_to_unscaled_int(col, v)
            else:
                if isinstance(v, bool):
                    raise ParquetError(f"Boolean value cannot be encoded as INT32 in column {col.name!r}")
                iv = int(v)
            if iv < -(1 << 31) or iv > (1 << 31) - 1:
                raise ParquetError(f"INT32 out of range in column {col.name!r}: {iv}")
            buf.extend(struct.pack("<i", iv))
        return bytes(buf)

    if ptype == "INT64":
        buf = bytearray()
        for v in values:
            if col.decimal_precision is not None:
                iv = _decimal_to_unscaled_int(col, v)
            else:
                if isinstance(v, bool):
                    raise ParquetError(f"Boolean value cannot be encoded as INT64 in column {col.name!r}")
                iv = int(v)
            if iv < -(1 << 63) or iv > (1 << 63) - 1:
                raise ParquetError(f"INT64 out of range in column {col.name!r}: {iv}")
            buf.extend(struct.pack("<q", iv))
        return bytes(buf)

    if ptype == "FLOAT":
        buf = bytearray()
        for v in values:
            if isinstance(v, bool):
                raise ParquetError(f"Boolean value cannot be encoded as FLOAT in column {col.name!r}")
            if isinstance(v, Decimal) and not v.is_finite():
                raise ParquetError(f"Non-finite Decimal ({v!r}) cannot be encoded as FLOAT in column {col.name!r}")
            fv = float(v)
            if not math.isfinite(fv):
                raise ParquetError(f"Non-finite float ({v!r}) cannot be encoded as FLOAT in column {col.name!r}")
            buf.extend(struct.pack("<f", fv))
        return bytes(buf)

    if ptype == "DOUBLE":
        buf = bytearray()
        for v in values:
            if isinstance(v, bool):
                raise ParquetError(f"Boolean value cannot be encoded as DOUBLE in column {col.name!r}")
            if isinstance(v, Decimal) and not v.is_finite():
                raise ParquetError(f"Non-finite Decimal ({v!r}) cannot be encoded as DOUBLE in column {col.name!r}")
            fv = float(v)
            if not math.isfinite(fv):
                raise ParquetError(f"Non-finite float ({v!r}) cannot be encoded as DOUBLE in column {col.name!r}")
            buf.extend(struct.pack("<d", fv))
        return bytes(buf)

    if ptype == "BYTE_ARRAY":
        buf = bytearray()
        for v in values:
            if col.logical_utf8:
                if isinstance(v, str):
                    raw = v.encode("utf-8")
                elif isinstance(v, (bytes, bytearray)):
                    raw = bytes(v)
                else:
                    raw = json.dumps(v, ensure_ascii=False).encode("utf-8")
            else:
                if isinstance(v, (bytes, bytearray)):
                    raw = bytes(v)
                elif isinstance(v, str):
                    raw = v.encode("utf-8")
                else:
                    raw = json.dumps(v, ensure_ascii=False).encode("utf-8")
            buf.extend(struct.pack("<I", len(raw)))
            buf.extend(raw)
        return bytes(buf)

    raise ParquetError(f"Unsupported physical type: {ptype}")


def _decode_plain_values(
    col: ParquetColumnSpec,
    payload: memoryview,
    pos: int,
    count: int,
) -> tuple[list[Any], int]:
    ptype = col.physical_type
    if ptype == "BOOLEAN":
        byte_len = (count + 7) // 8
        if pos + byte_len > len(payload):
            raise ParquetError(f"Truncated BOOLEAN payload in column {col.name!r}")
        chunk = payload[pos : pos + byte_len]
        out = [bool((chunk[i >> 3] >> (i & 7)) & 1) for i in range(count)]
        return out, pos + byte_len

    if ptype == "INT32":
        need = count * 4
        if pos + need > len(payload):
            raise ParquetError(f"Truncated INT32 payload in column {col.name!r}")
        raw_vals = [struct.unpack_from("<i", payload, pos + i * 4)[0] for i in range(count)]
        if col.decimal_precision is not None and col.decimal_scale is not None:
            out = [Decimal(iv).scaleb(-col.decimal_scale) for iv in raw_vals]
            return out, pos + need
        return raw_vals, pos + need

    if ptype == "INT64":
        need = count * 8
        if pos + need > len(payload):
            raise ParquetError(f"Truncated INT64 payload in column {col.name!r}")
        raw_vals = [struct.unpack_from("<q", payload, pos + i * 8)[0] for i in range(count)]
        if col.decimal_precision is not None and col.decimal_scale is not None:
            out = [Decimal(iv).scaleb(-col.decimal_scale) for iv in raw_vals]
            return out, pos + need
        return raw_vals, pos + need

    if ptype == "FLOAT":
        need = count * 4
        if pos + need > len(payload):
            raise ParquetError(f"Truncated FLOAT payload in column {col.name!r}")
        out = [struct.unpack_from("<f", payload, pos + i * 4)[0] for i in range(count)]
        return out, pos + need

    if ptype == "DOUBLE":
        need = count * 8
        if pos + need > len(payload):
            raise ParquetError(f"Truncated DOUBLE payload in column {col.name!r}")
        out = [struct.unpack_from("<d", payload, pos + i * 8)[0] for i in range(count)]
        return out, pos + need

    if ptype == "BYTE_ARRAY":
        out = []
        cur = pos
        for _ in range(count):
            if cur + 4 > len(payload):
                raise ParquetError(f"Truncated BYTE_ARRAY length in column {col.name!r}")
            length = struct.unpack_from("<I", payload, cur)[0]
            cur += 4
            if cur + length > len(payload):
                raise ParquetError(f"Truncated BYTE_ARRAY bytes in column {col.name!r}")
            raw = bytes(payload[cur : cur + length])
            cur += length
            if col.logical_utf8:
                try:
                    out.append(raw.decode("utf-8"))
                except UnicodeDecodeError as exc:
                    raise ParquetError(f"Invalid UTF-8 in column {col.name!r}: {exc}") from exc
            else:
                out.append(raw)
        return out, cur

    raise ParquetError(f"Unsupported physical type: {ptype}")


def _infer_decimal_column_spec(name: str, non_null: Sequence[Any]) -> ParquetColumnSpec | None:
    max_scale = 0
    decimals: list[Decimal] = []
    for v in non_null:
        dec = v if isinstance(v, Decimal) else Decimal(v)
        if not dec.is_finite():
            raise ParquetError(f"Non-finite Decimal value ({v!r}) in column {name!r}")
        decimals.append(dec)
        exp = dec.as_tuple().exponent
        if isinstance(exp, int) and exp < 0:
            max_scale = max(max_scale, -exp)
    if max_scale > 18:
        return None
    scale = max_scale
    scale_factor = Decimal(10) ** scale
    limit = 10 ** 18
    for dec in decimals:
        unscaled = int((dec * scale_factor).to_integral_exact())
        if abs(unscaled) >= limit:
            return None
    return ParquetColumnSpec(
        name=name,
        physical_type="INT64",
        nullable=True,
        logical_utf8=False,
        decimal_precision=18,
        decimal_scale=scale,
    )


def infer_parquet_schema(
    rows: Sequence[Mapping[str, Any]],
    *,
    columns: Sequence[str] | None = None,
    reference_schema: Sequence[ParquetColumnSpec] | None = None,
) -> tuple[ParquetColumnSpec, ...]:
    """Infer deterministic Apache Parquet column specs from row mappings."""
    ref_by_name = {col.name: col for col in (reference_schema or ())}
    if columns is not None:
        col_names = [str(c) for c in columns]
    else:
        seen: dict[str, None] = {}
        for row in rows:
            for key in row.keys():
                seen.setdefault(str(key), None)
        col_names = list(seen.keys())

    specs: list[ParquetColumnSpec] = []
    for name in col_names:
        non_null = [row[name] for row in rows if name in row and row[name] is not None]
        if not non_null:
            ref_col = ref_by_name.get(name)
            if ref_col is not None:
                specs.append(ref_col)
            else:
                specs.append(ParquetColumnSpec(name=name, physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True))
            continue

        # Check bool BEFORE int because isinstance(True, int) is True in Python.
        if all(isinstance(v, bool) for v in non_null):
            specs.append(ParquetColumnSpec(name=name, physical_type="BOOLEAN", nullable=True, logical_utf8=False))
        elif all(isinstance(v, int) and not isinstance(v, bool) for v in non_null):
            if all(-(1 << 63) <= v <= (1 << 63) - 1 for v in non_null):
                specs.append(ParquetColumnSpec(name=name, physical_type="INT64", nullable=True, logical_utf8=False))
            else:
                specs.append(ParquetColumnSpec(name=name, physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True))
        elif any(isinstance(v, Decimal) for v in non_null) and all(
            (isinstance(v, (Decimal, int)) and not isinstance(v, bool)) for v in non_null
        ):
            dec_spec = _infer_decimal_column_spec(name, non_null)
            if dec_spec is not None:
                specs.append(dec_spec)
            else:
                specs.append(ParquetColumnSpec(name=name, physical_type="DOUBLE", nullable=True, logical_utf8=False))
        elif all((isinstance(v, (int, float, Decimal)) and not isinstance(v, bool)) for v in non_null):
            for v in non_null:
                if isinstance(v, Decimal) and not v.is_finite():
                    raise ParquetError(f"Non-finite Decimal value ({v!r}) in column {name!r}")
                if not math.isfinite(float(v)):
                    raise ParquetError(f"Non-finite float value ({v!r}) in column {name!r}")
            specs.append(ParquetColumnSpec(name=name, physical_type="DOUBLE", nullable=True, logical_utf8=False))
        elif all(isinstance(v, (bytes, bytearray)) for v in non_null):
            specs.append(ParquetColumnSpec(name=name, physical_type="BYTE_ARRAY", nullable=True, logical_utf8=False))
        else:
            specs.append(ParquetColumnSpec(name=name, physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True))

    return tuple(specs)


def merge_parquet_schema_with_rows(
    schema: Sequence[ParquetColumnSpec],
    rows: Sequence[Mapping[str, Any]],
    *,
    reference_schema: Sequence[ParquetColumnSpec] | None = None,
) -> tuple[ParquetColumnSpec, ...]:
    """Preserve explicit ParquetColumnSpec types while appending inferred specs for any extra row keys."""
    declared = tuple(schema)
    declared_names = {col.name for col in declared}
    extra_names: list[str] = []
    seen_extra: set[str] = set()
    for row in rows:
        for raw_key in row.keys():
            key = str(raw_key)
            if key not in declared_names and key not in seen_extra:
                seen_extra.add(key)
                extra_names.append(key)
    if not extra_names:
        return declared
    return declared + infer_parquet_schema(rows, columns=extra_names, reference_schema=reference_schema)


def encode_parquet_table(
    rows: Sequence[Mapping[str, Any]],
    *,
    schema: Sequence[ParquetColumnSpec] | None = None,
    compression: CompressionName = DEFAULT_PARQUET_COMPRESSION,
    created_by: str = "local-bi-etl-core",
    allow_empty_schema: bool = True,
) -> bytes:
    """Encode tabular row mappings into a compliant Apache Parquet 1.0 binary file."""
    if compression not in _CODEC_TO_ID:
        raise ParquetError(f"Unsupported Parquet compression codec: {compression!r}")
    codec_id = _CODEC_TO_ID[compression]

    resolved_schema = tuple(schema) if schema is not None else infer_parquet_schema(rows)
    if not allow_empty_schema and len(resolved_schema) == 0:
        raise ParquetError("Parquet schema cannot be empty (num_children=0)")
    seen_names: set[str] = set()
    for col in resolved_schema:
        if not col.name:
            raise ParquetError("Column name cannot be empty")
        if col.name in seen_names:
            raise ParquetError(f"Duplicate Parquet column name: {col.name!r}")
        seen_names.add(col.name)

    schema_elements: list[bytes] = [
        _encode_schema_element(name="schema", num_children=len(resolved_schema))
    ]
    for col in resolved_schema:
        converted_type: int | None = None
        if col.decimal_precision is not None:
            converted_type = _CONVERTED_DECIMAL
        elif col.physical_type == "BYTE_ARRAY" and col.logical_utf8:
            converted_type = _CONVERTED_UTF8
        schema_elements.append(
            _encode_schema_element(
                name=col.name,
                physical_type=col.physical_type,
                repetition_type=_REP_OPTIONAL if col.nullable else _REP_REQUIRED,
                converted_type=converted_type,
                scale=col.decimal_scale,
                precision=col.decimal_precision,
            )
        )

    out = bytearray(PARQUET_MAGIC)
    num_rows = len(rows)
    row_groups: list[bytes] = []

    if num_rows > 0 and len(resolved_schema) > 0:
        chunks: list[bytes] = []
        rg_total_uncompressed = 0
        for col in resolved_schema:
            def_levels: list[int] = []
            non_null_values: list[Any] = []
            for row in rows:
                val = row.get(col.name)
                if val is None:
                    if not col.nullable:
                        raise ParquetError(f"Null value in REQUIRED column {col.name!r}")
                    def_levels.append(0)
                else:
                    def_levels.append(1)
                    non_null_values.append(val)

            page_payload = bytearray()
            if col.nullable:
                rle_stream = _encode_rle_hybrid(def_levels, 1)
                page_payload.extend(struct.pack("<I", len(rle_stream)))
                page_payload.extend(rle_stream)
            page_payload.extend(_encode_plain_values(col, non_null_values))

            raw_page_bytes = bytes(page_payload)
            comp_page_bytes = (
                gzip.compress(raw_page_bytes, mtime=0) if compression == "gzip" else raw_page_bytes
            )

            page_header_bytes = _encode_page_header(
                num_values=num_rows,
                uncompressed_size=len(raw_page_bytes),
                compressed_size=len(comp_page_bytes),
            )

            data_page_offset = len(out)
            out.extend(page_header_bytes)
            out.extend(comp_page_bytes)

            total_uncompressed = len(page_header_bytes) + len(raw_page_bytes)
            total_compressed = len(page_header_bytes) + len(comp_page_bytes)
            rg_total_uncompressed += total_uncompressed

            col_meta = _encode_column_metadata(
                col=col,
                codec_id=codec_id,
                num_values=num_rows,
                total_uncompressed_size=total_uncompressed,
                total_compressed_size=total_compressed,
                data_page_offset=data_page_offset,
            )
            chunks.append(_encode_column_chunk(file_offset=data_page_offset, meta_bytes=col_meta))

        row_groups.append(
            _encode_row_group(
                chunks=chunks,
                total_byte_size=rg_total_uncompressed,
                num_rows=num_rows,
            )
        )

    file_meta_bytes = _encode_file_metadata(
        schema_elements=schema_elements,
        num_rows=num_rows,
        row_groups=row_groups,
        created_by=created_by,
    )
    out.extend(file_meta_bytes)
    out.extend(struct.pack("<I", len(file_meta_bytes)))
    out.extend(PARQUET_MAGIC)
    return bytes(out)


@dataclass(frozen=True)
class _ParsedSchemaElement:
    name: str
    physical_type: PhysicalType | None
    repetition_type: int | None
    num_children: int | None
    converted_type: int | None
    scale: int | None = None
    precision: int | None = None


@dataclass(frozen=True)
class _ParsedColumnChunk:
    path_in_schema: tuple[str, ...]
    physical_type: PhysicalType
    codec: str
    num_values: int
    total_compressed_size: int
    data_page_offset: int
    file_offset: int


@dataclass(frozen=True)
class _ParsedRowGroup:
    num_rows: int
    columns: tuple[_ParsedColumnChunk, ...]


@dataclass(frozen=True)
class _ParsedFileMeta:
    version: int
    num_rows: int
    schema: tuple[ParquetColumnSpec, ...]
    row_groups: tuple[_ParsedRowGroup, ...]
    codec: str
    created_by: str


def _parse_schema_element(reader: _CompactReader) -> _ParsedSchemaElement:
    name = ""
    physical_type: PhysicalType | None = None
    repetition_type: int | None = None
    num_children: int | None = None
    converted_type: int | None = None
    scale: int | None = None
    precision: int | None = None
    last_id = 0
    while True:
        hdr = reader.read_field_header(last_id)
        if hdr is None:
            break
        fid, ftype = hdr
        last_id = fid
        if fid == 1 and ftype == _CT_I32:
            tid = reader.read_zigzag()
            if tid not in _ID_TO_TYPE:
                raise ParquetError(f"Unsupported Parquet physical type id: {tid}")
            physical_type = _ID_TO_TYPE[tid]
        elif fid == 3 and ftype == _CT_I32:
            repetition_type = reader.read_zigzag()
        elif fid == 4 and ftype == _CT_BINARY:
            name = reader.read_string()
        elif fid == 5 and ftype == _CT_I32:
            num_children = reader.read_zigzag()
        elif fid == 6 and ftype == _CT_I32:
            converted_type = reader.read_zigzag()
        elif fid == 7 and ftype == _CT_I32:
            scale = reader.read_zigzag()
        elif fid == 8 and ftype == _CT_I32:
            precision = reader.read_zigzag()
        else:
            reader.skip_value(ftype)
    return _ParsedSchemaElement(
        name=name,
        physical_type=physical_type,
        repetition_type=repetition_type,
        num_children=num_children,
        converted_type=converted_type,
        scale=scale,
        precision=precision,
    )


def _parse_column_metadata(reader: _CompactReader) -> _ParsedColumnChunk:
    physical_type: PhysicalType | None = None
    path_in_schema: list[str] = []
    codec = "uncompressed"
    num_values = 0
    total_compressed_size = 0
    data_page_offset = -1
    last_id = 0
    while True:
        hdr = reader.read_field_header(last_id)
        if hdr is None:
            break
        fid, ftype = hdr
        last_id = fid
        if fid == 1 and ftype == _CT_I32:
            tid = reader.read_zigzag()
            if tid not in _ID_TO_TYPE:
                raise ParquetError(f"Unsupported column physical type id: {tid}")
            physical_type = _ID_TO_TYPE[tid]
        elif fid == 3 and ftype == _CT_LIST:
            elem_type, count = reader.read_list_header()
            if elem_type != _CT_BINARY:
                raise ParquetError("Invalid path_in_schema element type")
            path_in_schema = [reader.read_string() for _ in range(count)]
        elif fid == 4 and ftype == _CT_I32:
            cid = reader.read_zigzag()
            if cid not in _ID_TO_CODEC:
                raise ParquetError(f"Unsupported Parquet codec id: {cid}")
            codec = _ID_TO_CODEC[cid]
        elif fid == 5 and ftype == _CT_I64:
            num_values = reader.read_zigzag()
        elif fid == 7 and ftype == _CT_I64:
            total_compressed_size = reader.read_zigzag()
        elif fid == 9 and ftype == _CT_I64:
            data_page_offset = reader.read_zigzag()
        else:
            reader.skip_value(ftype)

    if physical_type is None or data_page_offset < 0:
        raise ParquetError("Malformed ColumnMetaData in Parquet footer")
    return _ParsedColumnChunk(
        path_in_schema=tuple(path_in_schema),
        physical_type=physical_type,
        codec=codec,
        num_values=num_values,
        total_compressed_size=total_compressed_size,
        data_page_offset=data_page_offset,
        file_offset=data_page_offset,
    )


def _parse_column_chunk(reader: _CompactReader) -> _ParsedColumnChunk:
    file_offset = 0
    meta: _ParsedColumnChunk | None = None
    last_id = 0
    while True:
        hdr = reader.read_field_header(last_id)
        if hdr is None:
            break
        fid, ftype = hdr
        last_id = fid
        if fid == 2 and ftype == _CT_I64:
            file_offset = reader.read_zigzag()
        elif fid == 3 and ftype == _CT_STRUCT:
            meta = _parse_column_metadata(reader)
        else:
            reader.skip_value(ftype)
    if meta is None:
        raise ParquetError("Missing ColumnMetaData in ColumnChunk")
    return _ParsedColumnChunk(
        path_in_schema=meta.path_in_schema,
        physical_type=meta.physical_type,
        codec=meta.codec,
        num_values=meta.num_values,
        total_compressed_size=meta.total_compressed_size,
        data_page_offset=meta.data_page_offset,
        file_offset=file_offset,
    )


def _parse_row_group(reader: _CompactReader) -> _ParsedRowGroup:
    chunks: list[_ParsedColumnChunk] = []
    num_rows = 0
    last_id = 0
    while True:
        hdr = reader.read_field_header(last_id)
        if hdr is None:
            break
        fid, ftype = hdr
        last_id = fid
        if fid == 1 and ftype == _CT_LIST:
            elem_type, count = reader.read_list_header()
            if elem_type != _CT_STRUCT:
                raise ParquetError("Invalid ColumnChunk list element type")
            chunks = [_parse_column_chunk(reader) for _ in range(count)]
        elif fid == 3 and ftype == _CT_I64:
            num_rows = reader.read_zigzag()
        else:
            reader.skip_value(ftype)
    return _ParsedRowGroup(num_rows=num_rows, columns=tuple(chunks))


def _parse_footer(data: bytes) -> tuple[_ParsedFileMeta, int]:
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise ParquetError("Parquet payload must be bytes-like")
    if len(data) < 12:
        raise ParquetError("Parquet file too small (< 12 bytes)")
    if data[:4] != PARQUET_MAGIC or data[-4:] != PARQUET_MAGIC:
        raise ParquetError("Invalid PAR1 magic header or trailer")

    footer_len = struct.unpack_from("<I", data, len(data) - 8)[0]
    footer_start = len(data) - 8 - footer_len
    if footer_len <= 0 or footer_start < 4:
        raise ParquetError(f"Invalid Parquet footer length: {footer_len}")

    reader = _CompactReader(bytes(data[footer_start : len(data) - 8]))
    version = 0
    raw_schema: list[_ParsedSchemaElement] = []
    num_rows = -1
    row_groups: list[_ParsedRowGroup] = []
    created_by = ""

    last_id = 0
    while True:
        hdr = reader.read_field_header(last_id)
        if hdr is None:
            break
        fid, ftype = hdr
        last_id = fid
        if fid == 1 and ftype == _CT_I32:
            version = reader.read_zigzag()
        elif fid == 2 and ftype == _CT_LIST:
            elem_type, count = reader.read_list_header()
            if elem_type != _CT_STRUCT:
                raise ParquetError("Invalid SchemaElement list element type")
            raw_schema = [_parse_schema_element(reader) for _ in range(count)]
        elif fid == 3 and ftype == _CT_I64:
            num_rows = reader.read_zigzag()
        elif fid == 4 and ftype == _CT_LIST:
            elem_type, count = reader.read_list_header()
            if elem_type != _CT_STRUCT:
                raise ParquetError("Invalid RowGroup list element type")
            row_groups = [_parse_row_group(reader) for _ in range(count)]
        elif fid == 6 and ftype == _CT_BINARY:
            created_by = reader.read_string()
        else:
            reader.skip_value(ftype)

    if reader.pos != len(reader._data):
        raise ParquetError("Trailing unread bytes in Parquet FileMetaData")
    if version != 1:
        raise ParquetError(f"Unsupported Parquet format version: {version}")
    if num_rows < 0 or not raw_schema:
        raise ParquetError("Malformed Parquet FileMetaData (missing num_rows or schema)")

    root = raw_schema[0]
    expected_children = root.num_children if root.num_children is not None else len(raw_schema) - 1
    if expected_children != len(raw_schema) - 1:
        raise ParquetError("Flat schema element count does not match root num_children")

    cols: list[ParquetColumnSpec] = []
    for elem in raw_schema[1:]:
        if elem.physical_type is None:
            raise ParquetError(f"Nested schema groups are not supported: {elem.name!r}")
        is_decimal = elem.converted_type == _CONVERTED_DECIMAL
        cols.append(
            ParquetColumnSpec(
                name=elem.name,
                physical_type=elem.physical_type,
                nullable=(elem.repetition_type != _REP_REQUIRED),
                logical_utf8=(elem.converted_type == _CONVERTED_UTF8),
                decimal_precision=elem.precision if is_decimal else None,
                decimal_scale=(elem.scale if elem.scale is not None else 0) if is_decimal else None,
            )
        )

    codec = "uncompressed"
    for rg in row_groups:
        for ch in rg.columns:
            codec = ch.codec
            break
        break

    return (
        _ParsedFileMeta(
            version=version,
            num_rows=num_rows,
            schema=tuple(cols),
            row_groups=tuple(row_groups),
            codec=codec,
            created_by=created_by,
        ),
        footer_start,
    )


@dataclass(frozen=True)
class _ParsedPageHeader:
    page_type: int
    uncompressed_size: int
    compressed_size: int
    num_values: int
    encoding: int
    def_encoding: int


def _parse_data_page_header(reader: _CompactReader) -> tuple[int, int, int]:
    num_values = -1
    encoding = _ENC_PLAIN
    def_encoding = _ENC_RLE
    last_id = 0
    while True:
        hdr = reader.read_field_header(last_id)
        if hdr is None:
            break
        fid, ftype = hdr
        last_id = fid
        if fid == 1 and ftype == _CT_I32:
            num_values = reader.read_zigzag()
        elif fid == 2 and ftype == _CT_I32:
            encoding = reader.read_zigzag()
        elif fid == 3 and ftype == _CT_I32:
            def_encoding = reader.read_zigzag()
        else:
            reader.skip_value(ftype)
    if num_values < 0:
        raise ParquetError("Missing num_values in DataPageHeader")
    return num_values, encoding, def_encoding


def _parse_page_header(reader: _CompactReader) -> _ParsedPageHeader:
    page_type = -1
    uncompressed_size = -1
    compressed_size = -1
    num_values = 0
    encoding = _ENC_PLAIN
    def_encoding = _ENC_RLE
    last_id = 0
    while True:
        hdr = reader.read_field_header(last_id)
        if hdr is None:
            break
        fid, ftype = hdr
        last_id = fid
        if fid == 1 and ftype == _CT_I32:
            page_type = reader.read_zigzag()
        elif fid == 2 and ftype == _CT_I32:
            uncompressed_size = reader.read_zigzag()
        elif fid == 3 and ftype == _CT_I32:
            compressed_size = reader.read_zigzag()
        elif fid == 5 and ftype == _CT_STRUCT:
            num_values, encoding, def_encoding = _parse_data_page_header(reader)
        else:
            reader.skip_value(ftype)

    if page_type != _PAGE_DATA_PAGE:
        raise ParquetError(f"Unsupported Parquet page type: {page_type}")
    if uncompressed_size < 0 or compressed_size < 0:
        raise ParquetError("Malformed PageHeader sizes")
    return _ParsedPageHeader(
        page_type=page_type,
        uncompressed_size=uncompressed_size,
        compressed_size=compressed_size,
        num_values=num_values,
        encoding=encoding,
        def_encoding=def_encoding,
    )


def inspect_parquet_metadata(data: bytes) -> ParquetMetadata:
    """Parse and return Parquet FileMetaData without decoding row payloads."""
    meta, _ = _parse_footer(data)
    return ParquetMetadata(
        version=meta.version,
        num_rows=meta.num_rows,
        row_group_count=len(meta.row_groups),
        columns=meta.schema,
        codec=meta.codec,
        created_by=meta.created_by,
    )


def _decode_column_chunk_values(
    data: bytes,
    footer_start: int,
    col_spec: ParquetColumnSpec,
    chunk: _ParsedColumnChunk,
) -> list[Any]:
    if chunk.data_page_offset < 4 or chunk.data_page_offset >= footer_start:
        raise ParquetError(f"Invalid data_page_offset for column {col_spec.name!r}")

    pos = chunk.data_page_offset
    values: list[Any] = []
    while len(values) < chunk.num_values:
        reader = _CompactReader(data, pos)
        ph = _parse_page_header(reader)
        if ph.num_values <= 0:
            raise ParquetError(f"Invalid DataPage num_values ({ph.num_values}) in column {col_spec.name!r}")
        pos = reader.pos
        if pos + ph.compressed_size > footer_start:
            raise ParquetError(f"Truncated page payload in column {col_spec.name!r}")
        comp_payload = data[pos : pos + ph.compressed_size]
        pos += ph.compressed_size

        if chunk.codec == "uncompressed":
            raw_payload = comp_payload
        elif chunk.codec == "gzip":
            try:
                raw_payload = gzip.decompress(comp_payload)
            except OSError as exc:
                raise ParquetError(f"Corrupt gzip page in column {col_spec.name!r}: {exc}") from exc
        else:
            raise ParquetError(f"Unsupported codec: {chunk.codec!r}")

        if len(raw_payload) != ph.uncompressed_size:
            raise ParquetError(
                f"Decompressed page size mismatch in column {col_spec.name!r}: "
                f"expected {ph.uncompressed_size}, got {len(raw_payload)}"
            )

        payload_view = memoryview(raw_payload)
        p_pos = 0
        if col_spec.nullable:
            if p_pos + 4 > len(payload_view):
                raise ParquetError(f"Missing definition level length in column {col_spec.name!r}")
            def_len = struct.unpack_from("<I", payload_view, p_pos)[0]
            p_pos += 4
            if p_pos + def_len > len(payload_view):
                raise ParquetError(f"Truncated definition levels in column {col_spec.name!r}")
            def_levels = _decode_rle_hybrid(
                bytes(payload_view[p_pos : p_pos + def_len]),
                ph.num_values,
                1,
            )
            p_pos += def_len
        else:
            def_levels = [1] * ph.num_values

        if any(d not in (0, 1) for d in def_levels):
            raise ParquetError(
                f"Definition level out of bounds (expected 0 or 1) in column {col_spec.name!r}"
            )
        non_null_count = sum(1 for d in def_levels if d == 1)
        if ph.encoding != _ENC_PLAIN:
            raise ParquetError(f"Unsupported value encoding {ph.encoding} in column {col_spec.name!r}")
        decoded_vals, next_p_pos = _decode_plain_values(
            col_spec,
            payload_view,
            p_pos,
            non_null_count,
        )
        if next_p_pos != len(payload_view):
            raise ParquetError(f"Trailing bytes in page payload for column {col_spec.name!r}")

        val_iter = iter(decoded_vals)
        for d in def_levels:
            values.append(next(val_iter) if d == 1 else None)

    if len(values) != chunk.num_values:
        raise ParquetError(
            f"Column {col_spec.name!r} decoded {len(values)} values, expected {chunk.num_values}"
        )
    return values


def decode_parquet_table(data: bytes) -> list[dict[str, Any]]:
    """Decode an Apache Parquet 1.0 payload into row dictionaries."""
    meta, footer_start = _parse_footer(data)
    if meta.num_rows == 0:
        return []
    if not meta.row_groups:
        raise ParquetError("Parquet file reports num_rows > 0 but contains no row groups")

    rows: list[dict[str, Any]] = []
    col_by_name = {c.name: c for c in meta.schema}
    for rg in meta.row_groups:
        if len(rg.columns) != len(meta.schema):
            raise ParquetError("RowGroup column count does not match schema")
        col_values: dict[str, list[Any]] = {}
        for idx, chunk in enumerate(rg.columns):
            col_spec = meta.schema[idx]
            if chunk.path_in_schema and chunk.path_in_schema[0] in col_by_name:
                col_spec = col_by_name[chunk.path_in_schema[0]]
            if chunk.num_values != rg.num_rows:
                raise ParquetError(f"Column {col_spec.name!r} num_values != RowGroup num_rows")
            col_values[col_spec.name] = _decode_column_chunk_values(
                data,
                footer_start,
                col_spec,
                chunk,
            )
        for r_idx in range(rg.num_rows):
            rows.append({col.name: col_values[col.name][r_idx] for col in meta.schema})

    if len(rows) != meta.num_rows:
        raise ParquetError(f"RowGroup sum {len(rows)} != FileMetaData num_rows {meta.num_rows}")
    return rows


def verify_parquet_bytes(
    data: bytes,
    *,
    expected_rows: int | None = None,
    require_non_empty_schema: bool = False,
) -> ParquetMetadata:
    """Verify PAR1 framing, Thrift footer, and every DataPage payload of Parquet bytes."""
    meta, footer_start = _parse_footer(data)
    if require_non_empty_schema and not meta.schema:
        raise ParquetError("Parquet file contains empty schema (num_children=0)")
    if meta.num_rows > 0:
        if not meta.schema:
            raise ParquetError("Parquet file reports num_rows > 0 but contains empty schema")
        if not meta.row_groups:
            raise ParquetError("Parquet file reports num_rows > 0 but contains no row groups")
    elif meta.row_groups:
        raise ParquetError("Parquet file reports num_rows == 0 but contains non-empty row_groups")
    total_rg_rows = 0
    for rg in meta.row_groups:
        total_rg_rows += rg.num_rows
        if len(rg.columns) != len(meta.schema):
            raise ParquetError("RowGroup column count mismatch")
        for idx, chunk in enumerate(rg.columns):
            col_spec = meta.schema[idx]
            vals = _decode_column_chunk_values(data, footer_start, col_spec, chunk)
            if len(vals) != rg.num_rows:
                raise ParquetError(f"Column {col_spec.name!r} row count mismatch")
    if meta.num_rows > 0 and total_rg_rows != meta.num_rows:
        raise ParquetError(f"RowGroup row total {total_rg_rows} != FileMetaData {meta.num_rows}")
    if expected_rows is not None and meta.num_rows != expected_rows:
        raise ParquetError(f"Parquet row count mismatch: expected {expected_rows}, got {meta.num_rows}")
    return ParquetMetadata(
        version=meta.version,
        num_rows=meta.num_rows,
        row_group_count=len(meta.row_groups),
        columns=meta.schema,
        codec=meta.codec,
        created_by=meta.created_by,
    )
