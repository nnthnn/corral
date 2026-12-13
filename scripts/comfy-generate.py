#!/usr/bin/env python3
"""Queue Z-Image Turbo generations on a ComfyUI server and download the results.

usage: comfy-generate.py OUTDIR SEED:PROMPT_FILE [SEED:PROMPT_FILE ...]

Builds a Z-Image Turbo workflow (UNET z_image_turbo_bf16, Qwen3-4B text
encoder, ae VAE) and saves each result as OUTDIR/<prompt-file>_s<seed>.png.
Point COMFY at the server (default http://127.0.0.1:8188); W/H/STEPS override
the 1536x928, 9-step defaults. Used for src-tauri/dmg/scene.png.
"""
import json, sys, time, urllib.request, urllib.parse, uuid, os

BASE = os.environ.get("COMFY", "http://127.0.0.1:8188")
W, H = int(os.environ.get("W", 1536)), int(os.environ.get("H", 928))
STEPS = int(os.environ.get("STEPS", 9))


def post(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=30))


def get(path):
    return urllib.request.urlopen(BASE + path, timeout=60).read()


def workflow(prompt, seed):
    return {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "z_image_turbo_bf16.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_3_4b_fp8_mixed.safetensors", "type": "lumina2", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "ae.safetensors"}},
        "4": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["1", 0], "shift": 3.0}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "6": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["5", 0]}},
        "7": {"class_type": "EmptySD3LatentImage", "inputs": {"width": W, "height": H, "batch_size": 1}},
        "8": {"class_type": "KSampler", "inputs": {
            "model": ["4", 0], "positive": ["5", 0], "negative": ["6", 0], "latent_image": ["7", 0],
            "seed": seed, "steps": STEPS, "cfg": 1.0, "sampler_name": "res_multistep",
            "scheduler": "simple", "denoise": 1.0}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"images": ["9", 0], "filename_prefix": "corral_dmg"}},
    }


def main():
    outdir = sys.argv[1]
    os.makedirs(outdir, exist_ok=True)
    client = str(uuid.uuid4())
    jobs = []
    for spec in sys.argv[2:]:
        seed, pfile = spec.split(":", 1)
        prompt = open(pfile).read().strip()
        r = post("/prompt", {"prompt": workflow(prompt, int(seed)), "client_id": client})
        name = f"{os.path.splitext(os.path.basename(pfile))[0]}_s{seed}.png"
        jobs.append((r["prompt_id"], name))
        print("queued", name, r["prompt_id"], flush=True)
    pending = dict(jobs)
    deadline = time.time() + 900
    while pending and time.time() < deadline:
        for pid in list(pending):
            hist = json.loads(get(f"/history/{pid}"))
            if pid not in hist:
                continue
            entry = hist[pid]
            status = entry.get("status", {})
            if status.get("status_str") == "error":
                print("ERROR", pending.pop(pid), json.dumps(status.get("messages"))[:800])
                continue
            saved = False
            for node in entry.get("outputs", {}).values():
                for img in node.get("images", []):
                    q = urllib.parse.urlencode({k: img[k] for k in ("filename", "subfolder", "type")})
                    path = os.path.join(outdir, pending[pid])
                    open(path, "wb").write(get(f"/view?{q}"))
                    print("saved", path, flush=True)
                    saved = True
            # A history entry with no error but no images is not a success:
            # keep the job pending so it's reported below instead of being
            # dropped as if it had produced a file.
            if saved:
                pending.pop(pid)
        time.sleep(2)
    if pending:
        print("timed out:", list(pending.values()))
        sys.exit(1)


if __name__ == "__main__":
    main()
