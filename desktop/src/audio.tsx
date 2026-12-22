import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Dices,
  FileAudio,
  Mic,
  Pause,
  Play,
  Repeat,
  SkipBack,
  Square,
  Volume2,
  VolumeX,
} from "lucide-react";
import { call, poll, reason, type App } from "./data";
import { Button, Copy, Field, Working } from "./ui";
import { STUDIOS, branchKey, soundOf, type Branch } from "./studios";
import {
  area,
  clock,
  decode,
  encodeWav,
  envelope,
  rulerStep,
  shrink,
  timecode,
  type Envelope,
} from "./wave";
import "./studio.css";
import "./audio.css";

const studio = STUDIOS.find((s) => s.id === "audio")!;
const ENDPOINT: Record<string, string> = {
  speak: "/v1/audio/speech",
  transcribe: "/v1/audio/transcriptions",
  compose: "/v1/audio/speech",
};
const EMPTY: Record<string, string> = {
  speak:
    "No deployed model can speak yet. Deploy a text-to-speech or omni model to use Speak.",
  transcribe:
    "No deployed model can transcribe yet. Deploy a speech recognition or omni model to use Transcribe.",
  compose:
    "No deployed model can compose yet. Deploy a music model, such as MiniMax Music 3 or YuE2, to use Compose.",
};
// How finely the editor draws a clip, and a take's thumbnail.
const POINTS = 720;
const THUMB = 36;
// Suggestions only: each model takes its own language names.
const LANGUAGES = [
  "Chinese",
  "English",
  "French",
  "German",
  "Italian",
  "Japanese",
  "Korean",
  "Portuguese",
  "Russian",
  "Spanish",
];
// Section tags music models read at the start of a line.
const SECTIONS = ["intro", "verse", "pre-chorus", "chorus", "bridge", "outro"];
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

// What a speech model takes, read from its pipeline at launch. kind: "music" for
// a model that makes songs. fields: the request fields it accepts, null for all.
// voices: the voices it names; empty when it speaks only in its default voice or
// an uploaded one; null when it names none.
type Speech = {
  kind?: string;
  fields: string[] | null;
  voices: string[] | null;
};
type Model = {
  id: string;
  endpoints: string[];
  availability: string;
  speech?: Speech;
};
// A clip the studio holds: its bytes for upload, a URL to play, and its shape.
type Sound = {
  url: string;
  bytes: Uint8Array;
  type: string;
  file: string;
  label: string;
  wave: Envelope;
  duration: number;
};
type Clip = Sound & { id: string; model: string; voice: string };
type Song = Sound & {
  id: string;
  model: string;
  style: string;
  lyrics: string;
  seed?: number;
};
type Segment = { start: number; end: number; text: string };
type Transcript = {
  id: string;
  source: string;
  sound: Sound;
  model: string;
  text: string;
  segments: Segment[];
};
// Asks an editor to play its clip from a moment: `n` tells one ask from the next.
type Cue = { url: string; at: number; n: number };

let made = 0;
const nextId = () => String(++made);

async function sound(
  bytes: Uint8Array,
  type: string,
  file: string,
  label: string,
): Promise<Sound> {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  try {
    const decoded = await decode(bytes, 8000);
    return {
      url,
      bytes,
      type,
      file,
      label,
      wave: envelope(decoded.samples, POINTS),
      duration: decoded.duration,
    };
  } catch {
    // The editor still plays what the browser can't decode for a shape.
    const wave = envelope(new Float32Array(0), POINTS);
    return { url, bytes, type, file, label, wave, duration: 0 };
  }
}

// A list item's name: the start of what was said.
const brief = (text: string) =>
  text.length > 80 ? text.slice(0, 79).trimEnd() + "…" : text;

// A file name from the start of what was said.
const fileName = (text: string, otherwise = "speech") =>
  (text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "") || otherwise) + ".wav";

// Music models make the same song for the same seed, so Compose picks a new one
// unless asked to repeat a take. Kept within what JSON numbers carry exactly.
const randomSeed = () => Math.floor(Math.random() * 2 ** 31);

