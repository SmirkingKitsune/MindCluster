import {
  AudioLines,
  Bot,
  Box,
  Clapperboard,
  FlaskConical,
  ImageIcon,
  MessagesSquare,
  Scale,
  Search,
} from "lucide-react";
// Types only: data.ts reads window.mind when it loads, and the unit test runs
// this module in Node.
import type { View, Worker } from "./data";
import { readsImages, workerFamily } from "./families";

// A studio is named for the medium it works with. Its branches are the same
// studio set up for a different input, so they share its code. docs/studios.md
// has the roadmap behind each one.
export type Branch = {
  id: string;
  label: string;
  input: string;
  output: string;
  about: string;
  // The model families that can drive this branch.
  families: string[];
  // It takes images, so a text generation model drives it only if it reads them.
  images?: boolean;
  // It calls /v1/audio/speech, so it takes only models that make this kind of
  // sound, as the worker reports at launch. A worker that hasn't reported speaks.
  sound?: "speech" | "music";
  // It calls /v1/images/generations or /v1/images/edits, so it takes only image
  // models whose pipeline does that task, as the worker reports at launch. A
  // worker that hasn't reported does both.
  imageTask?: "create" | "edit";
  // Built branches open a view. The rest are planned.
  view?: View;
};
// Sets the accent color, so studios that share a medium read as one group.
export type Medium = "text" | "audio" | "image" | "video" | "shape" | "scores";
export type Studio = {
  id: string;
  label: string;
  about: string;
  icon: typeof Bot;
  medium: Medium;
  branches: Branch[];
};

// Each branch of the selected studio takes this much of Home's outer ring.
export const FAN = 50;

const TEXT = ["llm"];
// Text generation models drive these branches only when they read images.
const VISION = ["llm", "omni"];
const MEDIA = ["diffusion-media"];

