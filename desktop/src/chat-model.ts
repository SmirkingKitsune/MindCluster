// How the Chat studio reads a chat: stored items into turns, a reply into the steps
// of its run strip, files into message parts, and chats into History's groups. Pure,
// so its unit test runs it without a window.

// How a reply went, as the daemon keeps it on each stored item. `wait_ms` is on a
// response's first item and the tokens on its last. A tool's result says which tool.
export type Run = {
  model?: string;
  wait_ms?: number;
  ms?: number;
  input_tokens?: number;
  output_tokens?: number;
  server?: string;
  tool?: string;
  status?: string;
};
export type Part = {
  type: string;
  text?: string;
  file_id?: string;
  image_url?: string;
};
export type Item = {
  id?: string;
  type: string;
  role?: string;
  status?: string;
  content?: string | Part[];
  summary?: Part[];
  name?: string;
  arguments?: string;
  call_id?: string;
  output?: string;
  run?: Run;
};

// A file on a message. A new image has its bytes, a stored one the daemon's file ID.
export type Attached = {
  id: string;
  kind: "image" | "text";
  name: string;
  size: number;
  blob?: Blob;
  url?: string;
  text?: string;
  fileId?: string;
};
export type Said = {
  key: string;
  role: "user";
  text: string;
  files: Attached[];
};
// An output item while it streams, and when it began and ended.
export type Pending = Item & { index: number; began: number; ended?: number };
export type Reply = {
  key: string;
  role: "assistant";
  model: string;
  items: Item[];
  pending: Pending[];
  // When the current request was sent, or 0 when none is out.
  asked: number;
  // The tools offered, by the names the model knows them by.
  tools?: Record<string, { tool: string; server: string }>;
  // The tool call that is running.
  running?: { call: string; began: number };
  state: "live" | "ask" | "done";
  error?: string;
  note?: string;
};
export type Turn = Said | Reply;

export type StepKind = "wait" | "think" | "tool" | "answer";
export type Step = {
  key: string;
  kind: StepKind;
  // Missing for a reply from before times were kept.
  ms?: number;
  text?: string;
  call?: string;
  tool?: string;
  server?: string;
  args?: string;
  output?: string;
  status?: string;
  live?: boolean;
};

// What the worker says about a model's chats, read from its chat template at launch.
export type ChatOptions = {
  thinking?: "never" | "always" | "switchable";
  switch?: "toggle" | "effort" | null;
  efforts?: string[];
  default?: string | null;
  tools?: boolean;
  context?: number;
};

export const LIMITS = {
  image: 20 * 1024 * 1024,
  images: 8,
  message: 40 * 1024 * 1024,
  text: 200 * 1024,
  // Tool calls in one round, and rounds in one message.
  calls: 4,
  rounds: 8,
};

/* Files in a message */

const FILE = /^<file name="([^"\n]*)">\n([\s\S]*)\n<\/file>$/;
export const wrapFile = (name: string, text: string) =>
  `<file name="${name.replace(/["<>\r\n]/g, "_")}">\n${text}\n</file>`;

export const sizeOf = (bytes: number) =>
  bytes < 1024
    ? `${bytes} bytes`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const textOf = (content: Item["content"]) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((p) => p.text ?? "").join("");

function said(item: Item, key: string): Said {
  const parts: Part[] =
    typeof item.content === "string"
      ? [{ type: "input_text", text: item.content }]
      : (item.content ?? []);
  const files: Attached[] = [];
  const text: string[] = [];
  parts.forEach((part, i) => {
    const id = `${key}-${i}`;
    if (part.type === "input_image") {
      const fileId = part.file_id;
      files.push({
        id,
        kind: "image",
        name: "Attached image",
        size: 0,
        fileId,
      });
      return;
    }
    const file = FILE.exec(part.text ?? "");
    if (!file) return void text.push(part.text ?? "");
    const size = new TextEncoder().encode(file[2]).length;
    files.push({ id, kind: "text", name: file[1], size, text: file[2] });
  });
  return { key, role: "user", text: text.join("\n"), files };
}

/* Stored items into turns */

