"""Local multilingual E5 encoder for Agentify's private history indexes.

The caller starts this process without network access. Its input has no paths,
only a list of text numbers and strings. Output records hold the text number,
two UTF-16 offsets and a normalized 384-component little-endian float vector.
"""

import hashlib
import io
import json
import struct
import sys
from collections.abc import Iterator
from itertools import islice
from pathlib import Path
from typing import NamedTuple

import mlx.core as mx
from tokenizers import Tokenizer

MODEL_DIR = Path.home() / ".cache" / "agentify-desktop" / "multilingual-e5-small"
# intfloat/multilingual-e5-small, revision 614241f622f53c4eeff9890bdc4f31cfecc418b3
WEIGHTS = "1a55775f53449dac10a2bcbc312469fac40b96d53198c407081a831f81c98477"
TOKENIZER = "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"


def verified_bytes(name: str, digest: str) -> bytes:
    source = MODEL_DIR / name
    if source.resolve() != source or not source.is_file():
        raise ValueError("model unavailable")
    data = source.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("model changed")
    return data


class Passage(NamedTuple):
    number: int
    start: int
    end: int
    ids: list[int]


def passages(tokenizer: Tokenizer, number: int, text: str, query: bool) -> Iterator[Passage]:
    # The model card specifies a retrieval prefix even for non-English inputs.
    prefix = [0, *tokenizer.encode("query:" if query else "passage:", add_special_tokens=False).ids]
    encoded = tokenizer.encode(text, add_special_tokens=False)
    ids, offsets = encoded.ids, encoded.offsets
    if not ids:
        if query:
            raise ValueError("empty query")
        return
    capacity = 512 - len(prefix) - 1
    if query and len(ids) > capacity:
        raise ValueError("long query")
    # A full model window can cover several topics. Use half for passages
    # and overlap adjacent windows so phrases at a cut still appear together.
    width = capacity if query else capacity // 2
    first = 0
    utf16 = [0]
    for char in text:
        utf16.append(utf16[-1] + (2 if ord(char) > 0xFFFF else 1))
    while first < len(ids):
        last = min(len(ids), first + width)
        start = offsets[first][0] if first else 0
        end = offsets[last - 1][1] if last < len(ids) else len(text)
        yield Passage(number, utf16[start], utf16[end], [*prefix, *ids[first:last], 2])
        if last == len(ids):
            break
        first = last - width // 4


def encode(rows: list[Passage], weights: dict[str, mx.array]) -> mx.array:
    """BERT inference for the pinned checkpoint, using MLX 0.33.0."""
    def norm(x: mx.array, name: str) -> mx.array:
        return mx.fast.layer_norm(x, weights[name + ".weight"], weights[name + ".bias"], 1e-12)

    def linear(x: mx.array, name: str) -> mx.array:
        return mx.addmm(weights[name + ".bias"], x, weights[name + ".weight"].T)

    batch = len(rows)
    length = max(len(p.ids) for p in rows)
    ids = mx.array([p.ids + [1] * (length - len(p.ids)) for p in rows])
    mask = mx.arange(length)[None, :] < mx.array([len(p.ids) for p in rows])[:, None]
    x = norm(
        weights["embeddings.word_embeddings.weight"][ids]
        + weights["embeddings.token_type_embeddings.weight"][0]
        + weights["embeddings.position_embeddings.weight"][:length],
        "embeddings.LayerNorm",
    )
    for layer in range(12):
        base = f"encoder.layer.{layer}."
        q, k, v = (
            linear(x, base + "attention.self." + field).reshape(batch, length, 12, 32).transpose(0, 2, 1, 3)
            for field in ("query", "key", "value")
        )
        heads = mx.fast.scaled_dot_product_attention(q, k, v, mask=mask[:, None, None, :], scale=32**-0.5)
        joined = heads.transpose(0, 2, 1, 3).reshape(batch, length, 384)
        x = norm(x + linear(joined, base + "attention.output.dense"), base + "attention.output.LayerNorm")
        h = linear(x, base + "intermediate.dense")
        h = h * 0.5 * (1 + mx.erf(h * 2**-0.5))
        x = norm(x + linear(h, base + "output.dense"), base + "output.LayerNorm")
    pooled = (x.astype(mx.float32) * mask[..., None]).sum(axis=1)
    return pooled / mx.linalg.norm(pooled, axis=1, keepdims=True)


def main() -> None:
    query = sys.argv[1] == "query"
    tokenizer = Tokenizer.from_str(verified_bytes("tokenizer.json", TOKENIZER).decode())
    tokenizer.no_padding()
    tokenizer.no_truncation()
    pairs = json.load(sys.stdin.buffer)
    stream = (p for number, text in pairs for p in passages(tokenizer, number, text, query))
    weights = mx.load(io.BytesIO(verified_bytes("model.safetensors", WEIGHTS)), format="safetensors")
    weights = {key: value.astype(mx.float16) for key, value in weights.items()}
    mx.eval(weights)
    while rows := list(islice(stream, 16)):
        vectors = encode(rows, weights)
        mx.eval(vectors)
        raw = memoryview(vectors).cast("B")
        for i, passage in enumerate(rows):
            sys.stdout.buffer.write(struct.pack("<III", passage.number, passage.start, passage.end))
            sys.stdout.buffer.write(raw[i * 1536 : (i + 1) * 1536])


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(2 if str(error) in {"empty query", "long query"} else 1)
    except Exception:
        # Exceptions from the tokenizer can contain parts of the input.
        sys.exit(1)
