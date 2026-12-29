"""Entry point for native SGLang workers with LoRA cards.

The Responses API of SGLang 1.0.0 and 1.0.1 accepts model:adapter but serves
the base model. This adds the adapter to each request. It patches private SGLang
code, so it first checks that the code has the shape the patch was written for,
and stops the worker otherwise, rather than serve the base model under an
adapter's name.
"""

import importlib.metadata
import inspect
import runpy

PARAMETERS = ("self", "request_id", "request_prompt", "adapted_request")


def check_responses(serving):
    """Why the Responses code differs from what the patch expects, or None."""
    generate = getattr(serving, "_generate_with_builtin_tools", None)
    if not inspect.isasyncgenfunction(generate):
        return "it has no _generate_with_builtin_tools generator"
    parameters = inspect.signature(generate).parameters
    if tuple(parameters)[:4] != PARAMETERS or "raw_request" not in parameters:
        return "_generate_with_builtin_tools takes different arguments"
    if not callable(getattr(serving, "_resolve_lora_path", None)):
        return "it has no _resolve_lora_path"
    try:
        source = inspect.getsource(serving.create_responses)
    except (AttributeError, OSError, TypeError):
        return "the source of create_responses can't be read"
    # Every Responses request must reach the patched method, as in 1.0.0 and 1.0.1.
    if (
        "self._generate_with_builtin_tools(" not in source
        or "generate_request(" in source
    ):
        return "create_responses can start a generation another way"
    return None


def release():
    try:
        return "SGLang " + importlib.metadata.version("sglang")
    except importlib.metadata.PackageNotFoundError:
        return "This SGLang release"


def bind_response_adapter(serving):
    problem = check_responses(serving)
    if problem:
        raise RuntimeError(
            f"{release()} can't take MindCluster's LoRA fix for the Responses API: "
            f"{problem}. Deploy LoRA cards with SGLang 1.0.0 or 1.0.1."
        )
    generate = serving._generate_with_builtin_tools

    async def generate_with_adapter(
        self,
        request_id,
        request_prompt,
        adapted_request,
        *args,
        raw_request=None,
        **kwargs,
    ):
        # SGLang parses model:adapter during validation but leaves the selection
        # out of GenerateReqInput. Set it on this request only, before the
        # tokenizer manager resolves the name and partitions the prefix cache.
        # Keep an adapter SGLang chose itself, as a release that fixes this would.
        body = await raw_request.json() if raw_request is not None else {}
        model = body.get("model") if isinstance(body, dict) else None
        if model and adapted_request.lora_path is None:
            adapter = self._resolve_lora_path(model, None)
            if adapter:
                if (
                    adapter
                    not in self.tokenizer_manager.lora_registry.get_all_adapters()
                ):
                    raise ValueError("Unknown LoRA adapter")
                adapted_request.lora_path = adapter
        async for item in generate(
            self,
            request_id,
            request_prompt,
            adapted_request,
            *args,
            raw_request=raw_request,
            **kwargs,
        ):
            yield item

    serving._generate_with_builtin_tools = generate_with_adapter


if __name__ == "__main__":
    from sglang.srt.entrypoints.openai.serving_responses import OpenAIServingResponses

    bind_response_adapter(OpenAIServingResponses)
    runpy.run_module("sglang.launch_server", run_name="__main__")