// A reply is everything between two messages from the person: each round's thinking,
// tool calls and their results, and what the model wrote.
export function turnsOf(items: Item[]): Turn[] {
  const turns: Turn[] = [];
  items.forEach((item, i) => {
    const key = item.id ?? String(i);
    if (item.type === "message" && item.role !== "assistant") {
      if (item.role === "user") turns.push(said(item, key));
      return;
    }
    let reply = turns.at(-1);
    if (reply?.role !== "assistant") {
      reply = {
        key,
        role: "assistant",
        model: "",
        items: [],
        pending: [],
        asked: 0,
        state: "done",
      };
      turns.push(reply);
    }
    reply.items.push(item);
    reply.model = item.run?.model ?? reply.model;
    if (item.type === "message" && item.status === "incomplete")
      reply.note = CUT;
  });
  return turns;
}
export const CUT = "Cut off at the length limit";

/* A reply as it streams */

const BLANK: Record<string, (text: string) => Partial<Item>> = {
  think: (text) => ({
    type: "reasoning",
    content: [{ type: "reasoning_text", text }],
  }),
  text: (text) => ({
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
  }),
  call: (name) => ({ type: "function_call", name, arguments: "" }),
};

// Adds a piece of a stream to a reply: "think" or "text", the name of a "call", a piece
// of its "args", or its "end". `index` is the output item it belongs to.
export function feed(
  reply: Reply,
  text: string,
  kind: string,
  index: number,
  now: number,
): Reply {
  if (reply.state !== "live") return reply;
  const at = reply.pending.findIndex((p) => p.index === index);
  if (at < 0) {
    if (!BLANK[kind]) return reply;
    // It began when the last one ended, though its text can come later.
    const began = reply.pending.at(-1)?.ended ?? now;
    const item = { ...BLANK[kind](text), index, began } as Pending;
    return { ...reply, pending: [...reply.pending, item] };
  }
  const was = reply.pending[at];
  const next = { ...was };
  if (kind === "end") next.ended = now;
  else if (kind === "args") next.arguments = (was.arguments ?? "") + text;
  else if (kind !== "call") {
    const [part] = was.content as Part[];
    next.content = [{ ...part, text: part.text + text }];
  }
  return { ...reply, pending: reply.pending.with(at, next) };
}

// The streamed items with their times so far, as the daemon stores them.
function timed(reply: Reply, now: number): Item[] {
  return reply.pending.map(
    ({ index: _, began, ended: __, ...item }, i, all) => ({
      ...item,
      run: {
        model: reply.model,
        ...(i === 0 && { wait_ms: Math.max(0, began - reply.asked) }),
        ms: Math.max(0, (all[i + 1]?.began ?? now) - began),
      },
    }),
  );
}

// What the main process gives back when a response ends. `begun` has how long after
// the request each output item began, by its index.
export type Answer = {
  output: Item[];
  usage?: { input_tokens?: number; output_tokens?: number };
  begun: Record<string, number>;
  ms: number;
  cut?: boolean;
};

// Ends a request: its final items take the place of the streamed ones.
export function settle(reply: Reply, answer: Answer): Reply {
  const { output, usage, begun, ms } = answer;
  const starts = Object.keys(begun)
    .map(Number)
    .sort((a, b) => a - b);
  const items = output.map((item, i) => {
    const run: Run = { model: reply.model };
    const at = starts.indexOf(i);
    if (at === 0) run.wait_ms = begun[i];
    if (at >= 0) run.ms = Math.max(0, (begun[starts[at + 1]] ?? ms) - begun[i]);
    if (i === output.length - 1) {
      run.input_tokens = usage?.input_tokens;
      run.output_tokens = usage?.output_tokens;
    }
    return { ...item, run };
  });
  return {
    ...reply,
    items: [...reply.items, ...items],
    pending: [],
    asked: 0,
    note: answer.cut ? CUT : reply.note,
  };
}

// Ends a reply that was stopped, keeping what had arrived.
export const halt = (reply: Reply, now: number): Reply => ({
  ...reply,
  items: [...reply.items, ...timed(reply, now)],
  pending: [],
  asked: 0,
  running: undefined,
  state: "done",
});

/* What a reply shows */

