import { useEffect, useState } from "react";
import {
  call,
  familyOf,
  reason,
  readsImages,
  type ModelCard,
  type Worker,
} from "./data";
import { Button, Copy, Field } from "./ui";

type Example = {
  title: string;
  path: string;
  payload?: object;
  options?: string;
  description?: string;
  method?: "GET" | "POST";
};

function endpoints(
  card: ModelCard,
  model: string,
  mediaKind?: string,
  vision?: boolean,
): Example[] {
  const speech: Example = {
    title: "Generate speech",
    path: "/v1/audio/speech",
    payload: {
      model,
      input: "Welcome to MindCluster.",
      response_format: "wav",
    },
    options: "-o speech.wav",
  };
  const transcription: Example = {
    title: "Transcribe audio",
    path: "/v1/audio/transcriptions",
    options: `-F 'model=${model}' -F 'file=@sample.wav' -F 'response_format=json'`,
  };
  switch (familyOf(card.family)) {
    case "llm":
      return [
        {
          title: "Generate text",
          path: "/v1/responses",
          payload: {
            model,
            input: "Explain tensor parallelism in one sentence.",
            store: false,
          },
        },
        {
          title: vision ? "Describe an image" : "Chat completions",
          path: "/v1/chat/completions",
          payload: {
            model,
            messages: [
              {
                role: "user",
                content: vision
                  ? [
                      { type: "text", text: "Describe this image." },
                      {
                        type: "image_url",
                        image_url: {
                          url: "data:image/jpeg;base64,BASE64_IMAGE",
                        },
                      },
                    ]
                  : "Explain tensor parallelism in one sentence.",
              },
            ],
          },
          description: vision
            ? "Replace BASE64_IMAGE with the base64 contents of a JPEG."
            : undefined,
        },
        {
          title: "Anthropic Messages",
          path: "/v1/messages",
          description:
            "For apps made for Claude. They can send the key as x-api-key instead.",
          payload: {
            model,
            max_tokens: 1024,
            messages: [
              {
                role: "user",
                content: "Explain tensor parallelism in one sentence.",
              },
            ],
          },
        },
        { title: "Find serving aliases", path: "/v1/models" },
      ];
    case "diffusion-language":
      return [
        {
          title: "Generate text",
          path: "/generate",
          payload: {
            model,
            text: "Complete this sentence. A good benchmark",
            sampling_params: { max_new_tokens: 32 },
          },
        },
      ];
    case "embedding":
      return [
        {
          title: "Create embeddings",
          path: "/v1/embeddings",
          payload: {
            model,
            input: ["Measure GPU memory.", "Estimate checkpoint size."],
          },
        },
      ];
    case "rerank":
      return [
        {
          title: "Rerank documents",
          path: "/v1/rerank",
          description: "For reranker checkpoints.",
          payload: {
            model,
            query: "GPU memory",
            documents: ["VRAM capacity", "Audio duration"],
          },
        },
        {
          title: "Classify text",
          path: "/classify",
          description: "For classification checkpoints.",
          payload: { model, text: "The answer is correct." },
        },
      ];
    case "reward":
      return [
        {
          title: "Score a response",
          path: "/classify",
          payload: { model, text: "User: What is 2 + 2? Assistant: 4." },
        },
      ];
    case "decision":
      return [
        {
          title: "Evaluate a decision",
          path: "/v1/decisions",
          payload: {
            model,
            input: "The request arrived before the deadline.",
            questions: [
              {
                id: "on-time",
                type: "yes_no",
                question: "Did it arrive on time?",
              },
            ],
          },
        },
      ];
    case "tts":
      return [speech];
    case "asr":
      return [transcription];
    case "omni":
    case "audio":
      return [
        {
          title: "Chat with an Omni model",
          path: "/v1/chat/completions",
          description: "For pipelines that support chat.",
          payload: {
            model,
            messages: [
              { role: "user", content: "Explain this in one sentence." },
            ],
            modalities: ["text"],
          },
        },
        { ...speech, description: "For pipelines that synthesize speech." },
        {
          ...transcription,
          description: "For pipelines that recognize speech.",
        },
      ];
    case "diffusion-media":
      return [
        ...((mediaKind ?? card.media_kind) === "video"
          ? []
          : [
              {
                title: "Generate an image",
                path: "/v1/images/generations",
                description: "For image pipelines.",
                payload: {
                  model,
                  prompt: "A mountain at sunrise",
                  size: "1024x1024",
                  response_format: "b64_json",
                },
              },
            ]),
        ...((mediaKind ?? card.media_kind) === "image"
          ? []
          : [
              {
                title: "Generate a video",
                path: "/v1/videos",
                description: "For video pipelines.",
                options: `-F 'model=${model}' -F 'prompt=Clouds rolling over a mountain' -F 'seconds=4'`,
              },
              {
                title: "Check a video job",
                path: "/v1/videos/VIDEO_ID",
                description: "Use the ID from the create response.",
              },
              {
                title: "Download a completed video",
                path: "/v1/videos/VIDEO_ID/content",
                method: "GET" as const,
                options: "-o video.mp4",
                description:
                  "Use the same application key and user identity as the create request.",
              },
            ]),
      ];
    default:
      return [];
  }
}

