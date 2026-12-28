#include "mc/gateway.hpp"
#include <algorithm>
#include <map>
#include <regex>
#include <set>
#include <sstream>

namespace mc {
namespace {
struct Endpoint {
    string path;
    std::set<string> families;
    std::set<string> fields;
    std::set<string> files = {};
    bool multipart_only = false;
    bool native_model = true;
    // Multipart fields that may appear more than once, and how many files a form may carry.
    std::set<string> repeated = {};
    size_t max_files = 1;
};
const Endpoint endpoints[] = {
    {"/v1/chat/completions",
     {"llm", "omni", "audio"},
     {"model",
      "messages",
      "stream",
      "stream_options",
      "temperature",
      "top_p",
      "max_tokens",
      "max_completion_tokens",
      "stop",
      "n",
      "presence_penalty",
      "frequency_penalty",
      "seed",
      "logprobs",
      "top_logprobs",
      "logit_bias",
      "response_format",
      "tools",
      "tool_choice",
      "parallel_tool_calls",
      "reasoning_effort",
      "modalities",
      "audio",
      "user",
      "store"}},
    // The Anthropic Messages API, which SGLang serves for text generation models. Fields it
    // doesn't know are left out, except those in `refused_fields`.
    {"/v1/messages",
     {"llm"},
     {"model", "messages", "max_tokens", "stop_sequences", "stream", "system", "temperature",
      "thinking", "tool_choice", "tools", "top_k", "top_p", "output_config"}},
    {"/v1/messages/count_tokens",
     {"llm"},
     {"model", "messages", "system", "thinking", "tool_choice", "tools", "output_config"}},
    {"/v1/completions",
     {"llm"},
     {"model", "prompt", "stream", "stream_options", "temperature", "top_p", "max_tokens", "stop",
      "n", "echo", "best_of", "presence_penalty", "frequency_penalty", "seed", "logprobs",
      "logit_bias", "user"}},
    {"/generate",
     {"llm", "diffusion-language"},
     {"model", "text", "input_ids", "sampling_params", "stream", "return_logprob"},
     {},
     false,
     false},
    {"/v1/embeddings", {"embedding"}, {"model", "input", "encoding_format", "dimensions", "user"}},
    {"/v1/rerank", {"rerank"}, {"model", "query", "documents", "top_n", "return_documents"}},
    {"/classify", {"rerank", "reward"}, {"model", "text", "input_ids"}, {}, false, false},
    {"/v1/score",
     {"reward", "rerank", "decision"},
     {"model", "query", "items", "label_token_ids", "apply_softmax", "item_first",
      "return_logprobs"}},
    {"/v1/decisions",
     {"decision"},
     {"model", "input", "questions", "temperature", "prompt_format_version"}},
    {"/v1/images/generations",
     {"diffusion-media"},
     {"model", "prompt", "negative_prompt", "n", "size", "width", "height", "seed", "quality",
      "guidance_scale", "true_cfg_scale", "num_inference_steps", "output_format",
      "response_format"}},
    // SGLang Diffusion also takes `url` fields, which make the worker fetch them, and a
    // `mask`, which it refuses. The gateway takes images only as files.
    {"/v1/images/edits",
     {"diffusion-media"},
     {"model", "prompt", "negative_prompt", "n", "size", "seed", "guidance_scale", "true_cfg_scale",
      "num_inference_steps", "output_format", "response_format"},
     {"image", "image[]"},
     true,
     true,
     {"image", "image[]"},
     10},
    {"/v1/videos",
     {"diffusion-media"},
     {"model", "prompt", "negative_prompt", "n", "seconds", "size", "width", "height", "fps",
      "num_frames", "seed", "guidance_scale", "num_inference_steps"},
     {"input_reference", "video_reference"}},
    {"/v1/audio/speech",
     {"tts", "omni", "audio"},
     {"model", "input", "voice", "language", "instructions", "speed", "response_format", "stream",
      "seed"}},
    {"/v1/audio/transcriptions",
     {"asr", "omni", "audio"},
     {"model", "language", "prompt", "temperature", "response_format", "stream",
      "timestamp_granularities[]"},
     {"file"},
     true,
     true,
     {"timestamp_granularities[]"}},
};
// Messages fields that change what a request means, so an answer without them would be wrong.
const std::set<string> refused_fields = {"container", "mcp_servers", "thread"};
bool messages_api(const string &path) {
    return path == "/v1/messages" || path == "/v1/messages/count_tokens";
}
// Endpoints where "model:adapter" selects one of the model's adapters.
bool takes_adapter(const string &path) {
    return path == "/v1/chat/completions" || path == "/v1/completions" || messages_api(path);
}
string canonical(const string &path) {
    if (path == "/v1/classify")
        return "/classify";
    if (path.starts_with("/v1/videos/"))
        return "/v1/videos";
    return path;
}
const Endpoint *endpoint(const string &path) {
    auto target = canonical(path);
    for (const auto &record : endpoints)
        if (record.path == target)
            return &record;
    return nullptr;
}
// The family a worker was deployed with. Vision-language models had a family of their
// own, "vlm", before vision was read from the checkpoint, and records made then keep it.
string declared_family(const J &worker) {
    return worker.value("card", J::object())
        .value("family", worker.value("family", worker.value("chat_capable", true) ? "llm" : ""));
}
string family(const J &worker) {
    auto name = declared_family(worker);
    return name == "vlm" ? "llm" : name;
}
// The tasks a diffusion worker's pipeline runs (T2I, I2I, TI2I), which the worker helper
// reads at launch. A worker that hasn't said may take either image route.
bool runs_image_task(const J &worker, const string &path) {
    // Not `image`, which names a Docker worker's image.
    auto options = worker.value("image_options", J::object());
    auto tasks = options.is_object() ? options.value("tasks", J()) : J();
    if (!tasks.is_array())
        return true;
    auto runs = [&](const char *task) {
        return std::find(tasks.begin(), tasks.end(), task) != tasks.end();
    };
    if (path == "/v1/images/generations")
        return runs("T2I") || runs("TI2I");
    if (path == "/v1/images/edits")
        return runs("I2I") || runs("TI2I");
    return true;
}
bool reads_audio(const J &worker) {
    auto name = family(worker);
    return name == "omni" || name == "audio";
}
string trim(std::string_view value) {
    auto start = value.find_first_not_of(" \t");
    if (start == value.npos)
        return "";
    return string(value.substr(start, value.find_last_not_of(" \t") - start + 1));
}
string lower(string value) {
    std::transform(value.begin(), value.end(), value.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    return value;
}
struct Form {
    string boundary, model;
    size_t start = 0, end = 0;
    bool has_model = false;
    size_t files = 0;
    // Each text field's value. A repeated field keeps its last.
    std::map<string, string> values;
};

Form parse_form(const Endpoint &route, std::string_view bytes, const string &content_type) {
    static const std::regex type(
        R"mc(^multipart/form-data\s*;\s*boundary=(?:"([A-Za-z0-9'()+_,./:=? -]{1,70})"|([A-Za-z0-9'()+_,./:=?-]{1,70}))\s*$)mc",
        std::regex::icase);
    static const std::regex disposition(
        R"mc(^form-data\s*;\s*name="([A-Za-z0-9_\[\]-]+)"(?:\s*;\s*filename="([^"\\/:]*)")?\s*$)mc",
        std::regex::icase);
    std::smatch match;
    require(std::regex_match(content_type, match, type), "Invalid multipart boundary");
    Form form{};
    form.boundary = "--" + (match[1].matched ? match[1].str() : match[2].str());
    require(bytes.starts_with(form.boundary + "\r\n"), "Invalid multipart opening");
    auto delimiter = "\r\n" + form.boundary;
    size_t next = form.boundary.size() + 2;
    std::set<string> seen;
    for (size_t parts = 0; parts < 128; ++parts) {
        auto separator = bytes.find("\r\n\r\n", next);
        require(separator != bytes.npos && separator - next < 8192, "Invalid multipart headers");
        std::istringstream headers(string(bytes.substr(next, separator - next)));
        string line, name;
        bool file = false;
        while (std::getline(headers, line)) {
            if (!line.empty() && line.back() == '\r')
                line.pop_back();
            auto colon = line.find(':');
            require(colon != string::npos, "Invalid multipart header");
            auto header = lower(trim(std::string_view(line).substr(0, colon)));
            if (header == "content-disposition") {
                auto value = trim(std::string_view(line).substr(colon + 1));
                require(name.empty() && std::regex_match(value, match, disposition),
                        "Invalid multipart disposition");
                name = match[1];
                file = match[2].matched;
                require(!file || (!match[2].str().empty() && match[2] != ".." && match[2] != "."),
                        "Invalid upload filename");
            } else
                require(header == "content-type", "Unsupported multipart header");
        }
        if (route.path == "/v1/images/edits") {
            require(name != "mask", "Image edits can't take a mask");
            require(name != "url" && name != "url[]", "Send images as files, not URLs");
        }
        require(file ? route.files.contains(name) : route.fields.contains(name),
                "Unsupported multipart field: " + name);
        require(route.repeated.contains(name) || seen.insert(name).second,
                "Duplicate multipart field: " + name);
        if (file)
            require(++form.files <= route.max_files, "Too many files in one request");
        size_t start = separator + 4;
        size_t end = bytes.find(delimiter, start);
        while (end != bytes.npos && !bytes.substr(end + delimiter.size()).starts_with("\r\n") &&
               !bytes.substr(end + delimiter.size()).starts_with("--"))
            end = bytes.find(delimiter, end + delimiter.size());
        require(end != bytes.npos, "Invalid multipart ending");
        if (!file)
            form.values[name] = string(bytes.substr(start, end - start));
        if (name == "model") {
            require(end - start <= 193, "Invalid model name");
            form.model = string(bytes.substr(start, end - start));
            form.has_model = true;
            form.start = start;
            form.end = end;
        }
        next = end + delimiter.size();
        if (bytes.substr(next).starts_with("--")) {
            auto suffix = bytes.substr(next + 2);
            require(suffix.empty() || suffix == "\r\n", "Invalid multipart closing");
            return form;
        }
        next += 2;
    }
    throw Error(400, "invalid_request", "Too many multipart fields");
}

bool base64_data(std::string_view data) {
    return !data.empty() && std::all_of(data.begin(), data.end(), [](unsigned char ch) {
        return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ||
               ch == '+' || ch == '/' || ch == '=';
    });
}
bool data_image(std::string_view url) {
    for (auto prefix : {"data:image/png;base64,", "data:image/jpeg;base64,",
                        "data:image/webp;base64,", "data:image/gif;base64,"})
        if (url.starts_with(prefix))
            return base64_data(url.substr(std::string_view(prefix).size()));
    return false;
}
// Without a worker, checks only the request's own form.
void validate_messages(const J &q, const J *worker = nullptr) {
    if (!q.contains("messages"))
        return;
    require(q.at("messages").is_array(), "Expected messages array");
    for (const auto &message : q.at("messages")) {
        require(message.is_object(), "Expected message object");
        for (const auto &[key, _] : message.items())
            require(key == "role" || key == "content" || key == "name" || key == "tool_calls" ||
                        key == "tool_call_id" || key == "refusal",
                    "Unsupported message field: " + key);
        if (!message.contains("content") || !message["content"].is_array())
            continue;
        for (const auto &part : message["content"]) {
            string type = part.value("type", "");
            if (type == "image_url") {
                const auto &image = part.at("image_url");
                require(
                    part.size() == 2 && image.is_object() && image.contains("url") &&
                        (image.size() == 1 || (image.size() == 2 && image.contains("detail"))) &&
                        data_image(image.at("url").get<string>()),
                    "Use an inline base64 image for vision requests");
                require(!worker || reads_images(*worker), "Choose a vision-capable model",
                        "unsupported_model");
            } else if (type == "input_audio") {
                const auto &audio = part.at("input_audio");
                require(part.size() == 2 && audio.is_object() && audio.size() == 2 &&
                            base64_data(audio.at("data").get_ref<const string &>()) &&
                            (audio.at("format") == "wav" || audio.at("format") == "mp3"),
                        "Use inline input_audio data");
                require(!worker || reads_audio(*worker), "Choose an audio-capable model",
                        "unsupported_model");
            } else
                require(type == "text" && part.size() == 2 && part.at("text").is_string(),
                        "Unsupported chat content type");
        }
    }
}
// Checks a Messages API content list, and returns whether it has an image. A worker would
// fetch an image given by URL, so only inline ones are taken, in tool results too.
bool message_blocks(const J &content, const J *worker) {
    if (!content.is_array())
        return false;
    bool images = false;
    for (const auto &block : content) {
        require(block.is_object(), "Expected content blocks");
        auto type = block.value("type", J());
        require(type != "document", "Documents aren't supported. Send their text instead");
        if (type == "tool_result" && block.contains("content"))
            images |= message_blocks(block["content"], worker);
        if (type != "image")
            continue;
        images = true;
        auto source = block.value("source", J());
        auto text = [&](const char *key) {
            auto value = source.is_object() ? source.value(key, J()) : J();
            return value.is_string() ? value.get<string>() : string();
        };
        require(text("type") == "base64" &&
                    data_image("data:" + text("media_type") + ";base64," + text("data")),
                "Send images inline, as base64 PNG, JPEG, WebP or GIF data");
        require(!worker || reads_images(*worker), "Choose a vision-capable model",
                "unsupported_model");
    }
    return images;
}
bool message_images(const J &q, const J *worker = nullptr) {
    bool images = message_blocks(q.value("system", J()), worker);
    require(q.contains("messages") && q["messages"].is_array(), "Expected messages array");
    for (const auto &message : q["messages"]) {
        require(message.is_object(), "Expected message object");
        images |= message_blocks(message.value("content", J()), worker);
    }
    return images;
}
bool media_text(const J &q) {
    if (q.is_string() || q.is_number_integer())
        return true;
    if (!q.is_array())
        return false;
    return std::all_of(q.begin(), q.end(), media_text);
}
void validate_voice(const J &options) {
    if (auto voice = options.find("voice"); voice != options.end() && !voice->is_null())
        require(voice->is_string() &&
                    voice->get_ref<const string &>().find_first_of("/\\:\r\n") == string::npos,
                "Provide a voice name");
}
J validate_json(const Endpoint &route, J q, const J *worker = nullptr) {
    require(q.is_object() && !route.multipart_only, "This endpoint requires multipart form data");
    if (messages_api(route.path)) {
        J kept = J::object();
        for (auto &[key, value] : q.items()) {
            require(!refused_fields.contains(key), "Unsupported field: " + key);
            if (route.fields.contains(key))
                kept[key] = std::move(value);
        }
        message_images(kept, worker);
        return kept;
    }
    for (const auto &[key, value] : q.items())
        require(route.fields.contains(key), "Unsupported field: " + key);
    if (route.path == "/v1/chat/completions") {
        validate_messages(q, worker);
        require(!q.contains("store") || q["store"].is_null() || q["store"] == false,
                "Use Responses for managed storage");
        // The gateway does not persist chat completions. Some worker versions don't accept store.
        q.erase("store");
        if (auto it = q.find("audio"); it != q.end() && !it->is_null()) {
            require(it->is_object() && std::all_of(it->begin(), it->end(),
                                                   [](const J &v) { return v.is_string(); }),
                    "Invalid audio options");
            for (const auto &[key, _] : it->items())
                require(key == "voice" || key == "format", "Unsupported audio option");
            validate_voice(*it);
        }
    }
    if (route.path == "/v1/audio/speech") {
        validate_voice(q);
        // Music models take a seed to repeat or vary a take.
        if (auto seed = q.find("seed"); seed != q.end() && !seed->is_null())
            require(seed->is_number_unsigned(), "seed must be a whole number of 0 or more");
    }
    for (auto key : {"input", "text", "query", "documents", "items", "prompt"})
        if (q.contains(key))
            require(media_text(q.at(key)), "Expected text or tokens in " + string(key));
    if (route.path == "/v1/images/generations") {
        require(q.value("response_format", "b64_json") == "b64_json",
                "Use b64_json for gateway images");
        q["response_format"] = "b64_json";
    }
    return q;
}
bool valid_method(const Endpoint &route, const string &path, const string &method) {
    if (path.starts_with("/v1/videos/")) {
        auto id = path.substr(11);
        if (id.ends_with("/content"))
            return method == "GET" && video_id(id.substr(0, id.size() - 8));
        return (method == "GET" || method == "DELETE") && video_id(id);
    }
    return method == "POST" || (route.path == "/v1/videos" && method == "GET");
}
} // namespace