// Models without a reasoning parser write their thinking into the reply, between
// <think> tags. Some templates open the first tag themselves.
export function splitThinking(text: string, live = false) {
  const lead = text.trimStart();
  if (lead.startsWith("<think>")) {
    const end = lead.indexOf("</think>");
    return end < 0
      ? { thought: lead.slice(7).trim(), rest: "" }
      : {
          thought: lead.slice(7, end).trim(),
          rest: lead.slice(end + 8).trim(),
        };
  }
  if (live && lead && "<think>".startsWith(lead))
    return { thought: "", rest: "" };
  const close = /(^|[^`])<\/think>[ \t]*(\n|$)/.exec(text);
  if (close) {
    const end = close.index + close[1].length;
    return {
      thought: text.slice(0, end).trim(),
      rest: text.slice(end + 8).trim(),
    };
  }
  return { thought: "", rest: text };
}

const live = (reply: Reply, now: number) =>
  reply.pending.length ? [...reply.items, ...timed(reply, now)] : reply.items;

// What the model wrote, without its thinking.
export const written = (reply: Reply) =>
  live(reply, 0)
    .filter((item) => item.type === "message")
    .map((item) => splitThinking(textOf(item.content), !!reply.asked).rest)
    .filter(Boolean)
    .join("\n\n");

// Waits shorter than this aren't worth a mark of their own.
const SHORT = 100;

// The names the daemon gives MCP tools, which say nothing to a person. A call that
// was interrupted has only this one.
const MADE = /^mcp_[0-9a-f]+$/;

// Where a reply's time went, in order.
export function stepsOf(reply: Reply, now: number): Step[] {
  const steps: Step[] = [];
  const add = (step: Omit<Step, "key">) => {
    const last = steps.at(-1);
    if (step.kind !== "tool" && last?.kind === step.kind) {
      if (step.ms !== undefined) last.ms = (last.ms ?? 0) + step.ms;
      last.text = [last.text, step.text].filter(Boolean).join("\n\n");
    } else steps.push({ ...step, key: String(steps.length) });
  };
  // Models write a blank line before a tool call, which is no answer. Its time goes to
  // the step after it, or to the one before when it's the last thing written.
  let blank = 0;
  const all = live(reply, now);
  for (const [i, item] of all.entries()) {
    const { wait_ms } = item.run ?? {};
    let ms = item.run?.ms;
    if (wait_ms !== undefined && wait_ms >= SHORT)
      add({ kind: "wait", ms: wait_ms });
    if (
      item.type === "message" &&
      !textOf(item.content).trim() &&
      (steps.length || i < all.length - 1)
    ) {
      blank += ms ?? 0;
      continue;
    }
    if (ms !== undefined && item.type !== "function_call_output") {
      ms += blank;
      blank = 0;
    }
    if (item.type === "reasoning") {
      const text = textOf(item.content) || textOf(item.summary);
      add({ kind: "think", ms, text: text.trim() });
    } else if (item.type === "message") {
      const { thought, rest } = splitThinking(
        textOf(item.content),
        !!reply.asked,
      );
      // Shared out by length, since the two came as one stream.
      const share = thought
        ? thought.length / (thought.length + rest.length)
        : 0;
      if (thought)
        add({
          kind: "think",
          ms: ms === undefined ? ms : ms * share,
          text: thought,
        });
      if (rest || !thought)
        add({ kind: "answer", ms: ms === undefined ? ms : ms * (1 - share) });
    } else if (item.type === "function_call") {
      const name = item.name ?? "";
      const known = reply.tools?.[name];
      add({
        kind: "tool",
        ms,
        call: item.call_id,
        tool: known?.tool ?? (MADE.test(name) ? "Tool" : name),
        server: known?.server,
        args: item.arguments,
      });
    } else if (item.type === "function_call_output") {
      const step = steps.find((s) => s.call && s.call === item.call_id);
      if (!step) continue;
      step.output = item.output;
      step.status = item.run?.status;
      step.server = item.run?.server ?? step.server;
      step.tool = item.run?.tool ?? step.tool;
      if (ms !== undefined) step.ms = (step.ms ?? 0) + ms;
    }
  }
  if (blank && steps.length) steps.at(-1)!.ms = (steps.at(-1)!.ms ?? 0) + blank;
  if (reply.state === "live") {
    const { running } = reply;
    const tool = running && steps.find((s) => s.call === running.call);
    if (tool) {
      tool.ms = (tool.ms ?? 0) + now - running.began;
      tool.live = true;
    } else if (reply.asked && !reply.pending.length)
      steps.push({
        key: String(steps.length),
        kind: "wait",
        ms: Math.max(0, now - reply.asked),
        live: true,
      });
    else if (reply.pending.length) steps.at(-1)!.live = true;
  }
  return steps;
}

export function seconds(ms: number) {
  const s = ms / 1000;
  if (s < 9.95) return `${s.toFixed(1)} s`;
  const whole = Math.round(s);
  return whole < 60
    ? `${whole} s`
    : `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

const total = (items: Item[], value: (run: Run) => number | undefined) =>
  items.reduce((sum, item) => sum + ((item.run && value(item.run)) || 0), 0);
const count = (n: number) => Math.round(n).toLocaleString("en-US");

// "254 tok, 41 tok/s", over the time the model spent writing.
export function rateOf(reply: Reply) {
  const out = total(reply.items, (run) => run.output_tokens);
  const ms = total(
    reply.items.filter((item) => item.type !== "function_call_output"),
    (run) => run.ms,
  );
  if (!out) return "";
  const speed = (out * 1000) / ms;
  return (
    `${count(out)} tok` +
    (ms > 50 ? `, ${speed < 10 ? speed.toFixed(1) : count(speed)} tok/s` : "")
  );
}

// How much context the last response filled, or 0 when nothing says.
export function usedBy(turns: Turn[]) {
  for (const turn of turns.toReversed())
    if (turn.role === "assistant")
      for (const { run } of turn.items.toReversed())
        if (run?.input_tokens !== undefined)
          return run.input_tokens + (run.output_tokens ?? 0);
  return 0;
}

// The message a branch goes through: the reply's last finished one.
export const branchPoint = (reply: Reply) =>
  reply.items.findLast(
    (item) =>
      item.type === "message" && item.status !== "incomplete" && !!item.id,
  )?.id;

/* Tools */

export const pretty = (json = "") => {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
};

// What a tool sent back, out of the wrapper that marks it as untrusted.
export function resultText(output = "") {
  let value: any;
  try {
    value = JSON.parse(output);
  } catch {
    return output;
  }
  const data = value?.untrusted_data ?? value;
  const texts = Array.isArray(data?.content)
    ? data.content.map((part: Part) => part?.text).filter(Boolean)
    : [];
  if (texts.length) return texts.join("\n");
  if (typeof data?.message === "string") return data.message;
  return typeof data === "string" ? data : JSON.stringify(data, null, 2);
}

/* What a chat that isn't saved sends each time */

// Everything said so far, as the API takes it. `image` gives an image's data URL, or
// null to leave the image out. Exchanges that failed or were stopped before the model
// wrote anything are left out, since models expect turns to alternate.
export async function transcript(
  turns: Turn[],
  image: (file: Attached) => Promise<string | null>,
): Promise<Item[]> {
  const out: Item[][] = [];
  let room = LIMITS.message;
  // Newest first, so that the latest images stay when there are too many.
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.role === "user") {
      const next = turns[i + 1];
      if (next?.role === "assistant" && next.state === "done" && !replied(next))
        continue;
      let fits = true;
      for (const file of turn.files)
        if (file.kind === "image") fits = (room -= file.size) >= 0 && fits;
      out.unshift([await message(turn.text, turn.files, fits ? image : null)]);
    } else if (turn.state !== "done" || replied(turn))
      out.unshift(turn.items.flatMap((item) => again(item, turn.items)));
  }
  return out.flat();
}
const replied = (reply: Reply) => !reply.error && !!written(reply);

function again(item: Item, all: Item[]): Item[] {
  const { type, call_id, name, output } = item;
  if (type === "message") {
    const { rest } = splitThinking(textOf(item.content));
    return rest ? [{ type, role: "assistant", content: rest }] : [];
  }
  // A call that never ran has no result, and models refuse one without.
  if (
    type === "function_call" &&
    all.some((x) => x.type === "function_call_output" && x.call_id === call_id)
  )
    return [{ type, call_id, name, arguments: item.arguments }];
  return type === "function_call_output" ? [{ type, call_id, output }] : [];
}

// A message as the API takes it: its images, its text files, then what was typed.
export async function message(
  text: string,
  files: Attached[],
  image: ((file: Attached) => Promise<string | null>) | null,
): Promise<Item> {
  const content: Part[] = [];
  for (const file of files) {
    if (file.kind === "text") continue;
    const image_url = image && (await image(file));
    content.push(
      image_url
        ? { type: "input_image", image_url }
        : {
            type: "input_text",
            text: "[An earlier image was left out to keep the request small.]",
          },
    );
  }
  for (const file of files)
    if (file.kind === "text")
      content.push({
        type: "input_text",
        text: wrapFile(file.name, file.text ?? ""),
      });
  if (text) content.push({ type: "input_text", text });
  return { type: "message", role: "user", content };
}

// SGLang's ways of saying that a request doesn't fit the model's context.
export const tooLong = (error: string) =>
  /maximum context length|exceeds the maximum allowed length|longer than the model's context/i.test(
    error,
  );