export function CardAPI(props: {
  card: ModelCard;
  worker?: Worker;
  port: number;
  // Whether the card's checkpoint reads images, before it's deployed.
  vision?: boolean;
}) {
  return <CardAPIWorker key={props.worker?.id} {...props} />;
}

function CardAPIWorker({
  card,
  worker,
  port,
  vision,
}: {
  card: ModelCard;
  worker?: Worker;
  port: number;
  vision?: boolean;
}) {
  const base = `http://127.0.0.1:${port}`;
  const [selectedAlias, selectAlias] = useState("");
  const model = selectedAlias || worker?.id || card.id;
  const examples = endpoints(
    card,
    model,
    worker?.media_kind ?? worker?.card?.media_kind,
    worker ? readsImages(worker) : vision,
  ).filter(
    ({ path }) => !worker?.omni_text_only || !path.startsWith("/v1/audio/"),
  );
  if (!examples.length)
    return (
      <p className="muted">
        Attach this checkpoint to a target model to use it through the target’s
        API.
      </p>
    );
  return (
    <div className="stack wide">
      <div className="stack tight">
        <strong>MindCluster gateway</strong>
        <code className="wrap">{base}</code>
        <p className="muted">
          Set MINDCLUSTER_KEY to an application key from Settings. Use a ready
          model name or alias. Connect has the addresses for other apps and
          machines.
        </p>
        {!!worker?.card?.adapters?.length && (
          <p className="muted">
            Select a loaded adapter using <code>{worker.id}:adapter-id</code>.
          </p>
        )}
      </div>
      {worker && (
        <Aliases worker={worker} current={selectedAlias} select={selectAlias} />
      )}
      {examples.map((example) => {
        const post = example.method
          ? example.method === "POST"
          : !!(example.payload || example.options);
        const lines = [
          `curl -fsS${post ? " -X POST" : ""} '${base}${example.path}'`,
          '-H "Authorization: Bearer $MINDCLUSTER_KEY"',
          ...(example.payload
            ? [
                "-H 'Content-Type: application/json'",
                `--data '${JSON.stringify(example.payload, null, 2)}'`,
              ]
            : []),
          ...(example.options ? [example.options] : []),
        ];
        const command = lines.join(" \\" + "\n  ");
        return (
          <section className="stack tight" key={example.path}>
            <div className="row">
              <h3 className="heading grow">{example.title}</h3>
              <Copy text={command} label="Copy command" />
            </div>
            {example.description && (
              <p className="muted">{example.description}</p>
            )}
            <pre className="card-code">{command}</pre>
          </section>
        );
      })}
    </div>
  );
}

type Alias = { id: string; target: string };
function Aliases({
  worker,
  current,
  select,
}: {
  worker: Worker;
  current: string;
  select: (name: string) => void;
}) {
  const [rows, setRows] = useState<Alias[]>([]);
  const [name, setName] = useState("");
  const [adapter, setAdapter] = useState("");
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  useEffect(() => {
    let mounted = true;
    call("aliases", { action: "list" })
      .then((value) => {
        if (mounted) setRows(value);
      })
      .catch((e) => {
        if (mounted) warn(reason(e));
      });
    return () => {
      mounted = false;
    };
  }, []);
  const visible = rows.filter(
    (row) => row.target === worker.id || row.target.startsWith(worker.id + ":"),
  );
  async function save(event: React.FormEvent) {
    event.preventDefault();
    wait(true);
    warn("");
    try {
      const row = await call("aliases", {
        action: "set",
        alias: name.trim(),
        target: worker.id + (adapter ? ":" + adapter : ""),
      });
      setRows((old) => [
        ...old.filter((existing) => existing.id !== row.id),
        row,
      ]);
      select(row.id);
      setName("");
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <section className="stack">
      <h3 className="heading">Model aliases</h3>
      <Field label="Alias in examples">
        <select
          className="in"
          value={visible.some((row) => row.id === current) ? current : ""}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">{worker.id}</option>
          {visible.map((row) => (
            <option key={row.id} value={row.id}>
              {row.id} → {row.target}
            </option>
          ))}
        </select>
      </Field>
      <form className="row" onSubmit={save}>
        <input
          className="in grow"
          aria-label="New model alias"
          placeholder="New model alias"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {!!worker.card?.adapters?.length && (
          <select
            className="in grow"
            aria-label="Alias adapter"
            value={adapter}
            onChange={(e) => setAdapter(e.target.value)}
          >
            <option value="">Worker default</option>
            {worker.card.adapters.map((id: string) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        )}
        <Button type="submit" disabled={busy || !name.trim()}>
          Save alias
        </Button>
      </form>
      {visible.some((row) => row.id === current) && (
        <div>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={async () => {
              wait(true);
              warn("");
              try {
                await call("aliases", { action: "delete", alias: current });
                setRows((old) => old.filter((row) => row.id !== current));
                select("");
              } catch (e) {
                warn(reason(e));
              } finally {
                wait(false);
              }
            }}
          >
            Remove selected alias
          </Button>
        </div>
      )}
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