// A text generation worker reads images when its checkpoint has a vision encoder, which
// the worker helper records as `vision` at launch.
bool reads_images(const J &worker) {
    auto name = declared_family(worker);
    if (name == "omni")
        return true;
    auto vision = worker.find("vision");
    return vision != worker.end() && vision->is_boolean() ? vision->get<bool>() : name == "vlm";
}
bool model_alias(const string &name) {
    static const std::regex pattern("[A-Za-z0-9][A-Za-z0-9_.-]{0,95}");
    return std::regex_match(name, pattern);
}
long gateway_deadline(const string &path, const J &worker, long configured) {
    long deadline = configured;
    if (path.starts_with("/v1/videos") || path.starts_with("/v1/audio/"))
        deadline = std::max(deadline, 600000L);
    // Images come back only once all of them are made, one after another. On a GB10,
    // Qwen Image Edit 2511 takes about 4 minutes an image, and about 10 with three
    // references, so four of those take most of an hour.
    if (path.starts_with("/v1/images/"))
        deadline = std::max(deadline, 3600000L);
    // A music model answers only once the whole song is made, which can take much
    // longer than the song: a 6 minute MiniMax Music 3 song takes about 40 on a GB10.
    auto speech = worker.find("speech");
    if (path == "/v1/audio/speech" && speech != worker.end() && speech->is_object() &&
        speech->value("kind", "") == "music")
        deadline = std::max(deadline, 3600000L);
    return deadline;
}
bool video_id(const string &id) {
    return model_alias(id) && id != "." && id != "..";
}
bool model_adapter(const J &worker, const string &model) {
    auto colon = model.find(':');
    if (colon == string::npos)
        return true;
    auto adapters = worker.value("card", J::object()).value("adapters", J::array());
    return std::find(adapters.begin(), adapters.end(), model.substr(colon + 1)) != adapters.end();
}
bool gateway_path(const string &path) {
    return endpoint(path) != nullptr;
}
bool supports_gateway(const J &worker, const string &path) {
    const auto *route = endpoint(path);
    if (!route || worker.value("fake", false) || !route->families.contains(family(worker)))
        return false;
    if (worker.value("omni_text_only", false) && route->path.starts_with("/v1/audio/"))
        return false;
    auto card = worker.value("card", J::object());
    auto kind = worker.value("media_kind", card.value("media_kind", "auto"));
    return !(route->path == "/v1/videos" && kind == "image") &&
           !(route->path.starts_with("/v1/images/") && kind == "video") &&
           runs_image_task(worker, route->path);
}
bool supports_gateway(const J &worker, const GatewayCall &call) {
    return supports_gateway(worker, call.path) && (!call.vision || reads_images(worker)) &&
           (!call.audio || reads_audio(worker));
}
string gateway_refusal(const J &worker, const GatewayCall &call) {
    if (!supports_gateway(worker, call.path))
        return "";
    if (call.vision && !reads_images(worker))
        return "Choose a vision-capable model";
    if (call.audio && !reads_audio(worker))
        return "Choose an audio-capable model";
    return "";
}
J gateway_endpoints(const J &worker) {
    J out = J::array();
    if (worker.value("chat_capable", true))
        out.push_back("/v1/responses");
    for (const auto &route : endpoints)
        if (supports_gateway(worker, route.path))
            out.push_back(route.path);
    return out;
}
GatewayCall gateway_request(Request &request) {
    auto route = endpoint(request.path);
    require(route && valid_method(*route, request.path, request.method),
            "Method or endpoint unavailable", "not_found", 404);
    GatewayCall call{};
    call.path = request.path == "/v1/classify" ? "/classify" : request.path;
    call.method = request.method;
    if (auto range = request.headers.find("range"); range != request.headers.end()) {
        static const std::regex bytes("bytes=([0-9]+-[0-9]*|-[0-9]+)");
        require(call.path.ends_with("/content") && std::regex_match(range->second, bytes),
                "Expected a single byte range");
        call.range = range->second;
    }
    if (call.method != "POST")
        return call;
    auto header = request.headers.find("content-type");
    call.content_type = header == request.headers.end() ? "application/json" : header->second;
    if (lower(call.content_type).starts_with("multipart/form-data")) {
        require(!route->files.empty(), "This endpoint requires JSON", "unsupported_media_type",
                415);
        call.bytes = std::move(request.bytes);
        auto form = parse_form(*route, call.bytes, call.content_type);
        call.model = form.model;
        if (route->path == "/v1/images/edits") {
            if (!form.files)
                throw Error(400, "missing_required_parameter", "Missing required parameter: image",
                            "image");
            if (!form.values.contains("prompt"))
                throw Error(400, "missing_required_parameter", "Missing required parameter: prompt",
                            "prompt");
            auto format = form.values.find("response_format");
            require(format == form.values.end() || format->second == "b64_json",
                    "Use b64_json for gateway images");
        }
    } else {
        require(lower(call.content_type).starts_with("application/json"),
                "Expected application/json", "unsupported_media_type", 415);
        auto q = validate_json(*route, request.body);
        call.model = q.value("model", "");
        if (messages_api(route->path))
            call.vision = message_images(q);
        if (route->path == "/v1/chat/completions")
            for (const auto &message : q.value("messages", J::array()))
                if (message.contains("content") && message["content"].is_array())
                    for (const auto &part : message["content"]) {
                        call.vision |= part.value("type", "") == "image_url";
                        call.audio |= part.value("type", "") == "input_audio";
                    }
        call.bytes = q.dump();
        call.content_type = "application/json";
    }
    return call;
}