/* Thinking */

const LEVELS: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};
// The choices a model has, as [effort, label]. Each model takes its own levels, and
// "On" is any effort, for a model with a switch and no levels.
export function effortsOf(options?: ChatOptions): [string, string][] {
  const { thinking, efforts = [] } = options ?? {};
  if (!thinking || thinking === "never") return [];
  const levels = efforts.map((e): [string, string] => [e, LEVELS[e] ?? e]);
  if (thinking === "always") return levels;
  return [["none", "Off"], ...(levels.length ? levels : [ON])];
}
const ON: [string, string] = ["medium", "On"];

// The effort in use: the one picked while the model still has it, else its default.
export function effortNow(options?: ChatOptions, picked?: string) {
  const choices = effortsOf(options).map(([effort]) => effort);
  if (picked && choices.includes(picked)) return picked;
  const usual = options?.default;
  if (usual === "off") return "none";
  if (usual === "on" && !options?.efforts?.length) return ON[0];
  return usual && choices.includes(usual) ? usual : "";
}
export function effortLabel(options?: ChatOptions, picked?: string) {
  const now = effortNow(options, picked);
  if (now === "none") return "No thinking";
  if (now && options?.efforts?.length) return LEVELS[now] ?? now;
  return now ? "Thinking" : "";
}

