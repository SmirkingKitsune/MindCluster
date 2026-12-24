// Records from the microphone, for Transcribe and for dictation in Chat.
import { useEffect, useRef, useState } from "react";
import { decode, encodeWav } from "./wave";

// Ten readings a second, and as many as the waveform shows.
const EVERY = 100;
const SHOWN = 80;
type Recording = {
  media: MediaRecorder;
  stream: MediaStream;
  context: AudioContext;
  timer: ReturnType<typeof setInterval>;
  chunks: Blob[];
};

function close({ stream, context, timer }: Recording) {
  clearInterval(timer);
  stream.getTracks().forEach((track) => track.stop());
  context.close().catch(() => {});
}

export function useRecorder() {
  const [started, setStarted] = useState(0);
  // How loud each moment was, from 0 to 1, latest last.
  const [levels, setLevels] = useState<number[]>([]);
  const current = useRef<Recording | null>(null);
  const drop = () => {
    const recording = current.current;
    current.current = null;
    setStarted(0);
    if (!recording) return;
    recording.media.stop();
    close(recording);
  };
  useEffect(() => drop, []);

  async function start() {
    if (current.current) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      throw Error(
        "MindCluster can't use a microphone. Check that one is connected and that the system lets MindCluster use it.",
      );
    }
    const context = new AudioContext();
    const meter = context.createAnalyser();
    meter.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(meter);
    const samples = new Float32Array(meter.fftSize);
    const chunks: Blob[] = [];
    const media = new MediaRecorder(stream);
    media.ondataavailable = (e) => chunks.push(e.data);
    media.start();
    setLevels([]);
    setStarted(Date.now());
    const timer = setInterval(() => {
      meter.getFloatTimeDomainData(samples);
      const power = samples.reduce((sum, v) => sum + v * v, 0);
      // Speech is quiet beside full scale, so its level is drawn larger.
      const level = Math.min(1, Math.sqrt(power / samples.length) * 6);
      setLevels((all) => [...all, level].slice(-SHOWN));
    }, EVERY);
    current.current = { media, stream, context, timer, chunks };
  }

  // Ends the recording and gives it as 16 kHz WAV, which speech models read most
  // widely, whatever the recorder made.
  async function stop(): Promise<Uint8Array | null> {
    const recording = current.current;
    if (!recording) return null;
    current.current = null;
    setStarted(0);
    const { media, chunks } = recording;
    await new Promise((done) => {
      media.onstop = done;
      media.stop();
    });
    close(recording);
    try {
      const blob = new Blob(chunks, { type: media.mimeType });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return encodeWav((await decode(bytes, 16000)).samples, 16000);
    } catch {
      throw Error("The recording couldn't be read. Record it again.");
    }
  }

  return { started, levels, start, stop, drop };
}