// In ring order, clockwise from Chat at the top, grouped by medium: the text
// studios wrap around the top, and Workbench sits left of Chat so that no long
// name falls at 3 o'clock.
export const STUDIOS: Studio[] = [
  {
    id: "chat",
    label: "Chat",
    about: "Talk with a model in a saved conversation.",
    icon: MessagesSquare,
    medium: "text",
    branches: [
      {
        id: "type",
        label: "Type",
        input: "text",
        output: "text",
        about: "Send messages to a chat model and keep the thread.",
        families: [...TEXT, "omni"],
        view: "Conversations",
      },
      {
        id: "attach",
        label: "Attach",
        input: "files",
        output: "text",
        about:
          "Add images, video or audio to a message for models that can read them.",
        families: [...VISION, "audio"],
        images: true,
      },
      {
        id: "talk",
        label: "Talk",
        input: "voice",
        output: "voice",
        about: "Speak with an omni model in real time and hear it answer.",
        families: ["omni"],
      },
    ],
  },
  {
    id: "agents",
    label: "Agents",
    about: "Give a model instructions, tools and a schedule.",
    icon: Bot,
    medium: "text",
    branches: [
      {
        id: "ask",
        label: "Ask",
        input: "you",
        output: "agent",
        about: "Chat with an agent that keeps its own memory and tools.",
        families: TEXT,
        view: "Agents",
      },
      {
        id: "schedule",
        label: "Schedule",
        input: "routine",
        output: "agent",
        about: "Run an agent once or on a repeat, even with the window closed.",
        families: TEXT,
        view: "Agents",
      },
      {
        id: "contact",
        label: "Contact",
        input: "agent",
        output: "agent",
        about: "Let one agent start a conversation with another.",
        families: TEXT,
        view: "Agents",
      },
    ],
  },
  {
    id: "audio",
    label: "Audio",
    about: "Make and transcribe speech and music.",
    icon: AudioLines,
    medium: "audio",
    branches: [
      {
        id: "speak",
        label: "Speak",
        input: "text",
        output: "speech",
        about:
          "Read text aloud with a preset voice, a voice cloned from a short clip, or one described in words.",
        families: ["tts", "omni", "audio"],
        sound: "speech",
        view: "Audio",
      },
      {
        id: "transcribe",
        label: "Transcribe",
        input: "speech",
        output: "text",
        about:
          "Turn recordings or live speech into text, with timestamps, speakers or a translation where the model supports them.",
        families: ["asr", "omni", "audio"],
        view: "Audio",
      },
      {
        id: "edit",
        label: "Edit",
        input: "speech",
        output: "speech",
        about: "Change a recording by instruction, such as its tone or pace.",
        families: ["audio"],
      },
      {
        id: "compose",
        label: "Compose",
        input: "lyrics",
        output: "song",
        about: "Write a song from lyrics and a description of its style.",
        // Music models have no family of their own yet. They're deployed as
        // text-to-speech or other audio models.
        families: ["tts", "audio"],
        sound: "music",
        view: "Audio",
      },
    ],
  },
  {
    id: "image",
    label: "Image",
    about: "Create and edit images, or ask a model about one.",
    icon: ImageIcon,
    medium: "image",
    branches: [
      {
        id: "create",
        label: "Create",
        input: "text",
        output: "image",
        about: "Generate images from a prompt.",
        families: MEDIA,
        imageTask: "create",
        view: "Image",
      },
      {
        id: "edit",
        label: "Edit",
        input: "image",
        output: "image",
        about: "Change an image by describing the edit.",
        families: MEDIA,
        imageTask: "edit",
        view: "Image",
      },
      {
        id: "upscale",
        label: "Upscale",
        input: "image",
        output: "larger",
        about: "Enlarge an image and sharpen its detail.",
        families: MEDIA,
      },
      {
        id: "describe",
        label: "Describe",
        input: "image",
        output: "text",
        about:
          "Ask a vision model to caption an image, read its text or answer questions about it.",
        families: VISION,
        images: true,
      },
    ],
  },
  {
    id: "video",
    label: "Video",
    about: "Generate, animate and restyle video clips.",
    icon: Clapperboard,
    medium: "video",
    branches: [
      {
        id: "create",
        label: "Create",
        input: "text",
        output: "video",
        about:
          "Generate a clip from a prompt. Clips render as jobs you can leave running.",
        families: MEDIA,
      },
      {
        id: "animate",
        label: "Animate",
        input: "image",
        output: "video",
        about:
          "Bring a still image to life, or fill in the motion between a first and last frame.",
        families: MEDIA,
      },
      {
        id: "restyle",
        label: "Restyle",
        input: "video",
        output: "video",
        about:
          "Restyle a clip, or drive a character image with a reference video.",
        families: MEDIA,
      },
      {
        id: "enhance",
        label: "Enhance",
        input: "video",
        output: "sharper",
        about: "Raise a clip's resolution or smooth its motion.",
        families: MEDIA,
      },
      {
        id: "describe",
        label: "Describe",
        input: "video",
        output: "text",
        about: "Ask a vision model what happens in a clip.",
        families: VISION,
        images: true,
      },
    ],
  },
  {
    id: "3d",
    label: "3D",
    about: "Turn an image or a description into a 3D mesh.",
    icon: Box,
    medium: "shape",
    branches: [
      {
        id: "create",
        label: "Create",
        input: "image",
        output: "mesh",
        about:
          "Build a textured mesh from an image or a description. No model family serves this yet.",
        families: [],
      },
    ],
  },
  {
    id: "search",
    label: "Search",
    about: "Find and order documents by meaning.",
    icon: Search,
    medium: "scores",
    branches: [
      {
        id: "embed",
        label: "Embed",
        input: "text",
        output: "vectors",
        about:
          "Turn text or images into vectors and search a small collection by meaning.",
        families: ["embedding"],
      },
      {
        id: "rerank",
        label: "Rerank",
        input: "query",
        output: "order",
        about: "Put documents in order of how well they answer a query.",
        families: ["rerank"],
      },
    ],
  },
  {
    id: "evaluate",
    label: "Evaluate",
    about: "Label, score and judge text.",
    icon: Scale,
    medium: "scores",
    branches: [
      {
        id: "classify",
        label: "Classify",
        input: "text",
        output: "labels",
        about: "Sort text into a model's labels, with their probabilities.",
        families: ["rerank"],
      },
      {
        id: "score",
        label: "Score",
        input: "reply",
        output: "reward",
        about:
          "Score replies with a reward model, or compare two replies to one prompt.",
        families: ["reward"],
      },
      {
        id: "decide",
        label: "Decide",
        input: "text",
        output: "answers",
        about:
          "Ask yes-or-no and choice questions about a text and get answers with their confidence.",
        families: ["decision"],
      },
    ],
  },
  {
    id: "workbench",
    label: "Workbench",
    about: "Try prompts, schemas and settings on any text model.",
    icon: FlaskConical,
    medium: "text",
    branches: [
      {
        id: "prompt",
        label: "Prompt",
        input: "text",
        output: "text",
        about:
          "Send one prompt with your own sampling settings and see token probabilities. Diffusion language models run here.",
        families: [...TEXT, "diffusion-language"],
      },
      {
        id: "structure",
        label: "Structure",
        input: "schema",
        output: "JSON",
        about: "Check that a model fills in a JSON schema or a pattern.",
        families: TEXT,
      },
      {
        id: "tools",
        label: "Tools",
        input: "tools",
        output: "calls",
        about:
          "Offer function definitions and inspect the calls a model makes.",
        families: TEXT,
      },
      {
        id: "compare",
        label: "Compare",
        input: "prompt",
        output: "models",
        about:
          "Send one prompt to several models and read the replies side by side.",
        families: [...TEXT, "omni"],
      },
    ],
  },
];

