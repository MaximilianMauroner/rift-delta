"""Export both hybrid branches and verify CPU predictions against the original models."""

import argparse
import json
import sys
import time
from hashlib import sha256
from pathlib import Path

import lightgbm as lgb
import numpy as np
import onnxmltools
import torch
from batches import collate
from corpus import load_corpus, load_history
from hybrid import both_sides
from model import load_model
from onnxmltools.convert.common.data_types import FloatTensorType

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from tools.serve.hybrid_runtime import HybridRuntime


class PortableTimeline(torch.nn.Module):
    def __init__(self, model, names):
        super().__init__()
        self.model = model
        self.names = names

    def forward(self, *values):
        return self.model(dict(zip(self.names, values)))


def rms_norm(graph, x, shape, weight, eps):
    square = graph.op("Mul", x, x)
    axis = graph.op("Constant", value_t=torch.tensor([-1]))
    mean = graph.op("ReduceMean", square, axis, keepdims_i=1)
    epsilon = graph.op("Constant", value_t=torch.tensor(torch.finfo(torch.float32).eps))
    return graph.op("Mul", weight, graph.op("Div", x, graph.op("Sqrt", graph.op("Add", mean, epsilon))))


def export(model, batch, out):
    torch.onnx.register_custom_op_symbolic("aten::rms_norm", rms_norm, 18)
    names = [name for name in batch if name != "win"]
    axes = {name: {0: "matches"} for name in names}
    for key in ("minute", "players", "items", "frame_mask", "frame_ms", "v5", "team", "soul"):
        axes[key][1] = "frames"
    for key in ("events", "event_mask"):
        axes[key][1] = "events_count"
    axes["logits"] = {0: "matches", 1: "frames"}
    torch.onnx.export(
        PortableTimeline(model, names).eval(),
        tuple(batch[k] for k in names),
        out,
        input_names=names,
        output_names=["logits"],
        dynamic_axes=axes,
        opset_version=18,
        dynamo=False,
    )


@torch.no_grad()
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--packed", type=Path, required=True)
    parser.add_argument("--run", type=Path, required=True)
    args = parser.parse_args()
    root = args.run
    c = load_corpus(args.packed)
    load_history(root / "history.npz", c)
    model = load_model(root, "cpu").eval()
    trees = lgb.Booster(model_file=str(root / "trees.txt"))
    neural, tree = root / "timeline.onnx", root / "trees.onnx"
    export(model, both_sides(collate(c, np.arange(2))), neural)
    converted = onnxmltools.convert_lightgbm(
        trees, initial_types=[("features", FloatTensorType([None, c.v5.shape[1]]))], target_opset=15, zipmap=False
    )
    converted.graph.output[0].type.tensor_type.shape.dim[0].dim_param = "rows"
    tree.write_bytes(converted.SerializeToString())
    report = json.loads((root / "evaluation.json").read_text())
    beta = np.array(report["coefficients"])
    result = {
        "coefficients": beta.tolist(),
        "files": {f.name: sha256(f.read_bytes()).hexdigest() for f in (neural, tree)},
    }
    (root / "onnx.json").write_text(json.dumps(result, indent=2))
    runtime = HybridRuntime(root)
    timings, errors = [], []
    for index in np.linspace(0, len(c.match_id) - 1, min(50, len(c.match_id)), dtype=int):
        batch = both_sides(collate(c, np.array([index])))
        inputs = {key: batch[key].numpy() for key in runtime.names}
        x = inputs["v5"].reshape(-1, c.v5.shape[1])
        start = time.perf_counter()
        pred = runtime.predict(inputs)
        timings.append(1000 * (time.perf_counter() - start))
        original = beta[0] * model(batch).numpy() + beta[1] * trees.predict(x, raw_score=True).reshape(2, -1)
        expected = 1 / (1 + np.exp((original[1] - original[0]) / 2))
        errors.append(float(np.max(abs(expected - pred))))
        np.testing.assert_allclose(runtime.net.run(None, inputs)[0], model(batch).numpy(), atol=2e-5)
        np.testing.assert_allclose(pred, expected, atol=2e-5)
    result.update(matches=len(errors), maxError=max(errors), p95Ms=float(np.percentile(timings, 95)))
    (root / "onnx.json").write_text(json.dumps(result, indent=2))
    print(result)


if __name__ == "__main__":
    main()
