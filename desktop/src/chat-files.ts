// Files for a chat message: reading what was chosen, dropped or pasted, and making an
// image smaller.
import { LIMITS, type Attached } from "./chat-model";

let read = 0;
// What models take as they are. Other images the window can show become PNG.
const KEPT = ["image/png", "image/jpeg", "image/webp", "image/gif"];

async function redraw(blob: Blob, side: number, type: string) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  const [width, height] = [bitmap.width, bitmap.height].map((n) =>
    Math.max(1, Math.round(n * scale)),
  );
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d")!;
  if (type === "image/jpeg") {
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return canvas.convertToBlob({ type, quality: 0.9 });
}

const imageOf = (name: string, blob: Blob): Attached => ({
  id: `file-${++read}`,
  kind: "image",
  name,
  size: blob.size,
  blob,
  url: URL.createObjectURL(blob),
});

// Reads a file as an image or as text, or says why a message can't carry it.
export async function readFile(file: File): Promise<Attached> {
  const name = file.name || "Pasted image";
  if (file.type.startsWith("image/")) {
    const kept = KEPT.includes(file.type);
    const blob = kept
      ? file
      : await redraw(file, Infinity, "image/png").catch(() => null);
    if (blob && blob.size > LIMITS.image)
      throw Error(`${name} is larger than 20 MB.`);
    if (blob) return imageOf(name, blob);
  }
  if (file.size > LIMITS.text)
    throw Error(
      `${name} can’t be added. Add images up to 20 MB, or text files up to 200 KB.`,
    );
  try {
    const bytes = await file.arrayBuffer();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw Error();
    return {
      id: `file-${++read}`,
      kind: "text",
      name,
      size: file.size,
      text,
    };
  } catch {
    throw Error(`${name} isn’t an image or a text file.`);
  }
}

// Whether a message can carry these files, or why it can't.
export function tooMany(files: Attached[]) {
  const images = files.filter((file) => file.kind === "image");
  if (images.length > LIMITS.images)
    return `A message can carry up to ${LIMITS.images} images.`;
  if (images.reduce((sum, file) => sum + file.size, 0) > LIMITS.message)
    return "The images in one message can total up to 40 MB.";
  return "";
}

export const dataUrl = (blob: Blob) =>
  new Promise<string>((resolve, fail) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => fail(Error("An image couldn’t be read."));
    reader.readAsDataURL(blob);
  });

// A copy of an image at most 1024 pixels long, and at most half as long as it was.
export async function smaller(file: Attached): Promise<Attached> {
  if (file.kind !== "image" || !file.blob) return file;
  const bitmap = await createImageBitmap(file.blob);
  const side = Math.min(1024, Math.max(bitmap.width, bitmap.height) / 2);
  bitmap.close();
  return imageOf(file.name, await redraw(file.blob, side, "image/jpeg"));
}