export const branchKey = (studio: Studio, branch: Branch) =>
  `${studio.id}/${branch.id}`;

// The library filter for a key like "audio/speak": the families that can
// drive that branch, under the names Home gives it.
export function studioFilter(key: string) {
  const [studioId, branchId] = key.split("/");
  const studio = STUDIOS.find((s) => s.id === studioId);
  const branch = studio?.branches.find((b) => b.id === branchId);
  return studio && branch
    ? { label: `${studio.label}: ${branch.label}`, families: branch.families }
    : undefined;
}

// Whether a worker can drive a branch: one of its families, for a branch that
// takes images, a text generation model only if it reads them, for a sound
// branch, a model that makes that sound, and for an image branch, a model that
// does that task.
export const drives = (branch: Branch, worker: Worker) => {
  const family = workerFamily(worker);
  return (
    branch.families.includes(family) &&
    (!branch.images || family !== "llm" || readsImages(worker)) &&
    (!branch.sound || soundOf(worker) === branch.sound) &&
    (!branch.imageTask || doesImageTask(worker, branch.imageTask))
  );
};

// The pipeline tasks that make an image from a prompt, and that change one.
// Mirrors runs_image_task() in src/gateway.cpp.
const IMAGE_TASKS = { create: ["T2I", "TI2I"], edit: ["I2I", "TI2I"] };
export const doesImageTask = (
  worker:
    | { media_kind?: string; image_options?: { tasks?: string[] } | null }
    | Worker,
  task: "create" | "edit",
) =>
  worker.media_kind !== "video" &&
  (!Array.isArray(worker.image_options?.tasks) ||
    worker.image_options.tasks.some((t: string) =>
      IMAGE_TASKS[task].includes(t),
    ));

// What a model that answers /v1/audio/speech makes. Mirrors speech_options() in
// scripts/worker.py.
export const soundOf = (model: { speech?: { kind?: string } } | Worker) =>
  model.speech?.kind === "music" ? "music" : "speech";