export function AudioStudio({
  go,
  active,
  branch: wanted,
  visit,
}: Pick<App, "go"> & { active: boolean; branch?: string; visit: number }) {
  const [branch, setBranch] = useState(wanted ?? "speak");
  const [models, setModels] = useState<Model[]>();
  const [clips, setClips] = useState<Clip[]>([]);
  const [songs, setSongs] = useState<Song[]>([]);
  const [transcripts, setTranscripts] = useState<Transcript[]>([]);
  const [source, setSource] = useState<Sound>();
  // Each visit from Home opens the branch picked there, before it paints.
  const [seen, see] = useState(visit);
  if (visit !== seen) {
    see(visit);
    if (wanted) setBranch(wanted);
  }
  useEffect(() => {
    if (!active) return;
    return poll(
      () => call("models").then((list) => setModels(list?.data ?? [])),
      5000,
    );
  }, [active]);
  const open = studio.branches.find((b) => b.id === branch)!;
  // A clip's audio is freed once nothing in the studio holds it: Speak's takes,
  // Transcribe's source, or a transcript, which keeps its source to play.
  const free = (
    gone: Sound,
    held: {
      clips?: Clip[];
      source?: Sound;
      transcripts?: Transcript[];
    },
  ) => {
    const { clips: c = clips, transcripts: t = transcripts } = held;
    const s = "source" in held ? held.source : source;
    if (
      gone !== s &&
      !c.includes(gone as Clip) &&
      !t.some((x) => x.sound === gone)
    )
      URL.revokeObjectURL(gone.url);
  };
  const choose = (next: Sound | undefined) => {
    if (source && source !== next) free(source, { source: next });
    setSource(next);
  };
  const shown = (id: string) => active && branch === id;

  return (
    <div className="page audio">
      <header className="audio-head stack tight">
        <Button
          variant="ghost"
          className="audio-back"
          onClick={() => go("Home")}
        >
          <ArrowLeft size={15} />
          Studios
        </Button>
        <h1 className="display">Audio</h1>
        <p className="muted">{studio.about}</p>
      </header>
      <nav className="audio-branches" aria-label="Audio branches">
        {studio.branches.map((b) => (
          <button
            key={b.id}
            type="button"
            className="audio-branch"
            aria-current={b.id === branch ? "page" : undefined}
            aria-describedby={`audio-${b.id}-flow`}
            onClick={() => setBranch(b.id)}
          >
            <span className="audio-branch-name">{b.label}</span>
            <span
              className="audio-branch-flow"
              id={`audio-${b.id}-flow`}
              aria-hidden="true"
            >
              {b.view ? (
                <>
                  {b.input} <span className="audio-arrow">→</span> {b.output}
                </>
              ) : (
                <>Planned</>
              )}
            </span>
          </button>
        ))}
      </nav>
      <datalist id="audio-languages">
        {LANGUAGES.map((l) => (
          <option key={l} value={l} />
        ))}
      </datalist>
      <div hidden={branch !== "speak"}>
        <Speak
          models={models}
          go={go}
          shown={shown("speak")}
          clips={clips}
          add={(clip) => setClips((all) => [clip, ...all])}
          remove={(clip) => {
            const rest = clips.filter((c) => c !== clip);
            free(clip, { clips: rest });
            setClips(rest);
          }}
          transcribe={(clip) => {
            choose(clip);
            setBranch("transcribe");
          }}
        />
      </div>
      <div hidden={branch !== "compose"}>
        <Compose
          models={models}
          go={go}
          shown={shown("compose")}
          songs={songs}
          add={(song) => setSongs((all) => [song, ...all])}
          remove={(song) => {
            URL.revokeObjectURL(song.url);
            setSongs((all) => all.filter((x) => x !== song));
          }}
        />
      </div>
      <div hidden={branch !== "transcribe"}>
        <Transcribe
          models={models}
          go={go}
          shown={shown("transcribe")}
          source={source}
          choose={choose}
          transcripts={transcripts}
          add={(t) => setTranscripts((all) => [t, ...all])}
          remove={(t) => {
            const rest = transcripts.filter((x) => x !== t);
            free(t.sound, { transcripts: rest });
            setTranscripts(rest);
          }}
        />
      </div>
      {!open.view && <Planned branch={open} go={go} />}
    </div>
  );
}

function Planned({ branch, go }: { branch: Branch; go: App["go"] }) {
  return (
    <section className="audio-planned stack">
      <h2 className="title">{branch.label} is planned</h2>
      <p>{branch.about}</p>
      <div>
        <Button
          onClick={() => go("Library", { family: branchKey(studio, branch) })}
        >
          Model cards
          <ArrowUpRight size={15} />
        </Button>
      </div>
    </section>
  );
}

