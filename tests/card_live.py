"""Opt-in stateless model-card probes against a dedicated MindCluster gateway."""

import argparse
import hashlib
import io
import json
import os
import re
import time
import urllib.request
import uuid
import wave
from pathlib import Path


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


class Probe:
    def __init__(self, url, key):
        self.url = url.rstrip("/")
        self.headers = {
            "Authorization": "Bearer " + key.strip(),
            "X-MindCluster-User": uuid.uuid4().hex,
        }

    def post(self, path, data, content_type="application/json"):
        body = json.dumps(data).encode() if isinstance(data, dict) else data
        request = urllib.request.Request(
            self.url + path, body, {**self.headers, "Content-Type": content_type}
        )
        with urllib.request.urlopen(request, timeout=180) as response:
            if path == "/v1/audio/speech":
                return response.read()
            return json.load(response)

    def text(self, model, prompt, expected):
        outputs = {}
        for route in ("chat/completions", "responses"):
            start = time.monotonic()
            args = {"model": model, "temperature": 0}
            if route == "responses":
                result = self.post(
                    "/v1/responses",
                    dict(args, input=prompt, store=False, max_output_tokens=256),
                )
                check(result["status"] == "completed", "Incomplete Responses result")
                text = "".join(
                    part["text"]
                    for item in result["output"]
                    if item["type"] == "message"
                    for part in item["content"]
                    if part["type"] == "output_text"
                )
            else:
                result = self.post(
                    "/v1/chat/completions",
                    dict(
                        args,
                        messages=[{"role": "user", "content": prompt}],
                        max_tokens=256,
                    ),
                )
                choice = result["choices"][0]
                check(choice["finish_reason"] == "stop", "Incomplete chat result")
                text = choice["message"]["content"]
            visible = text.rsplit("</think>", 1)[-1].strip()
            check(
                visible and expected.casefold() in visible.casefold(),
                f"{model} failed the expected answer on {route}",
            )
            outputs[route] = hashlib.sha256(visible.encode()).hexdigest()
            print(
                json.dumps(
                    {
                        "model": model,
                        "route": route,
                        "elapsed_ms": round((time.monotonic() - start) * 1000),
                        "sha256": outputs[route],
                    }
                ),
                flush=True,
            )
        return outputs

    def draft(self, model):
        result = self.post(
            "/generate",
            {
                "model": model,
                "text": "1, 2, 3, 4, 5, 6,",
                "sampling_params": {"temperature": 0, "max_new_tokens": 128},
            },
        )
        info = result["meta_info"]
        rate, length = info.get("spec_accept_rate"), info.get("spec_accept_length")
        check(
            result.get("text")
            and rate is not None
            and 0 < rate <= 1
            and length is not None
            and length > 1,
            "No evidence of accepted draft tokens",
        )
        print(
            json.dumps(
                {
                    "model": model,
                    "rate": rate,
                    "length": length,
                    "tokens": info.get("completion_tokens"),
                }
            )
        )

    def speech(self, model, phrase, voice):
        data = self.post(
            "/v1/audio/speech",
            {"model": model, "input": phrase, "voice": voice, "response_format": "wav"},
        )
        with wave.open(io.BytesIO(data)) as audio:
            frames = audio.readframes(audio.getnframes())
            check(
                len(frames)
                == audio.getnframes() * audio.getsampwidth() * audio.getnchannels(),
                "Truncated speech",
            )
            duration = audio.getnframes() / audio.getframerate()
            check(
                duration >= 0.25 and len(set(frames)) > 2, "Speech too short or silent"
            )
        print(
            json.dumps(
                {
                    "model": model,
                    "seconds": duration,
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
            )
        )
        return data

    def transcribe(self, model, data, expected):
        boundary = uuid.uuid4().hex
        body = (
            (
                f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n{model}\r\n'
                f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.wav"\r\n'
                "Content-Type: audio/wav\r\n\r\n"
            ).encode()
            + data
            + f"\r\n--{boundary}--\r\n".encode()
        )
        reply = self.post(
            "/v1/audio/transcriptions",
            body,
            f"multipart/form-data; boundary={boundary}",
        )
        words = re.findall(r"\w+", reply["text"].casefold())
        check(
            words and words == re.findall(r"\w+", expected.casefold()),
            "Unexpected transcript",
        )
        print(json.dumps({"model": model, "matched_words": len(words)}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["text", "draft", "lora", "tts", "asr"])
    parser.add_argument("--prompt", default="Reply only with the word Blue. /no_think")
    parser.add_argument("--expected", default="Blue")
    parser.add_argument("--default-adapter")
    parser.add_argument("--other-adapter")
    parser.add_argument("--other-expected")
    parser.add_argument("--voice")
    parser.add_argument("--wav", type=Path)
    parser.add_argument("--phrase", default="The blue train arrives at noon.")
    args = parser.parse_args()
    model = os.environ["MC_LIVE_MODEL"]
    probe = Probe(
        os.environ["MC_LIVE_URL"], Path(os.environ["MC_LIVE_KEY_FILE"]).read_text()
    )
    if args.mode == "tts":
        if not args.voice or not args.wav:
            parser.error("tts requires --voice and a new --wav path")
        data = probe.speech(model, args.phrase, args.voice)
        with args.wav.open("xb") as out:
            out.write(data)
    elif args.mode == "asr":
        if not args.wav:
            parser.error("asr requires --wav")
        probe.transcribe(model, args.wav.read_bytes(), args.phrase)
    elif args.mode == "draft":
        probe.draft(model)
    elif args.mode == "lora":
        if not all([args.default_adapter, args.other_adapter, args.other_expected]):
            parser.error(
                "lora requires --default-adapter, --other-adapter and --other-expected"
            )
        default = probe.text(model, args.prompt, args.expected)
        first = probe.text(
            model + ":" + args.default_adapter, args.prompt, args.expected
        )
        second = probe.text(
            model + ":" + args.other_adapter, args.prompt, args.other_expected
        )
        repeat = probe.text(model, args.prompt, args.expected)
        check(default == first == repeat, "Unstable default adapter")
        check(
            all(first[key] != second[key] for key in first),
            "Adapters returned identical outputs",
        )
    else:
        probe.text(model, args.prompt, args.expected)


if __name__ == "__main__":
    main()
