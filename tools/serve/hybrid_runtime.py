"""CPU scoring for paired, packed match inputs. The first row is blue, the second is red."""

import json
from hashlib import sha256

import numpy as np
import onnxruntime as ort


class HybridRuntime:
    def __init__(self, root):
        manifest = json.loads((root / "onnx.json").read_text())
        self.beta = np.asarray(manifest["coefficients"])
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1

        def session(name):
            body = (root / name).read_bytes()
            if sha256(body).hexdigest() != manifest["files"][name]:
                raise ValueError(f"Hybrid checksum mismatch for {name}")
            return ort.InferenceSession(body, opts, providers=["CPUExecutionProvider"])

        self.net = session("timeline.onnx")
        self.forest = session("trees.onnx")
        self.names = [key.name for key in self.net.get_inputs()]

    def forecasts(self, inputs):
        x = inputs["v5"]
        if x.shape[0] != 2 or (
            "frame_mask" in inputs and not inputs["frame_mask"].all()
        ):
            raise ValueError("Expected one unpadded match in both perspectives")
        neural, *auxiliary = self.net.run(None, inputs)
        risks = None
        if (
            auxiliary
            and len(self.net.get_outputs()) == 2
            and self.net.get_outputs()[1].name == "risks"
        ):
            blue, red = auxiliary[0]
            risks = (blue + red[:, [0, 2, 1, 4, 3, 6, 5, 7]]) / 2
            risks = np.exp(risks - risks.max(axis=1, keepdims=True))
            risks /= risks.sum(axis=1, keepdims=True)
        p = self.forest.run(
            ["probabilities"], {"features": x.reshape(-1, x.shape[-1])}
        )[0][:, 1].astype(float)
        p = np.clip(p, 1e-12, 1 - 1e-12)
        tree = (np.log(p) - np.log1p(-p)).reshape(neural.shape)
        blended = self.beta[0] * neural + self.beta[1] * tree
        return (blended[0] - blended[1]) / 2, risks

    def logits(self, inputs):
        return self.forecasts(inputs)[0]

    def predict(self, inputs):
        return 1 / (1 + np.exp(-self.logits(inputs)))