void gateway_payload(GatewayCall &call, const J &worker) {
    const auto *route = endpoint(call.path);
    require(route && valid_method(*route, call.path, call.method) &&
                supports_gateway(worker, call.path),
            "Model does not support this endpoint", "unsupported_model", 400);
    if (call.method != "POST")
        return;
    string model = call.model;
    require(model.find(':') == string::npos || takes_adapter(call.path),
            "This endpoint does not accept an adapter alias");
    auto card = worker.value("card", J::object());
    if (model.find(':') == string::npos && takes_adapter(call.path)) {
        auto selected = card.value("default_adapter", "");
        if (!selected.empty())
            model += ":" + selected;
    }
    if (lower(call.content_type).starts_with("multipart/form-data")) {
        auto form = parse_form(*route, call.bytes, call.content_type);
        if (form.has_model)
            call.bytes.replace(form.start, form.end - form.start, model);
        else {
            auto field = form.boundary +
                         "\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n" + model +
                         "\r\n";
            call.bytes.insert(0, field);
        }
    } else {
        auto type = family(worker);
        auto q = validate_json(*route, J::parse(call.bytes), &worker);
        if (worker.value("omni_text_only", false) && q.contains("modalities")) {
            const auto &modalities = q.at("modalities");
            require(modalities.is_null() ||
                        (modalities.is_array() &&
                         std::none_of(modalities.begin(), modalities.end(),
                                      [](const J &modality) { return modality != "text"; })),
                    "This model produces text output only", "unsupported_model");
        }
        if (route->native_model)
            q["model"] = model;
        else
            q.erase("model");
        if ((type == "llm" || type == "diffusion-language") &&
            call.path != "/v1/messages/count_tokens")
            q["cache_salt"] = call.cache_salt;
        call.bytes = q.dump();
    }
}
} // namespace mc
