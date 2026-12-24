// The Chat studio's thread: what was said, each reply with its run strip, and the
// card a tool call waits on.
import { memo, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy as CopyIcon,
  FileText,
  GitBranch,
  ImageOff,
} from "lucide-react";
import { call } from "./data";
import { Markdown } from "./markdown";
import { Button } from "./ui";
import {
  branchPoint,
  pretty,
  rateOf,
  resultText,
  seconds,
  sizeOf,
  stepsOf,
  written,
  type Attached,
  type Reply,
  type Said,
  type Step,
} from "./chat-model";

export type Question = {
  // The reply and call that wait.
  key: string;
  tool: string;
  server: string;
  args: string;
  answer: (choice: "once" | "always" | "never") => void;
};

// Images from saved chats, loaded once for as long as a chat is open.
const pictures = new Map<string, Promise<string>>();
function pictureOf(id: string) {
  let found = pictures.get(id);
  if (!found) {
    found = call("file", { id }).then(({ data, type }) =>
      URL.createObjectURL(new Blob([data], { type })),
    );
    pictures.set(id, found);
    // One that couldn't be loaded is asked for again next time.
    found.catch(() => pictures.delete(id));
  }
  return found;
}
export function dropPictures() {
  for (const picture of pictures.values())
    picture.then(URL.revokeObjectURL).catch(() => {});
  pictures.clear();
}

export function Picture({ file }: { file: Attached }) {
  const [url, show] = useState(file.url);
  const [missing, miss] = useState(false);
  useEffect(() => {
    if (file.url || !file.fileId) return;
    let here = true;
    pictureOf(file.fileId).then(
      (found) => here && show(found),
      () => here && miss(true),
    );
    return () => {
      here = false;
    };
  }, [file]);
  if (missing)
    return (
      <span className="chat-chip muted">
        <ImageOff size={15} />
        This image isn’t on this peer yet
      </span>
    );
  return (
    <div className="chat-picture" data-loading={!url || undefined}>
      {url && <img src={url} alt={file.name} />}
    </div>
  );
}

export const UserTurn = memo(function UserTurn({ turn }: { turn: Said }) {
  return (
    <div className="chat-user">
      {turn.files.length > 0 && (
        <div className="chat-sent">
          {turn.files.map((file) =>
            file.kind === "image" ? (
              <Picture key={file.id} file={file} />
            ) : (
              <span className="chat-chip" key={file.id}>
                <FileText size={15} />
                {file.name}
                <span className="muted">{sizeOf(file.size)}</span>
              </span>
            ),
          )}
        </div>
      )}
      {turn.text && <div className="lt-msg-body">{turn.text}</div>}
    </div>
  );
});

const DONE = { wait: "Waited", think: "Thought", answer: "Answered" };
const DOING = { wait: "Waiting", think: "Thinking", answer: "Answering" };
const nameOf = (step: Step) =>
  step.kind === "tool"
    ? (step.tool ?? "Tool")
    : (step.live ? DOING : DONE)[step.kind];

const OUTCOME: Record<string, string> = {
  completed: "It returned:",
  failed: "It failed:",
  declined: "You chose not to run it.",
};

function Detail({ step }: { step: Step }) {
  if (step.kind === "think")
    return (
      <div className="run-detail" tabIndex={0} aria-label="Thinking">
        <p className="run-thought">{step.text}</p>
      </div>
    );
  return (
    <div className="run-detail" tabIndex={0} aria-label={step.tool}>
      <p>
        <span className="strong run-tool">{step.tool}</span>
        {step.server && ` from ${step.server}`}
      </p>
      <pre>{pretty(step.args) || "{}"}</pre>
      <p>
        {step.output === undefined
          ? "It hasn’t returned anything."
          : (OUTCOME[step.status ?? ""] ?? OUTCOME.completed)}
      </p>
      {step.output !== undefined && step.status !== "declined" && (
        <pre>{resultText(step.output)}</pre>
      )}
    </div>
  );
}

