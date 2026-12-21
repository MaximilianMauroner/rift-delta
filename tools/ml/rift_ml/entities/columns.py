"""Bounded-memory C1 examples for repeated chronological and cold-start fits."""

from itertools import islice

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import torch

from rift_ml.contracts.soloq_schema import ROLES
from rift_ml.lake.ddragon import CHAMPION_KIT_FEATURE_NAMES

_SCHEMA = pa.schema(
    {
        "end_ms": pa.int64(),
        "champion": pa.int32(),
        "patch": pa.string(),
        "role": pa.string(),
        "profile": pa.list_(pa.float32(), 10),
        **{key: pa.list_(pa.int32()) for key in ("items", "runes", "shards", "spells")},
    }
)


class Examples:
    """Raw IDs stay raw until the vocabulary for this training window is known."""

    def __init__(self, table):
        if not table.schema.equals(_SCHEMA):
            raise ValueError("Unexpected C1 columns")
        self.table = table

    @staticmethod
    def columns(**columns):
        if set(columns) != set(_SCHEMA.names):
            raise ValueError("Unexpected C1 columns")
        return pa.Table.from_pydict(columns, schema=_SCHEMA)

    @classmethod
    def concat(cls, blocks):
        return cls(pa.concat_tables(blocks) if blocks else pa.Table.from_batches([], _SCHEMA))

    @classmethod
    def collect(cls, rows):
        rows = iter(rows)
        parts = []
        while batch := list(islice(rows, 8192)):
            if any("blue_win" in row for row in batch):
                raise ValueError("Outcome passed to C1")
            parts.append(pa.RecordBatch.from_pylist(batch, schema=_SCHEMA))
        return cls(pa.Table.from_batches(parts, schema=_SCHEMA))

    def __len__(self):
        return len(self.table)

    def through(self, cutoff):
        return Examples(
            self.table.filter(pc.less_equal(self.table["end_ms"], int(cutoff)))
        )

    def partition(self, hidden):
        mask = pc.is_in(self.table["champion"], value_set=pa.array(hidden, pa.int32()))
        return Examples(self.table.filter(pc.invert(mask))), Examples(
            self.table.filter(mask)
        )

    def patches(self):
        return set(pc.unique(self.table["patch"]).to_pylist())

    def training_data(self, catalog, keys):
        data = dict(
            catalog, training_end_ms=np.array(pc.max(self.table["end_ms"]).as_py())
        )
        for key in keys:
            ids = pc.unique(pc.list_flatten(self.table[key])).to_pylist()
            data[key + "_ids"] = np.array(sorted({0, *(v for v in ids if v)}))
        return data

    def pack(self, data, choices):
        def index(values, ids, missing):
            ix = pc.index_in(values, value_set=pa.array(ids, type=values.type))
            return (
                pc.fill_null(ix, missing)
                .to_numpy(zero_copy_only=False)
                .astype(np.int64)
            )

        table = self.table
        p = index(table["patch"], data["patches"].tolist(), -1)
        c = index(table["champion"], data["champions_ids"], -1)
        if (p < 0).any() or (c < 0).any():
            raise ValueError("Unknown patch or champion")
        role = index(table["role"], ROLES, 5)
        profile = pc.list_flatten(table["profile"]).to_numpy().reshape(len(self), 10)
        attack = data["champions_raw"][
            p, c, CHAMPION_KIT_FEATURE_NAMES.index("attack_range")
        ]
        target = np.column_stack((profile, (attack / 600).astype(np.float32)))
        available = data["items_raw"].any(-1)

        def targets(key):
            # Compact after filtering. Preserve the order and multiplicity of
            # each example's valid choices, including previously unseen IDs.
            col = table[key].combine_chunks()
            rows = pc.list_parent_indices(col).to_numpy()
            vals = index(col.flatten(), data[key + "_ids"], 0)
            valid = vals > 0
            if key == "items":
                valid &= available[p[rows], vals]
            rows = rows[valid]
            counts = np.bincount(rows, minlength=len(self))
            slots = np.arange(len(rows)) - (np.cumsum(counts) - counts)[rows]
            output = np.full((len(self), counts.max(initial=1)), -1, dtype=np.int64)
            output[rows, slots] = vals[valid]
            return torch.from_numpy(output)

        return {
            "p": torch.from_numpy(p),
            "c": torch.from_numpy(c),
            "role": torch.from_numpy(role),
            "target": torch.from_numpy(target),
            "choices": {key: targets(key) for key in choices},
        }
