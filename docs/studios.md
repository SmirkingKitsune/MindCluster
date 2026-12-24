# Studios

Home in the desktop app is organized around studios rather than model families. A studio is a working surface named for the medium it works with: chat, audio, image, video and so on. A studio's branches are the same studio set up for a different input. The Audio studio takes text when it speaks, lyrics when it composes and a recording when it transcribes, and all three share its editor, recorder and takes. Building a branch should mostly mean adding an input to its studio, not writing a new page.

Model families still exist. The library, card checks, the gateway and worker launch use them. Each branch names the families that can drive it, and Home's **Model cards** button opens the library filtered to them. Studios cross family lines: an omni model can drive Chat Talk, Audio Speak and Audio Transcribe. Language and vision-language models share one family, text generation (`llm`), and whether a model reads images comes from its checkpoint. A branch that takes images counts only the text generation models that read them, as the gateway does.

Agents, two Chat branches (Type and Attach), three Audio branches (Speak, Transcribe and Compose) and two Image branches (Create and Edit) are built. Everything else on this page is planned. `desktop/src/studios.ts` holds the same catalog that Home draws, and `desktop/studios.test.cjs` checks it against the families in `scripts/cards.py`.

In the tables, **Gateway** says whether MindCluster's gateway (`src/gateway.cpp`) already routes what the branch needs.

## Chat

Talk with a model in a saved conversation.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Type (built) | text → text | llm | `/v1/responses` | Yes |
| Attach (built) | images or text files with text → text | llm that reads images, or any llm for text files | `/v1/responses` | Yes. Video and audio no |
| Talk | live voice → voice | omni | SGLang-Omni `/v1/realtime` (WebSocket) | No |

Type and Attach are one thread and one composer. Attach keeps the composer's file tray open and lists only the models that read images, when there are any. A message carries up to 8 images of up to 20 MB each and 40 MB in all, and text files of up to 200 KB each, which go in as text. If an image is more than the model's context has room for, the reply offers to send a smaller copy.

A strip on each reply shows where its time went: waiting, thinking, tools and writing. Thinking and tool calls open from their labels. The model menu lists the levels of thinking a model takes, and Off when it can stop thinking. Workers read these from the model's chat template at launch, along with whether it can call tools, so redeploy or restart a text model started by an earlier version to see them.

The **+** menu lists the tools of the MCP servers added under Agents. They're off in every new chat, and each call waits for an answer: run it once, allow that tool in this chat, or don't run it. What you allow lasts until the app closes and is never saved. A model can make 4 calls at a time, over 8 rounds a message.

Dictation writes speech into the message with a deployed speech recognition model. A GPU runs one deployed model at a time, so next to a chat model it needs another GPU or another peer. History finds chats by title, and can pin, rename and delete them. Private chats keep their messages, images and tool results in the window and store nothing.

Talk is a call surface on the same thread: server voice activity detection, interruption, and replies spoken by a model with a speech stage, such as Qwen3-Omni or MiniCPM-o.

## Agents

Give a model instructions, tools and a schedule.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Ask (built) | you → agent | llm | `/admin/agents` | Yes |
| Schedule (built) | routine → agent | llm | `/admin/agents` | Yes |
| Contact (built) | agent → agent | llm | `/admin/agents` | Yes |

