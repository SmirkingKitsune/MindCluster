// How the gateway reads a worker's family and whether it takes images, for the
// app. Pure, so the studio catalog's unit test can load it without a window.
import type { Worker } from "./data";

// Vision-language models had a family of their own, "vlm", until vision was read
// from the checkpoint. Workers deployed then still say so.
export const familyOf = (family: string) => (family === "vlm" ? "llm" : family);

// The family a worker was deployed with. Mirrors declared_family() in
// src/gateway.cpp.
const declared = (worker: Worker): string =>
  worker.card?.family ??
  worker.family ??
  (worker.chat_capable === false ? "" : "llm");

// The family the gateway routes a worker by. Mirrors family().
export const workerFamily = (worker: Worker) => familyOf(declared(worker));

/** Whether a worker takes images: its checkpoint has a vision encoder. Mirrors
 * reads_images(). */
export function readsImages(worker: Worker) {
  const family = declared(worker);
  if (family === "omni") return true;
  return typeof worker.vision === "boolean" ? worker.vision : family === "vlm";
}
