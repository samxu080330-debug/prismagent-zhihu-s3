"""Manual CPU helper. JSON Lines over stdio, no inference service or credential."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import urllib.request

for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[key] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
PREFIX = "为这个句子生成表示以用于检索相关文章："
ASSETS = {
    "encoder": ("bge-small-zh-v1.5", "75c43b069aac4d136ba6bc1122f995fedcfd2781",
                "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
                "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc"),
    "reranker": ("bge-reranker-base", "280bcc27a84e0b898c251e06fddb25171bd9b101",
                 "48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c",
                 "dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244"),
}


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def assets(role):
    name, revision, tokenizer, weights = ASSETS[role]
    base = Path(os.getenv("PRISM_RETRIEVAL_CACHE", Path.home() / ".cache" / "prism-retrieval"))
    folder = (base / name / revision).resolve()
    if folder.is_relative_to(Path(__file__).resolve().parents[3]):
        raise ValueError("model_cache_must_be_outside_checkout")
    for remote, expected in (("tokenizer.json", tokenizer), ("onnx/model_quantized.onnx", weights)):
        dest = folder / Path(remote).name
        if not dest.exists():
            if os.getenv("PRISM_RETRIEVAL_OFFLINE") == "1":
                raise FileNotFoundError("missing_cached_asset")
            folder.mkdir(parents=True, exist_ok=True)
            url = f"https://huggingface.co/Xenova/{name}/resolve/{revision}/{remote}"
            # Download into a sibling. No partial/unchecked weight is ever handed to ORT.
            with tempfile.NamedTemporaryFile(dir=folder, delete=False) as output:
                tmp = Path(output.name)
            try:
                with urllib.request.urlopen(url, timeout=120) as r, tmp.open("wb") as out:
                    while chunk := r.read(1024 * 1024):
                        out.write(chunk)
                        if out.tell() > 320 * 1024**2:
                            raise ValueError("unexpected_asset_size")
                if digest(tmp) != expected:
                    raise ValueError("download_sha256_mismatch")
                tmp.replace(dest)
            finally:
                tmp.unlink(missing_ok=True)
        if digest(dest) != expected:
            raise ValueError("cached_asset_sha256_mismatch")
    return folder


def peak_bytes():
    import psutil
    mem = psutil.Process().memory_info()
    if hasattr(mem, "peak_wset"):
        return mem.peak_wset
    import resource
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)


class LocalModel:
    def __init__(self, role, threads):
        import onnxruntime as ort
        from tokenizers import Tokenizer
        folder = assets(role)
        self.rank = role == "reranker"
        self.tok = Tokenizer.from_file(str(folder / "tokenizer.json"))
        self.tok.enable_truncation(max_length=512)
        self.tok.enable_padding(pad_id=1 if self.rank else 0, pad_token="<pad>" if self.rank else "[PAD]")
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.session = ort.InferenceSession(str(folder / "model_quantized.onnx"), options,
                                            providers=["CPUExecutionProvider"])

    def infer(self, texts, query=None):
        import numpy as np
        inputs = [(query, t) for t in texts] if self.rank else texts
        encoded = self.tok.encode_batch(inputs)
        attrs = {"input_ids": "ids", "attention_mask": "attention_mask", "token_type_ids": "type_ids"}
        feed = {k.name: np.asarray([getattr(x, attrs[k.name]) for x in encoded], dtype=np.int64)
                for k in self.session.get_inputs()}
        y = self.session.run(None, feed)[0]
        if not np.isfinite(y).all():
            raise ValueError("non_finite")
        if self.rank:
            return y.reshape(-1)
        cls = y[:, 0, :]
        return (cls / np.linalg.norm(cls, axis=1, keepdims=True)).astype("<f4")


def send(data):
    print(json.dumps(data, ensure_ascii=True, allow_nan=False), flush=True)


def serve(role, threads):
    import numpy as np
    import onnxruntime as ort
    import tokenizers
    model = LocalModel(role, threads)
    send({"ready": ASSETS[role][1], "peak": peak_bytes(), "threads": threads,
          "versions": [sys.version.split()[0], np.__version__, ort.__version__, tokenizers.__version__]})
    for raw in sys.stdin.buffer:
        request = json.loads(raw)
        texts = request["texts"]
        if role == "encoder":
            if request["kind"] == "query":
                texts = [PREFIX + q for q in texts]
            vectors = model.infer(texts)
            value = base64.b64encode(vectors.tobytes()).decode("ascii")
        else:
            value = model.infer(texts, request["query"]).tolist()
        send({"id": request["id"], "value": value, "peak": peak_bytes()})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("role", choices=ASSETS)
    parser.add_argument("--threads", type=int, choices=range(1, 33), default=2)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    if args.verify_only:
        assets(args.role)
        send({"verified": ASSETS[args.role]})
    else:
        serve(args.role, args.threads)
