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

    def predict(self, inputs):
        x = inputs["v5"]
        if x.shape[0] != 2 or not inputs["frame_mask"].all():
            raise ValueError("Expected one unpadded match in both perspectives")
        neural = self.net.run(None, inputs)[0]
        p = self.forest.run(["probabilities"], {"features": x.reshape(-1, x.shape[-1])})[0][:, 1].astype(float)
        p = np.clip(p, 1e-12, 1 - 1e-12)
        tree = (np.log(p) - np.log1p(-p)).reshape(neural.shape)
        blended = self.beta[0] * neural + self.beta[1] * tree
        return 1 / (1 + np.exp((blended[1] - blended[0]) / 2))