// The models the gateway serves for a branch, ready ones first. Speak and Compose
// share an endpoint, and each takes the models that make its kind of sound.
function useModels(models: Model[] | undefined, branch: string) {
  const sound = studio.branches.find((b) => b.id === branch)?.sound;
  const fit = (models ?? []).filter(
    (m) =>
      m.endpoints.includes(ENDPOINT[branch]) &&
      (!sound || soundOf(m) === sound),
  );
  const rank = (m: Model) => (m.availability === "ready" ? 0 : 1);
  return fit.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

function ModelPicker({
  models,
  branch,
  value,
  set,
  go,
}: {
  models: Model[] | undefined;
  branch: string;
  value: string;
  set: (id: string) => void;
  go: App["go"];
}) {
  const fit = useModels(models, branch);
  const chosen = fit.some((m) => m.id === value) ? value : (fit[0]?.id ?? "");
  useEffect(() => {
    if (chosen !== value) set(chosen);
  }, [chosen, value]);
  if (!models) return <Working>Finding models</Working>;
  if (!fit.length)
    return (
      <div className="audio-empty stack">
        <p>{EMPTY[branch]}</p>
        <div>
          <Button onClick={() => go("Library", { family: `audio/${branch}` })}>
            Model cards
            <ArrowUpRight size={15} />
          </Button>
        </div>
      </div>
    );
  return (
    <Field label="Model">
      <select
        className="in"
        value={chosen}
        onChange={(e) => set(e.target.value)}
      >
        {fit.map((m) => (
          <option key={m.id} value={m.id}>
            {m.id}
            {m.availability === "sleeping"
              ? " (asleep, wakes when used)"
              : m.availability === "loading"
                ? " (loading)"
                : ""}
          </option>
        ))}
      </select>
    </Field>
  );
}

// The take an output panel shows: the chosen one, else the newest.
function useChosen<T extends { id: string }>(takes: T[]) {
  const [chosen, choose] = useState("");
  const current = takes.find((t) => t.id === chosen) ?? takes[0];
  return [current, choose] as const;
}

function Speak({
  models,
  go,
  shown,
  clips,
  add,
  remove,
  transcribe,
}: {
  models: Model[] | undefined;
  go: App["go"];
  shown: boolean;
  clips: Clip[];
  add: (clip: Clip) => void;
  remove: (clip: Clip) => void;
  transcribe: (clip: Clip) => void;
}) {
  const [model, setModel] = useState("");
  const [text, setText] = useState("");
  const [voice, setVoice] = useState("");
  const [language, setLanguage] = useState("");
  const [instructions, setInstructions] = useState("");
  const [speed, setSpeed] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [current, choose] = useChosen(clips);
  // Only what the chosen model takes is shown and sent.
  const options = models?.find((m) => m.id === model)?.speech;
  const takes = (field: string) =>
    !options?.fields || options.fields.includes(field);
  const named = options?.voices;
  const voiced = takes("voice") && named?.length !== 0;
  const spoken = !voiced
    ? ""
    : named && !named.includes(voice.trim())
      ? ""
      : voice.trim();

  async function speak(event?: FormEvent) {
    event?.preventDefault();
    if (!model || !text.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const said = text.trim();
      const reply = await call("speech", {
        model,
        input: said,
        voice: spoken,
        language: takes("language") ? language.trim() : undefined,
        instructions: takes("instructions") ? instructions.trim() : undefined,
        speed:
          !takes("speed") || Number(speed) === 1 ? undefined : Number(speed),
        response_format: "wav",
      });
      const clip = await sound(reply.audio, reply.type, fileName(said), said);
      const id = nextId();
      add({ ...clip, id, model, voice: spoken });
      choose(id);
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="audio-layout">
      <form className="audio-input stack wide" onSubmit={speak}>
        <ModelPicker
          models={models}
          branch="speak"
          value={model}
          set={setModel}
          go={go}
        />
        <Field label="Text to read">
          <textarea
            className="in prose"
            rows={6}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) speak();
            }}
          />
        </Field>
        {(voiced || takes("language")) && (
          <div className="audio-fields">
            {voiced && (
              <Field label="Voice">
                {named ? (
                  <select
                    className="in"
                    value={spoken}
                    onChange={(e) => setVoice(e.target.value)}
                  >
                    <option value="">Model default</option>
                    {named
                      .filter((v) => v.toLowerCase() !== "default")
                      .map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                  </select>
                ) : (
                  <input
                    className="in"
                    value={voice}
                    placeholder="Model default"
                    onChange={(e) => setVoice(e.target.value)}
                  />
                )}
              </Field>
            )}
            {takes("language") && (
              <Field label="Language">
                <input
                  className="in"
                  list="audio-languages"
                  value={language}
                  placeholder="Automatic"
                  onChange={(e) => setLanguage(e.target.value)}
                />
              </Field>
            )}
          </div>
        )}
        {takes("voice") && named?.length === 0 && (
          <p className="audio-note muted">
            This model speaks in its default voice. It can also copy a voice
            from a recording, which Speak doesn’t offer yet.
          </p>
        )}
        {takes("speed") && (
          <Field label="Speed">
            <span className="audio-fader">
              <input
                type="range"
                min="0.25"
                max="4"
                step="0.05"
                value={speed}
                onChange={(e) => setSpeed(e.target.value)}
              />
              <output aria-hidden="true">{Number(speed).toFixed(2)}×</output>
            </span>
          </Field>
        )}
        {takes("instructions") && (
          <div className="stack tight">
            <Field label="How to say it">
              <input
                className="in"
                value={instructions}
                placeholder="Calm and unhurried, for example"
                aria-describedby="audio-instructions-note"
                onChange={(e) => setInstructions(e.target.value)}
              />
            </Field>
            <span className="audio-note muted" id="audio-instructions-note">
              Only some models follow this.
            </span>
          </div>
        )}
        {error && (
          <p className="bad" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <Button
            type="submit"
            variant="primary"
            disabled={!model || !text.trim() || busy}
          >
            {busy ? "Speaking" : "Speak"}
          </Button>
          {busy ? (
            <Working>Waiting for the model</Working>
          ) : (
            <span className="audio-note muted">
              <kbd>Ctrl</kbd> <kbd>Enter</kbd>
            </span>
          )}
        </div>
      </form>
      <section className="audio-output" aria-label="Clips">
        {current ? (
          <>
            <Take
              title={current.label}
              meta={
                current.model + (current.voice && `, voice ${current.voice}`)
              }
            >
              <Editor key={current.id} sound={current} active={shown} />
              <div className="row">
                <a
                  className="lt-btn lt-btn-secondary lt-btn-sm"
                  href={current.url}
                  download={current.file}
                >
                  Save
                </a>
                <Button size="sm" onClick={() => transcribe(current)}>
                  Send to Transcribe
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="push"
                  onClick={() => remove(current)}
                >
                  Remove
                </Button>
              </div>
            </Take>
            <Takes
              takes={clips}
              current={current}
              choose={choose}
              name={(c) => c.label}
              meta={(c) => c.model}
            />
          </>
        ) : (
          <Blank>
            Write something and choose Speak. Clips stay here until you close
            MindCluster.
          </Blank>
        )}
      </section>
    </div>
  );
}

function Compose({
  models,
  go,
  shown,
  songs,
  add,
  remove,
}: {
  models: Model[] | undefined;
  go: App["go"];
  shown: boolean;
  songs: Song[];
  add: (song: Song) => void;
  remove: (song: Song) => void;
}) {
  const [model, setModel] = useState("");
  const [style, setStyle] = useState("");
  const [lyrics, setLyrics] = useState("");
  const [seed, setSeed] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [current, choose] = useChosen(songs);
  const sheet = useRef<HTMLTextAreaElement>(null);
  // When the song in progress was asked for, and a tick to show how long it's been.
  const [started, setStarted] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [busy]);
  const fields = models?.find((m) => m.id === model)?.speech?.fields;
  const seeded = !fields || fields.includes("seed");
  const ready = !!model && !!style.trim() && !!lyrics.trim() && !busy;

  // Puts a section tag on its own line at the cursor, after a blank line.
  function section(tag: string) {
    const box = sheet.current;
    const at = box ? box.selectionStart : lyrics.length;
    const before = lyrics.slice(0, at);
    const gap = !before
      ? ""
      : before.endsWith("\n\n")
        ? ""
        : before.endsWith("\n")
          ? "\n"
          : "\n\n";
    const added = `${gap}[${tag}]\n`;
    setLyrics(before + added + lyrics.slice(at));
    const caret = before.length + added.length;
    requestAnimationFrame(() => {
      box?.focus();
      box?.setSelectionRange(caret, caret);
    });
  }

  async function compose(event?: FormEvent) {
    event?.preventDefault();
    if (!ready) return;
    setBusy(true);
    setStarted(Date.now());
    setNow(Date.now());
    setError("");
    try {
      const sung = lyrics.trim();
      const styled = style.trim();
      const take = !seeded
        ? undefined
        : seed.trim()
          ? Number(seed)
          : randomSeed();
      if (take !== undefined && !(Number.isSafeInteger(take) && take >= 0))
        throw Error("The seed must be a whole number of 0 or more.");
      // The speech route carries songs: lyrics as the input, the style as the
      // instructions.
      const reply = await call("speech", {
        model,
        input: sung,
        instructions: styled,
        seed: take,
        response_format: "wav",
      });
      const song = await sound(
        reply.audio,
        reply.type,
        fileName(styled, "song"),
        styled,
      );
      const id = nextId();
      add({ ...song, id, model, style: styled, lyrics: sung, seed: take });
      choose(id);
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="audio-layout">
      <form className="audio-input stack wide" onSubmit={compose}>
        <ModelPicker
          models={models}
          branch="compose"
          value={model}
          set={setModel}
          go={go}
        />
        <Field label="Style">
          <input
            className="in"
            value={style}
            placeholder="Warm indie folk, acoustic guitar, soft female vocals, for example"
            onChange={(e) => setStyle(e.target.value)}
          />
        </Field>
        <div className="stack tight">
          <Field label="Lyrics">
            <textarea
              ref={sheet}
              className="in prose audio-sheet"
              rows={10}
              value={lyrics}
              aria-describedby="audio-lyrics-note"
              onChange={(e) => setLyrics(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) compose();
              }}
            />
          </Field>
          <div
            className="audio-tags"
            role="group"
            aria-label="Add a section"
            aria-describedby="audio-lyrics-note"
          >
            {SECTIONS.map((tag) => (
              <button
                key={tag}
                type="button"
                className="audio-tag"
                aria-label={`Add [${tag}]`}
                onClick={() => section(tag)}
              >
                [{tag}]
              </button>
            ))}
          </div>
          <span className="audio-note muted" id="audio-lyrics-note">
            Each section tag goes on its own line, above the lines it names.
          </span>
        </div>
        {seeded && (
          <div className="stack tight">
            <div className="audio-seed-row">
              <Field label="Seed">
                <input
                  className="in audio-seed"
                  type="number"
                  min="0"
                  step="1"
                  value={seed}
                  placeholder="New each time"
                  aria-describedby="audio-seed-note"
                  onChange={(e) => setSeed(e.target.value)}
                />
              </Field>
              <Button
                aria-label="Pick a seed"
                title="Pick a seed"
                onClick={() => setSeed(String(randomSeed()))}
              >
                <Dices size={15} />
              </Button>
            </div>
            <span className="audio-note muted" id="audio-seed-note">
              The same seed, style and lyrics make the same song.
            </span>
          </div>
        )}
        {error && (
          <p className="bad" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <Button type="submit" variant="primary" disabled={!ready}>
            {busy ? "Composing" : "Compose"}
          </Button>
          {busy && (
            <Working>
              Composing. A song can take several times its length to make.
              {/* Read once, not every second. */}
              <span className="muted" aria-hidden="true">
                {clock((now - started) / 1000)}
              </span>
            </Working>
          )}
        </div>
      </form>
      <section className="audio-output" aria-label="Songs">
        {current ? (
          <>
            <Take
              title={current.style}
              meta={
                current.model +
                (current.seed !== undefined ? `, seed ${current.seed}` : "")
              }
            >
              <Editor key={current.id} sound={current} active={shown} />
              <details className="audio-lyrics">
                <summary>Lyrics</summary>
                <p>{current.lyrics}</p>
              </details>
              <div className="row">
                <a
                  className="lt-btn lt-btn-secondary lt-btn-sm"
                  href={current.url}
                  download={current.file}
                >
                  Save
                </a>
                <Button
                  size="sm"
                  onClick={() => {
                    setStyle(current.style);
                    setLyrics(current.lyrics);
                    if (current.seed !== undefined)
                      setSeed(String(current.seed));
                  }}
                >
                  Edit and redo
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="push"
                  onClick={() => remove(current)}
                >
                  Remove
                </Button>
              </div>
            </Take>
            <Takes
              takes={songs}
              current={current}
              choose={choose}
              name={(s) => s.style}
              meta={(s) =>
                s.model + (s.seed !== undefined ? `, seed ${s.seed}` : "")
              }
            />
          </>
        ) : (
          <Blank>
            Describe a style, write the lyrics and choose Compose. Songs stay
            here until you close MindCluster.
          </Blank>
        )}
      </section>
    </div>
  );
}

function Transcribe({
  models,
  go,
  shown,
  source,
  choose,
  transcripts,
  add,
  remove,
}: {
  models: Model[] | undefined;
  go: App["go"];
  shown: boolean;
  source: Sound | undefined;
  choose: (sound: Sound | undefined) => void;
  transcripts: Transcript[];
  add: (t: Transcript) => void;
  remove: (t: Transcript) => void;
}) {
  const [model, setModel] = useState("");
  const [language, setLanguage] = useState("");
  const [prompt, setPrompt] = useState("");
  const [timestamps, setTimestamps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const [started, setStarted] = useState(0);
  const [, tick] = useState(0);
  // Where the source is playing, so its transcript can follow along.
  const [heard, setHeard] = useState(0);
  const [cue, setCue] = useState<Cue>();
  useEffect(() => {
    if (!started) return;
    const timer = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(timer);
  }, [started]);
  useEffect(() => () => recorder.current?.stop(), []);

  // Plays a transcript's clip from a moment, in the editor above.
  function listen(t: Transcript, at: number) {
    if (t.sound !== source) {
      choose(t.sound);
      setHeard(0);
    }
    setCue({ url: t.sound.url, at, n: Date.now() });
  }

  async function load(file: File | undefined) {
    if (!file) return;
    setError("");
    const bytes = new Uint8Array(await file.arrayBuffer());
    choose(await sound(bytes, file.type || "audio/wav", file.name, file.name));
  }

  async function record() {
    setError("");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError(
        "MindCluster can't use a microphone. Check that one is connected and that the system lets MindCluster use it.",
      );
      return;
    }
    const media = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    media.ondataavailable = (e) => chunks.push(e.data);
    media.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      try {
        // Speech models read 16 kHz WAV most widely, whatever the recorder made.
        const blob = new Blob(chunks, { type: media.mimeType });
        const { samples } = await decode(
          new Uint8Array(await blob.arrayBuffer()),
          16000,
        );
        const at = new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });
        choose(
          await sound(
            encodeWav(samples, 16000),
            "audio/wav",
            "recording.wav",
            `Recording at ${at}`,
          ),
        );
      } catch {
        setError("The recording couldn't be read. Record it again.");
      }
    };
    media.start();
    recorder.current = media;
    setStarted(Date.now());
  }

  function stop() {
    recorder.current?.stop();
    recorder.current = null;
    setStarted(0);
  }

  async function transcribe(event: FormEvent) {
    event.preventDefault();
    if (!model || !source || busy) return;
    setBusy(true);
    setError("");
    try {
      const reply = await call("transcribe", {
        model,
        language: language.trim(),
        prompt: prompt.trim(),
        response_format: timestamps ? "verbose_json" : "json",
        file: { name: source.file, type: source.type, data: source.bytes },
      });
      add({
        id: nextId(),
        source: source.label,
        sound: source,
        model,
        text: String(reply?.text ?? "").trim(),
        segments: Array.isArray(reply?.segments) ? reply.segments : [],
      });
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="audio-layout">
      <form className="audio-input stack wide" onSubmit={transcribe}>
        <ModelPicker
          models={models}
          branch="transcribe"
          value={model}
          set={setModel}
          go={go}
        />
        <div
          className="audio-drop stack"
          data-over={over}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            load(e.dataTransfer.files[0]);
          }}
        >
          {started ? (
            <p className="audio-recording" role="status">
              <span className="audio-rec-dot" aria-hidden="true" />
              Recording
              {/* Announced once, not every second. */}
              <span aria-hidden="true">
                {clock((Date.now() - started) / 1000)}
              </span>
            </p>
          ) : source ? (
            <div className="stack">
              <p className="audio-said">{source.label}</p>
              <Editor
                key={source.url}
                sound={source}
                active={shown}
                cue={cue}
                onTime={setHeard}
              />
            </div>
          ) : (
            <p className="muted">
              Drop an audio file here, choose one, or record from your
              microphone.
            </p>
          )}
          <div className="row">
            <input
              ref={picker}
              type="file"
              accept="audio/*"
              aria-label="Audio file"
              hidden
              onChange={(e) => {
                load(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <Button
              size="sm"
              disabled={!!started}
              onClick={() => picker.current?.click()}
            >
              <FileAudio size={14} />
              Choose a file
            </Button>
            {started ? (
              <Button size="sm" onClick={stop}>
                <Square size={13} />
                Stop
              </Button>
            ) : (
              <Button size="sm" onClick={record}>
                <Mic size={14} />
                Record
              </Button>
            )}
            {source && !started && (
              <Button
                size="sm"
                variant="ghost"
                className="push"
                onClick={() => choose(undefined)}
              >
                Clear
              </Button>
            )}
          </div>
        </div>
        <div className="audio-fields">
          <Field label="Language">
            <input
              className="in"
              list="audio-languages"
              value={language}
              placeholder="Automatic"
              onChange={(e) => setLanguage(e.target.value)}
            />
          </Field>
          <Field label="Words to expect">
            <input
              className="in"
              value={prompt}
              placeholder="Names and terms in the clip"
              onChange={(e) => setPrompt(e.target.value)}
            />
          </Field>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={timestamps}
            onChange={(e) => setTimestamps(e.target.checked)}
          />
          Timestamps, where the model gives them
        </label>
        {error && (
          <p className="bad" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <Button
            type="submit"
            variant="primary"
            disabled={!model || !source || busy || !!started}
          >
            {busy ? "Transcribing" : "Transcribe"}
          </Button>
          {busy && <Working>Waiting for the model</Working>}
        </div>
      </form>
      <section className="audio-output" aria-label="Transcripts">
        {transcripts.length ? (
          <ul className="audio-list">
            {transcripts.map((t) => (
              <li key={t.id}>
                <article
                  className="audio-item stack"
                  aria-label={brief(t.source)}
                >
                  <p className="audio-meta muted">
                    {t.source}, {t.model}
                  </p>
                  {/* The lines hold the same words as the text, so either shows. */}
                  {t.segments.length > 0 ? (
                    <ol
                      className="audio-segments"
                      aria-label="Lines, each plays from its start"
                    >
                      {t.segments.map((s, i) => {
                        const live =
                          t.sound === source &&
                          heard >= s.start &&
                          heard < s.end;
                        return (
                          <li key={i}>
                            <button
                              type="button"
                              className="audio-segment"
                              aria-current={live || undefined}
                              onClick={() => listen(t, s.start)}
                            >
                              <span className="audio-stamp">
                                {clock(s.start)}
                              </span>
                              <span>{String(s.text).trim()}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  ) : t.text ? (
                    <p className="audio-text">{t.text}</p>
                  ) : (
                    <p className="muted">The model heard no speech.</p>
                  )}
                  <div className="row">
                    <Copy text={t.text} />
                    <Button size="sm" onClick={() => listen(t, 0)}>
                      <Play size={13} />
                      Play the clip
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="push"
                      onClick={() => remove(t)}
                    >
                      Remove
                    </Button>
                  </div>
                </article>
              </li>
            ))}
          </ul>
        ) : (
          <Blank>
            Choose or record a clip, then Transcribe. Transcripts stay here
            until you close MindCluster.
          </Blank>
        )}
      </section>
    </div>
  );
}

// Where takes will appear, before there are any: an empty editor screen.
function Blank({ children }: { children: ReactNode }) {
  return (
    <div className="audio-blank">
      <div className="audio-blank-screen" aria-hidden="true" />
      <p className="muted">{children}</p>
    </div>
  );
}

// The take open in the editor, named by what it says or how it sounds.
function Take({
  title,
  meta,
  children,
}: {
  title: string;
  meta: string;
  children: ReactNode;
}) {
  return (
    <article className="audio-take stack" aria-label={brief(title)}>
      <header className="audio-take-head">
        <p className="audio-said">{title}</p>
        <p className="audio-meta muted">{meta}</p>
      </header>
      {children}
    </article>
  );
}

// Every take, newest first, each with its shape and length. Choosing one opens
// it in the editor.
function Takes<T extends Sound & { id: string }>({
  takes,
  current,
  choose,
  name,
  meta,
}: {
  takes: T[];
  current: T;
  choose: (id: string) => void;
  name: (take: T) => string;
  meta: (take: T) => string;
}) {
  const heading = useId();
  return (
    <section className="audio-takes" aria-labelledby={heading}>
      <h2 className="audio-takes-title" id={heading}>
        Takes <span className="muted">{takes.length}</span>
      </h2>
      <ul>
        {takes.map((take) => (
          <li key={take.id}>
            <button
              type="button"
              className="audio-row"
              aria-current={take === current || undefined}
              onClick={() => choose(take.id)}
            >
              <span className="audio-row-name">
                <span className="audio-row-title">{brief(name(take))}</span>
                <span className="audio-meta muted">{meta(take)}</span>
              </span>
              <svg
                className="audio-thumb"
                viewBox={`0 0 ${THUMB} 100`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path d={area(shrink(take.wave.peak, THUMB))} />
              </svg>
              <span className="audio-row-length">{clock(take.duration)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// A clip in an audio editor's view: a time ruler over its shape, a playhead,
// and transport controls. The shape is the position control: click or drag to
// move, arrow keys to step, Space to play.
function Editor({
  sound,
  active,
  cue,
  onTime,
}: {
  sound: Sound;
  active: boolean;
  cue?: Cue;
  onTime?: (seconds: number) => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const clip = "audio-played-" + useId().replace(/[^a-zA-Z0-9]/g, "");
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(sound.duration);
  const [hover, setHover] = useState<number | null>(null);
  const [loop, setLoop] = useState(false);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const told = useRef(-1);
  const shape = useMemo(
    () => ({ peak: area(sound.wave.peak), rms: area(sound.wave.rms) }),
    [sound],
  );
  const width = sound.wave.peak.length || 1;

  // Reports the position at most ten times a second.
  const show = (at: number) => {
    setTime(at);
    if (onTime && Math.abs(at - told.current) >= 0.1) {
      told.current = at;
      onTime(at);
    }
  };
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const follow = () => {
      show(audio.current?.currentTime ?? 0);
      frame = requestAnimationFrame(follow);
    };
    frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  useEffect(() => {
    const a = audio.current;
    if (!a) return;
    a.defaultPlaybackRate = a.playbackRate = rate;
    a.volume = volume;
    a.muted = muted;
    a.loop = loop;
  }, [rate, volume, muted, loop]);
  // A hidden branch, or another view, stops playing.
  useEffect(() => {
    if (!active) audio.current?.pause();
  }, [active]);
  useEffect(() => {
    if (!cue || cue.url !== sound.url) return;
    seek(cue.at);
    audio.current?.play().catch(() => setPlaying(false));
  }, [cue?.n]);

  const seek = (to: number) => {
    const a = audio.current;
    if (!a || !length) return;
    a.currentTime = Math.max(0, Math.min(length, to));
    show(a.currentTime);
  };
  const toggle = () => {
    const a = audio.current;
    if (!a) return;
    if (a.paused) a.play().catch(() => setPlaying(false));
    else a.pause();
  };
  const at = (x: number, box: DOMRect) =>
    Math.max(0, Math.min(1, (x - box.left) / box.width)) * length;
  const share = (seconds: number) =>
    length ? `${(Math.min(seconds, length) / length) * 100}%` : "0%";
  const step = rulerStep(length, 8);
  const marks = length
    ? Array.from({ length: Math.floor(length / step) + 1 }, (_, i) => i * step)
    : [0];
  const mark = (t: number) => (step < 1 ? timecode(t) : clock(t));

  return (
    <div className="audio-editor">
      <div className="audio-screen">
        <div className="audio-ruler" aria-hidden="true">
          {marks.map((t) => (
            <span key={t} className="audio-mark" style={{ left: share(t) }}>
              {length && t / length > 0.92 ? "" : mark(t)}
            </span>
          ))}
        </div>
        <div
          className="audio-wave"
          role="slider"
          tabIndex={0}
          aria-label="Position"
          aria-valuemin={0}
          aria-valuemax={Math.round(length * 10) / 10}
          aria-valuenow={Math.round(time * 10) / 10}
          aria-valuetext={`${clock(time)} of ${clock(length)}`}
          onKeyDown={(e) => {
            if (e.key === " " || e.key === "k") {
              e.preventDefault();
              toggle();
              return;
            }
            const moves: Record<string, number> = {
              ArrowLeft: time - 1,
              ArrowDown: time - 1,
              ArrowRight: time + 1,
              ArrowUp: time + 1,
              PageDown: time - 5,
              PageUp: time + 5,
              Home: 0,
              End: length,
            };
            if (!(e.key in moves)) return;
            e.preventDefault();
            seek(moves[e.key]);
          }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            seek(at(e.clientX, e.currentTarget.getBoundingClientRect()));
          }}
          onPointerMove={(e) => {
            const t = at(e.clientX, e.currentTarget.getBoundingClientRect());
            setHover(t);
            if (e.buttons) seek(t);
          }}
          onPointerLeave={() => setHover(null)}
        >
          <svg
            viewBox={`0 0 ${width} 100`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <defs>
              <clipPath id={clip}>
                <rect
                  width={length ? (Math.min(time, length) / length) * width : 0}
                  height="100"
                />
              </clipPath>
            </defs>
            <line className="audio-axis" x1="0" x2={width} y1="50" y2="50" />
            <path className="audio-peak" d={shape.peak} />
            <path className="audio-rms" d={shape.rms} />
            <g clipPath={`url(#${clip})`}>
              <path className="audio-peak audio-played" d={shape.peak} />
              <path className="audio-rms audio-played" d={shape.rms} />
            </g>
          </svg>
        </div>
        <span
          className="audio-playhead"
          style={{ left: share(time) }}
          aria-hidden="true"
        />
        {hover !== null && (
          <span
            className="audio-hover"
            style={{ left: share(hover) }}
            data-flip={length > 0 && hover / length > 0.8}
            aria-hidden="true"
          >
            <span>{timecode(hover)}</span>
          </span>
        )}
      </div>
      <div className="audio-transport">
        <div className="audio-deck">
          <button
            type="button"
            className="audio-key"
            aria-label="Back to start"
            title="Back to start"
            onClick={() => seek(0)}
          >
            <SkipBack size={15} />
          </button>
          <button
            type="button"
            className="audio-play"
            aria-label={playing ? "Pause" : "Play"}
            onClick={toggle}
          >
            {playing ? <Pause size={17} /> : <Play size={17} />}
          </button>
          <button
            type="button"
            className="audio-key"
            aria-label="Loop"
            title="Loop"
            aria-pressed={loop}
            onClick={() => setLoop(!loop)}
          >
            <Repeat size={15} />
          </button>
        </div>
        <p className="audio-clock">
          <span className="audio-now">{timecode(time)}</span>
          <span className="audio-total"> / {timecode(length)}</span>
        </p>
        <div className="audio-mix">
          <select
            className="audio-rate"
            aria-label="Playback speed"
            value={rate}
            onChange={(e) => setRate(Number(e.target.value))}
          >
            {RATES.map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </select>
          <button
            type="button"
            className="audio-key"
            aria-label="Mute"
            title="Mute"
            aria-pressed={muted}
            onClick={() => setMuted(!muted)}
          >
            {muted || volume === 0 ? (
              <VolumeX size={15} />
            ) : (
              <Volume2 size={15} />
            )}
          </button>
          <input
            className="audio-volume"
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={muted ? 0 : volume}
            aria-label="Volume"
            onChange={(e) => {
              setVolume(Number(e.target.value));
              setMuted(false);
            }}
          />
        </div>
      </div>
      <audio
        ref={audio}
        src={sound.url}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          show(length);
        }}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setLength(d);
        }}
        onSeeked={(e) => show(e.currentTarget.currentTime)}
      />
    </div>
  );
}
