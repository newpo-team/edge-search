"""Builds the synthetic job corpus into segments on Modal CPU containers, one slice per container, in parallel.

    ES_BENCH_URL=https://<bench worker>/store ES_STORE_TOKEN=… \
      modal run bench/segments/modal_build.py --index jobs10m --total 10000000 --slices 10

The app name comes from ES_BENCH_APP (default es-bench-segments). Writes the segment metadata of every slice to
bench/.local/segments/<index>.metas.json for `es-segments attach`. Stop / delete the app afterwards.
"""
import json
import os
import pathlib

import modal

HERE = pathlib.Path(__file__).parent
APP = os.environ.get("ES_BENCH_APP", "es-bench-segments")

image = (
    modal.Image.debian_slim()
    .apt_install("curl", "ca-certificates")
    .run_commands("curl -fsSL https://deb.nodesource.com/setup_22.x | bash -", "apt-get install -y nodejs")
    .add_local_file(HERE / ".dist" / "build.mjs", "/app/build.mjs")
)
app = modal.App(APP, image=image)


@app.function(cpu=2.0, memory=8192, timeout=3 * 3600, max_containers=16, ephemeral_disk=64 * 1024)
def build_slice(url: str, token: str, index: str, seed: int, start: int, count: int, segment_docs: int) -> list:
    import subprocess

    env = {**os.environ, "ES_STORE_TOKEN": token}
    cmd = ["node", "--max-old-space-size=6500", "/app/build.mjs", "--url", url, "--index", index, "--seed", str(seed),
           "--start", str(start), "--count", str(count), "--segment-docs", str(segment_docs), "--out", "/tmp/metas.json"]
    subprocess.run(cmd, check=True, env=env)
    return json.loads(pathlib.Path("/tmp/metas.json").read_text())


@app.local_entrypoint()
def main(index: str, total: int, slices: int, seed: int = 1, segment_docs: int = 0):
    url = os.environ["ES_BENCH_URL"]
    token = os.environ["ES_STORE_TOKEN"]
    per = total // slices
    args = [(url, token, index, seed, k * per, per if k < slices - 1 else total - k * per, segment_docs or per)
            for k in range(slices)]
    metas = []
    for part in build_slice.starmap(args):
        metas.extend(part)
    metas.sort(key=lambda m: m["stampMin"])
    out = HERE.parent / ".local" / "segments"
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{index}.metas.json").write_text(json.dumps(metas))
    print(f"{len(metas)} segments, {sum(m['docs'] for m in metas)} docs → {out / (index + '.metas.json')}")