// Where a reply's time went, to scale and in order. Thinking and tools open from
// their labels.
function RunStrip({ reply }: { reply: Reply }) {
  const [open, show] = useState("");
  const [now, tick] = useState(Date.now);
  const live = reply.state === "live";
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => tick(Date.now()), 100);
    return () => clearInterval(timer);
  }, [live]);
  // A piece can arrive after the last tick.
  const steps = stepsOf(reply, live ? Math.max(now, Date.now()) : now);
  const opens = (step: Step) =>
    step.kind === "tool" || (step.kind === "think" && !!step.text);
  const timed = steps.some((step) => step.ms !== undefined);
  if (!timed && !steps.some(opens)) return null;
  const shown = steps.find((step) => step.key === open && opens(step));
  return (
    <div className="run">
      {timed && (
        <div className="run-bar" aria-hidden="true">
          {steps.map((step) => (
            <span
              key={step.key}
              className="run-part"
              data-step={step.kind}
              style={{ flexGrow: Math.max(step.ms ?? 0, 50) }}
            />
          ))}
        </div>
      )}
      <div className="run-steps">
        {steps.map((step) => {
          const inside = (
            <>
              <span className="run-key" />
              {nameOf(step)}
              {step.ms !== undefined && (
                <span className="run-secs">{seconds(step.ms)}</span>
              )}
            </>
          );
          if (!opens(step))
            return (
              <span key={step.key} className="run-step" data-step={step.kind}>
                {inside}
              </span>
            );
          return (
            <button
              key={step.key}
              type="button"
              className="run-step"
              data-step={step.kind}
              aria-expanded={step === shown}
              onClick={() => show(open === step.key ? "" : step.key)}
            >
              {inside}
              <ChevronRight size={13} />
            </button>
          );
        })}
      </div>
      {shown && <Detail step={shown} />}
    </div>
  );
}

function Ask({ model, question }: { model: string; question: Question }) {
  const first = useRef<HTMLButtonElement>(null);
  // The keyboard goes to the question, unless something is being typed.
  useEffect(() => {
    const at = document.activeElement;
    const typing = at instanceof HTMLTextAreaElement && at.value;
    if (!typing) first.current?.focus({ preventScroll: true });
  }, [question]);
  return (
    <section className="chat-ask" aria-label="Tool approval">
      <div role="status">
        <h3 className="heading">
          Let {model} use {question.tool}?
        </h3>
        <p className="muted">
          It would call {question.server} with these values:
        </p>
      </div>
      <pre tabIndex={0} aria-label="Values">
        {pretty(question.args) || "{}"}
      </pre>
      <div className="row">
        <button
          ref={first}
          type="button"
          className="lt-btn lt-btn-primary lt-btn-md"
          onClick={() => question.answer("once")}
        >
          Run once
        </button>
        <Button onClick={() => question.answer("always")}>
          Allow in this chat
        </Button>
        <Button variant="ghost" onClick={() => question.answer("never")}>
          Don’t run
        </Button>
      </div>
    </section>
  );
}

export const ReplyTurn = memo(function ReplyTurn({
  reply,
  question,
  canBranch,
  branch,
  shrink,
}: {
  reply: Reply;
  question?: Question;
  // Whether this chat is saved and nothing is running in it.
  canBranch: boolean;
  branch: (through: string) => void;
  // Sends the message again with smaller images, when they were too large.
  shrink?: (key: string) => void;
}) {
  const [copied, copy] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => copy(false), 1400);
    return () => clearTimeout(timer);
  }, [copied]);
  const text = written(reply);
  const name = reply.model || "Assistant";
  const through = branchPoint(reply);
  const writing =
    reply.state === "live" && reply.pending.at(-1)?.type === "message";
  const aside =
    reply.state === "ask"
      ? "Waiting for you"
      : reply.state === "live"
        ? ""
        : [rateOf(reply), reply.note].filter(Boolean).join(". ");
  return (
    <article
      className="chat-reply"
      aria-label={name}
      aria-busy={reply.state === "live"}
    >
      <div className="lt-msg-head">
        <span>{name}</span>
        <span className="numeric">{aside}</span>
      </div>
      <RunStrip reply={reply} />
      {question && <Ask model={name} question={question} />}
      {text && (
        <Markdown
          text={text}
          tail={
            writing ? (
              <span className="lt-caret" aria-hidden="true" />
            ) : undefined
          }
        />
      )}
      {reply.error && (
        <div className="stack">
          <p className="bad" role="alert">
            The reply failed: {reply.error}
          </p>
          {shrink && (
            <div>
              <Button onClick={() => shrink(reply.key)}>
                Send a smaller copy
              </Button>
            </div>
          )}
        </div>
      )}
      {reply.state === "done" && text && (
        <div className="chat-acts">
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              navigator.clipboard.writeText(text).then(() => copy(true))
            }
          >
            {copied ? <Check size={14} /> : <CopyIcon size={14} />}
            {copied ? "Copied" : "Copy"}
          </Button>
          {canBranch && through && (
            <Button
              size="sm"
              variant="ghost"
              title="Copy the chat through this reply into a new chat"
              onClick={() => branch(through)}
            >
              <GitBranch size={14} />
              Branch here
            </Button>
          )}
        </div>
      )}
    </article>
  );
});