/* History */

export type Chat = {
  id: string;
  created_at: number;
  last_at: number;
  memory_scope?: string;
  metadata?: Record<string, string>;
};
export const titleOf = (chat: Chat) => chat.metadata?.label || "Untitled chat";
export const isPinned = (chat: Chat) => chat.metadata?.pinned === "true";

const midnight = (at: number, back = 0) => {
  const day = new Date(at);
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate() - back,
  ).getTime();
};
export function whenOf(at: number, now: number) {
  const date = new Date(at);
  if (at >= midnight(now))
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (at >= midnight(now, 1)) return "Yesterday";
  if (at >= midnight(now, 6))
    return date.toLocaleDateString("en-US", { weekday: "short" });
  const thisYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(!thisYear && { year: "numeric" }),
  });
}

// The chats whose title has the search in it, latest first, under when they were
// last used. Pinned chats come first.
export function groupChats(chats: Chat[], query: string, now: number) {
  const find = query.trim().toLowerCase();
  const names = ["Pinned", "Today", "Yesterday", "This week", "Older"];
  const groups = names.map((label) => ({ label, chats: [] as Chat[] }));
  for (const chat of [...chats].sort((a, b) => b.last_at - a.last_at)) {
    if (!titleOf(chat).toLowerCase().includes(find)) continue;
    const since = [Infinity, midnight(now), midnight(now, 1), midnight(now, 6)];
    const at = isPinned(chat) ? 0 : since.findIndex((t) => chat.last_at >= t);
    groups[at < 0 ? 4 : at].chats.push(chat);
  }
  return groups.filter((group) => group.chats.length);
}
