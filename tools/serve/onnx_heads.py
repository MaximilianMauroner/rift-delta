"""Portable CPU scoring for fitted kit affinity and timeline features."""

from hashlib import sha256

import numpy as np


def export_head(adapter, label, out):
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    def tensor(name, data):
        return numpy_helper.from_array(np.asarray(data, dtype=np.float64), name)

    def array(name, shape, dtype=TensorProto.DOUBLE):
        return helper.make_tensor_value_info(name, dtype, shape)

    node = helper.make_node
    if label == "world_model":
        weights = adapter.model.timeline_weights
        inputs = [array("contrast", [None, len(weights)])]
        params = [tensor("weights", weights)]
        nodes = [node("MatMul", ["contrast", "weights"], ["logit"]), node("Sigmoid", ["logit"], ["prob"])]
        output = array("prob", [None])
    elif label == "choices":
        encoder = adapter.choice_engine.encoder
        p = encoder.params
        embedding = np.stack([encoder.champion_embedding(c) for c in encoder.champ_ids])
        items = encoder._all_item_embeddings()
        compatibility = encoder.Phi_compat @ p["w_compat_choice"]
        params = [
            tensor("champions", embedding),
            tensor("roles", p["E_role"]),
            tensor("items", items.T),
            tensor("bias", p["b_role_item"] + p["b_item"]),
            tensor("compatibility", compatibility),
        ]
        inputs = [array(k, [None], TensorProto.INT64) for k in ("champ", "role")]
        nodes = [
            node("Gather", [table, index], [name])
            for table, index, name in (
                ("champions", "champ", "c"),
                ("roles", "role", "r"),
                ("bias", "role", "b"),
                ("compatibility", "champ", "k"),
            )
        ]
        nodes += [
            node("Add", ["c", "r"], ["u"]),
            node("MatMul", ["u", "items"], ["scores"]),
            node("Add", ["scores", "b"], ["offset"]),
            node("Add", ["offset", "k"], ["logits"]),
            node("Softmax", ["logits"], ["prob"], axis=1),
        ]
        output = array("prob", [None, len(items)])
    else:
        raise ValueError(label)
    graph = helper.make_graph(nodes, label, inputs, [output], params)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], ir_version=9)
    onnx.checker.check_model(model)
    body = model.SerializeToString()
    digest = sha256(body).hexdigest()
    (out / f"{label}-{digest}.onnx").write_bytes(body)
    return digest


def load_head(root, label, digest):
    import onnxruntime as ort

    if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("Invalid ONNX digest")
    body = (root / f"{label}-{digest}.onnx").read_bytes()
    if sha256(body).hexdigest() != digest:
        raise ValueError(f"ONNX checksum mismatch for {label}")
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    return ort.InferenceSession(body, opts, providers=["CPUExecutionProvider"])