All three open the Agents view. See [Agents and automation](../README.md#agents-and-automation).

## Workbench

Try prompts, schemas and settings on any text model.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Prompt | text → text, one shot | llm, diffusion-language | `/v1/completions`, `/generate` | Yes |
| Structure | text and a schema → JSON | llm | `/v1/chat/completions` with `response_format` | Yes |
| Tools | text and tool definitions → tool calls | llm | `/v1/chat/completions` with `tools` | Yes |
| Compare | one prompt → replies from several models | llm, omni | Any of the above | Yes |

Prompt exposes sampling settings and token probabilities. Diffusion language models, which only answer `/generate`, live here rather than in Chat.

## Audio

Make and transcribe speech and music. Runs on SGLang-Omni.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Speak (built) | text → speech | tts, omni, audio | `/v1/audio/speech`, `/v1/audio/voices`, `/v1/audio/speech/stream` (WebSocket) | Speech yes. Voices and the stream no |
| Transcribe (built) | speech → text | asr, omni, audio | `/v1/audio/transcriptions`, `/v1/audio/translations`, `/v1/realtime?intent=transcription` | Transcriptions yes. The rest no |
| Edit | speech and an instruction → speech | audio | SGLang-Omni speech, for instruction models such as AuK | To confirm |
| Compose (built) | lyrics and a style → song | tts, audio | `/v1/audio/speech`, for music models such as MiniMax Music 3 and YuE2 | Yes |

The built branches open the Audio view in the desktop app. Its model list shows the models the gateway routes each branch to, from `/v1/models`. Speak and Compose share `/v1/audio/speech`, so each lists only the models that make its kind of sound: music models go to Compose, all others to Speak.

- **Speak** sends text with an optional voice, language, speaking instructions and speed, and asks for WAV. It shows only the options the chosen model takes. When the worker starts, it reads them from the model's SGLang-Omni pipeline, and `/v1/models` lists them as `speech`: its `kind` of sound (`speech` or `music`), the request `fields` it accepts (null for all), and the `voices` it names. A model that names voices gets a list to choose from. Voice-cloning models such as Fish Audio Drama 3 name none and speak only in their default voice or an uploaded one, so Speak shows no voice for them. A model that names none and takes other voice names, such as Voxtral TTS, keeps a text field. Each clip can be saved or sent to Transcribe.
- **Transcribe** takes a chosen or dropped file as it is, or a microphone recording, which it sends as 16 kHz mono WAV. It sends an optional language and the words to expect, and asks for `verbose_json` when timestamps are on. A transcript keeps its clip: each timed line plays the clip from its start, and the line being heard is highlighted.
- **Compose** sends the lyrics as `input`, the style as `instructions` and a seed, and asks for WAV. Music models make the same song from the same seed, style and lyrics, so Compose picks a new seed unless one is given, and shows it with the song. A song comes back only once it's finished, which takes several times its length (about 6 on a GB10 for MiniMax Music 3), so the gateway waits at least an hour for a music model and Compose shows how long it has been waiting. **Edit and redo** puts a song's style, lyrics and seed back in the form. Buttons under the lyrics add section tags such as `[verse]` and `[chorus]`, each on its own line, since MiniMax Music 3 drops words after a tag on the same line.
- Speak and Compose open the newest take in an editor laid out like an audio editor's, and Transcribe plays its clip in the same one: a time ruler over the clip's shape, with each stretch's peak drawn lighter than its average loudness, a playhead, and the time under the pointer. Click or drag the shape to move the playhead, use the arrow keys to step and Space to play or pause. The transport goes back to the start, plays, loops, and sets playback speed and volume. Speak and Compose list every take below the editor with its shape and length, and choosing one opens it.
- Clips, songs and transcripts stay until the app closes.

Still planned for Speak: a voice cloned from a 1 to 30 second clip with its transcript, a voice designed from a description (Qwen3-TTS VoiceDesign), voices uploaded to the model, and streaming. Still planned for Transcribe: live transcription, speakers and translations. Each needs gateway work first, listed below.

## Image

Create and edit images, or ask a model about one. Generation runs on SGLang Diffusion.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Create (built) | text → image | diffusion-media | `/v1/images/generations` | Yes |
| Edit (built) | image and an instruction → image | diffusion-media | `/v1/images/edits` | Yes, with images as files |
| Upscale | image → larger image | diffusion-media | `enable_upscaling`, `upscaling_model_path` and `upscaling_scale` on an image request | No |
| Describe | image → text | llm that reads images, omni | `/v1/chat/completions` | Yes |

The built branches open the Image view in the desktop app: a settings rail, the canvas, and the takes. Create lists the models whose pipeline makes an image from text (SGLang Diffusion's `T2I` and `TI2I` tasks), and Edit those whose pipeline changes one (`I2I` and `TI2I`), so FLUX.2 Klein appears in both and Qwen Image Edit only in Edit. When the worker starts, it reads its pipeline's tasks and defaults, and `/v1/models` lists them as `image_options`: `tasks`, and the default `steps`, `guidance`, `true_cfg`, `width` and `height`. The gateway routes by the same tasks. A worker that hasn't reported them, such as an external worker, takes both.

- **Create** sends a prompt, a size and 1 to 4 images. The size comes from aspect buttons at the model's own area, or a width and height in steps of 16 from 256 to 2048. Under More settings are steps, guidance, True CFG for models that have it, Avoid (a negative prompt, which only models that use guidance read) and a seed. Empty settings use the model's defaults, shown as placeholders.
- Before a run, the canvas shows a frame of the exact size that will come back. During a run, the frame shows how long the model has been working, since SGLang Diffusion reports no progress for images.
- **Edit** changes the image on the canvas: one sent from Create, chosen from a file, dropped or pasted. Up to 3 reference images go with it, as more `image` parts. Some models read only the first. The size keeps the image's shape unless another is chosen. Given several images, SGLang Diffusion follows the last one's shape, so with references Edit asks for the image's own size. **Compare** drags a divider between an edit and the image it changed.
- In both, the canvas zooms to fit, to actual size, with the wheel or with keys, and drags to pan. Each take keeps how it was made (model, seed, size and time), and **Reuse settings** puts that back in the form. A take can be saved, copied as an image, sent to Edit or removed. Takes stay until the app closes.

SGLang Diffusion's edit endpoint refuses a mask, so Edit has no inpainting. The gateway takes edit images only as files: it refuses SGLang's `url` fields, which would make the worker fetch them. In SGLang Diffusion 1.0.0, upscaling is a request field that names an upscaler as a folder or Hugging Face repository on the worker. The gateway would have to choose that model itself, so Upscale waits until a deployment can provision one. Describe is where vision-language models meet images outside a chat: captions, reading the text in an image, and questions about it.

## Video

Generate, animate and restyle video clips. Generation runs on SGLang Diffusion as jobs.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Create | text → video | diffusion-media | `/v1/videos` and its job routes | Yes |
| Animate | image, or first and last frames → video | diffusion-media | `/v1/videos` with `input_reference` | Yes |
| Restyle | video, optionally with a reference image → video | diffusion-media | `/v1/videos` with `video_reference` | Yes |
| Enhance | video → sharper or smoother video | diffusion-media | Upscaling and frame interpolation fields on a video request, which name a model on the worker, or a super-resolution pipeline | No |
| Describe | video → text | llm that reads images, omni | `/v1/chat/completions` with `video_url` | No |

Clips render as jobs, so this studio needs a job list that survives leaving the page.

## 3D

Turn an image or a description into a mesh.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Create | image or text → mesh | None yet | SGLang Diffusion `/v1/meshes` (Hunyuan3D-2) | No |

Needs a family, a gateway route and a 3D viewer.

## Search

Find and order documents by meaning.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Embed | text or images → vectors | embedding | `/v1/embeddings` | Yes |
| Rerank | a query and documents → an order | rerank | `/v1/rerank` | Yes |

Embed builds a small collection in the studio and searches it, so you can judge an embedding model on your own documents. Multimodal embedding models (GME, CLIP) and rerankers (Qwen3-VL-Reranker) also take images.

## Evaluate

Label, score and judge text.

| Branch | Input → output | Families | Endpoint | Gateway |
| --- | --- | --- | --- | --- |
| Classify | text → labels | rerank | `/classify` | Yes |
| Score | a prompt and reply → a reward | reward | `/classify`, `/v1/score` | Yes |
| Decide | text and questions → answers with confidence | decision | `/v1/decisions` | Yes |

Score also compares two replies to the same prompt.

## Shared building blocks

Studios reuse these, so each new branch costs less than the last. What the Audio and Image studios share lives in `desktop/src/studio-kit.tsx`: the header with its branches, the model picker, the Planned panel and the seed field.

- A model picker filtered to the endpoint the branch calls, showing which models are ready. Built.
- Media input: drop, choose and record for audio, and drop, choose and paste for images. Video still to come.
- Media output: the audio editor, the image canvas, and downloads. Built for audio and images.
- A job runner for requests that finish later, such as video.
- A per-studio history of what was made. Built as takes, kept until the app closes.

## Build order

A suggested order, by what the gateway already routes and which tested cards exist in `profiles/cards.json`:

1. Audio Speak, Transcribe and Compose (Qwen3-TTS, Qwen3-ASR, MiniMax Music 3), and Image Create and Edit (FLUX.2 Klein 4B, Qwen Image Edit 2511), now built.
2. Chat Attach for images and audio (Qwen3-VL, Qwen3-Omni).
3. Search and Evaluate (Qwen3-Embedding, bge-reranker, Skywork-Reward, Nemotron Decision).
4. Video Create, Animate and Restyle.
5. Workbench.
6. The branches that need gateway or deployment work first, listed below.

## Gateway gaps

The gateway doesn't route these yet:

- Upscaling and frame interpolation fields on image and video requests (Image Upscale, Video Enhance)
- `video_url` parts in chat messages (Chat Attach for video, Video Describe)
- `ref_audio`, `ref_text` and `task_type` in speech requests (Speak's cloned and designed voices). The gateway passes only `model`, `input`, `voice`, `language`, `instructions`, `speed`, `seed`, `response_format` and `stream`.
- `/v1/audio/voices` and the `/v1/audio/speech/stream` WebSocket (the model's voice list and live streaming)
- `/v1/audio/translations` (Transcribe's translations)
- The `/v1/realtime` WebSocket (Chat Talk, live transcription)
- `/v1/meshes` (3D)

## Family gaps

- No family for music models. They're deployed as `tts` or `audio`, and the worker marks them as music when it reads their pipeline: MiniMax Music 3 and YuE2 so far, listed in `MUSIC` in `scripts/worker.py`.
- No family for 3D models.

## Out of scope

SGLang Diffusion's `/v1/actions` serves robot action policies. No studio is planned for it.
