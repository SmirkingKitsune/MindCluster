#include "mc/scheduler.hpp"
#include <algorithm>
#include <cmath>
#include <limits>
namespace mc {
string text_of(const J &items) {
    if (items.is_string())
        return items.get<string>();
    string text;
    for (auto &item : items) {
        if (item.value("type", "message") != "message")
            continue;
        if (item.contains("content")) {
            auto &content = item.at("content");
            if (content.is_string())
                text += content.get<string>();
            else
                for (auto &p : content) {
                    auto type = p.value("type", "");
                    if (type == "output_text" || type == "input_text")
                        text += p.value("text", "");
                }
        }
    }
    return text;
}
J Scheduler::status() {
    auto out = runtime.status();
    std::lock_guard l(mu);
    J keys = J::array();
    for (auto &[k, at] : prefixes)
        if (now() - at < 300000)
            keys.push_back(k);
    out["prefixes"] = keys;
    out["metrics"] = {{"requests", count},
                      {"cached_tokens", cached},
                      {"output_tokens", tokens},
                      {"tokens_per_second", 1000. * tokens / std::max<int64_t>(1, now() - started)},
                      {"ttft_ms", stream_count ? first_ms / stream_count : 0}};
    return out;
}
string Scheduler::prefix(const J &r) {
    auto start = r.value("instructions", "");
    if (start.empty())
        start = r.at("input").front().dump();
    return sha(r.value("cache_salt", "") + "|" + r.value("model", "") + "|" + start.substr(0, 512));
}
string Scheduler::select(const J &members, const string &model, const string &prefix, bool schema,
                         bool large, const string &preferred, bool extraction,
                         const string &endpoint) {
    double best = std::numeric_limits<double>::infinity();
    string target;
    bool found = false, capable = false, ready = false;
    struct Candidate {
        string id;
        double score, latency, confidence, token_rate, byte_rate;
    };
    std::vector<Candidate> candidates;
    double fastest = best, best_tokens = 0., best_bytes = 0.;
    for (auto &[id, m] : members.items()) {
        if (!m.value("online", false) || !m.at("workers").contains(model))
            continue;
        auto &w = m.at("workers").at(model);
        if (endpoint.empty() ? !w.value("chat_capable", true) : !supports_gateway(w, endpoint))
            continue;
        found = true;
        if (schema && !w.value("schema", true))
            continue;
        capable = true;
        if (w["state"] != "ready" || w.value("rank", 0) != 0)
            continue;
        bool complete = !w.contains("members") ||
                        (w.at("members").is_array() && w.at("members").size() >= 2 &&
                         w.at("members").front() == id && !w.value("group_id", "").empty());
        if (w.contains("members"))
            for (auto &member : w.at("members")) {
                const string rank = member.get<string>();
                if (rank == id)
                    continue;
                if (!members.contains(rank) || !members.at(rank).at("online").get<bool>()) {
                    complete = false;
                    break;
                }
                const auto &group_workers = members.at(rank).at("workers");
                if (!group_workers.contains(model) ||
                    group_workers.at(model).value("group_id", "") != w.value("group_id", "") ||
                    group_workers.at(model).value("state", "") != "member") {
                    complete = false;
                    break;
                }
            }
        if (!complete)
            continue;
        ready = true;
        auto active = w.at("active").get<int>(), cap = w.at("capacity").get<int>();
        if (active >= Runtime::admission_limit(cap, extraction))
            continue;
        double score = double(active) / cap;
        auto history = w.value("performance", J::object());
        auto buckets = history.value("buckets", J::object());
        auto stats = buckets.value(Performance::bucket(large, active + 1), J::object());
        if (stats.value("samples", 0) < 3)
            stats = buckets.value(Performance::bucket(large, 1), J::object());
        double latency = stats.value("ttft_ms", stats.value("elapsed_ms", 0.));
        double confidence = std::min(1., stats.value("samples", 0.) / 8.);
        if (latency > 0 && confidence >= 0.375)
            fastest = std::min(fastest, latency);
        double rate = stats.value("output_tokens_per_second", 0.);
        double bytes = stats.value("visible_bytes_per_second", 0.);
        if (confidence >= 0.375) {
            best_tokens = std::max(best_tokens, rate);
            best_bytes = std::max(best_bytes, bytes);
        }
        // A past failure should not sideline a recovered worker indefinitely.
        double age = std::max(0., double(now()) - history.value("updated", 0.));
        score += 0.65 * history.value("failure_rate", 0.) * std::exp(-age / 60000.);
        string expected =
            w.contains("instance") ? sha(w.at("instance").get<string>() + prefix) : prefix;
        for (auto &key : m.at("prefixes"))
            if (key == expected) {
                double hit = stats.value("cache_fraction", 0.5);
                score -= (0.12 + 0.36 * hit) * (1. - double(active) / cap);
                break;
            }
        auto hw = m.value("hardware", J::object());
        score -= 0.05 * hw.value("free_ratio", 0.);
        candidates.push_back({id, score, latency, confidence, rate, bytes});
    }
    for (auto &c : candidates) {
        // Unknown workers still get traffic. Bound the penalty so active load
        // and cache affinity can outweigh a historical performance advantage.
        if (c.confidence >= 0.375 && c.latency > 0 && std::isfinite(fastest))
            c.score += 0.45 * c.confidence * (1. - fastest / c.latency);
        if (c.confidence >= 0.375) {
            if (c.token_rate > 0 && best_tokens > 0)
                c.score += 0.20 * c.confidence * (1. - c.token_rate / best_tokens);
            else if (c.byte_rate > 0 && best_bytes > 0)
                c.score += 0.20 * c.confidence * (1. - c.byte_rate / best_bytes);
        }
        if (c.score < best || (c.score == best && c.id == preferred)) {
            target = c.id;
            best = c.score;
        }
    }
    require(found, "Model not found", "model_not_found", 404);
    require(capable, "Model does not support JSON Schema", "unsupported_format");
    require(ready, "No healthy worker", "unavailable", 503);
    require(!target.empty(), "All workers at capacity", "capacity", 429);
    return target;
}
static J simulate(const J &r, const Sink &emit, int delay) {
    auto input = r.at("input");
    string msg = input.back().value("type", "") == "function_call_output"
                     ? input.back().at("output").get<string>()
                     : text_of(J::array({input.back()}));
    auto rid = random_id("resp_"), id = random_id("msg_");
    string answer = "Test response: " + msg;
    if (r.value("instructions", "").starts_with("Extract persistent"))
        answer = J{{"memories", J::array({msg})}, {"notes", J::array()}}.dump();
    if (r.value("instructions", "").starts_with("Summarize"))
        answer = J{{"summary", "Simulated conversation summary"}}.dump();
    bool tool = !r.value("tools", J::array()).empty() &&
                input.back().value("type", "") != "function_call_output" &&
                r.value("tool_choice", J("auto")) != "none";
    J item = {{"id", id},
              {"type", "message"},
              {"status", "in_progress"},
              {"role", "assistant"},
              {"content", J::array()}};
    if (tool)
        item = {{"id", random_id("fc_")},
                {"type", "function_call"},
                {"call_id", random_id("call_")},
                {"name", r["tools"][0]["name"]},
                {"arguments", ""},
                {"status", "in_progress"}};
    J response = {{"id", rid},
                  {"object", "response"},
                  {"model", r.at("model")},
                  {"created_at", now() / 1000},
                  {"status", "in_progress"},
                  {"output", J::array()},
                  {"error", nullptr},
                  {"incomplete_details", nullptr},
                  {"parallel_tool_calls", true},
                  {"tools", r.value("tools", J::array())},
                  {"tool_choice", "auto"},
                  {"usage", nullptr},
                  {"store", false}};
    int seq = 0;
    auto event = [&](string type, J data) {
        if (emit) {
            data["type"] = "response." + type;
            data["sequence_number"] = seq++;
            emit(data.dump());
        }
    };
    event("created", {{"response", response}});
    event("in_progress", {{"response", response}});
    std::this_thread::sleep_for(std::chrono::milliseconds(delay));
    event("output_item.added", {{"output_index", 0}, {"item", item}});
    J loc = {{"item_id", item.at("id")}, {"output_index", 0}};
    if (tool) {
        loc["delta"] = "{}";
        event("function_call_arguments.delta", loc);
        loc.erase("delta");
        item["arguments"] = "{}";
        loc["arguments"] = "{}";
        loc["name"] = item["name"];
        event("function_call_arguments.done", loc);
    } else {
        J part = {{"type", "output_text"},
                  {"text", ""},
                  {"annotations", J::array()},
                  {"logprobs", J::array()}};
        loc["content_index"] = 0;
        loc["part"] = part;
        event("content_part.added", loc);
        loc.erase("part");
        for (auto &delta : std::vector<string>{answer.substr(0, 1), answer.substr(1)}) {
            if (delta.empty())
                continue;
            loc["delta"] = delta;
            loc["logprobs"] = J::array();
            event("output_text.delta", loc);
        }
        loc.erase("delta");
        loc["text"] = answer;
        event("output_text.done", loc);
        loc.erase("text");
        part["text"] = answer;
        loc["part"] = part;
        event("content_part.done", loc);
        item["content"].push_back(part);
    }
    item["status"] = "completed";
    event("output_item.done", {{"output_index", 0}, {"item", item}});
    response["output"].push_back(item);
    response["status"] = "completed";
    response["completed_at"] = now() / 1000;
    int in = input.dump().size() / 4 + 1, out = answer.size() / 4 + 1;
    response["usage"] = {{"input_tokens", in},
                         {"output_tokens", out},
                         {"total_tokens", in + out},
                         {"input_tokens_details", {{"cached_tokens", 0}}},
                         {"output_tokens_details", {{"reasoning_tokens", 0}}}};
    event("completed", {{"response", response}});
    return response;
}
// Turns an effort into the switch a model's chat template has. SGLang does that for "none"
// alone: a template that leaves thinking off stays off at any other effort. A template can
// also fail on an effort it doesn't list, "none" included.
static void choose_thinking(J &req, const J &worker) {
    auto options = worker.value("chat_options", J::object());
    if (!options.is_object() || options.value("switch", J()) != "toggle" ||
        !req.contains("reasoning") || !req["reasoning"].is_object() ||
        !req["reasoning"].value("effort", J()).is_string())
        return;
    bool on = req["reasoning"]["effort"] != "none";
    req["chat_template_kwargs"] = {{"enable_thinking", on}, {"thinking", on}};
    if (!on || options.value("efforts", J::array()).empty())
        req.erase("reasoning");
}
J Scheduler::execute(J req, const Sink &emit, bool extraction, J *measurement,
                     const string &card_id) {
    string requested = req.at("model"), key = prefix(req);
    string id = requested.substr(0, requested.find(':'));
    auto w = runtime.acquire(id, extraction);
    struct Lease {
        Runtime &r;
        string id;
        ~Lease() {
            r.release(id);
        }
    } lease{runtime, id};
    require(w.value("chat_capable", true), "Worker does not support Responses");
    if (measurement)
        require(w.value("managed", false) && !card_id.empty() &&
                    w.value("card", J::object()).value("id", "") == card_id,
                "Worker does not belong to this card", "not_found", 404);
    if (requested != id) {
        auto adapters = w.value("card", J::object()).value("adapters", J::array());
        auto adapter = requested.substr(id.size() + 1);
        require(std::find(adapters.begin(), adapters.end(), adapter) != adapters.end(),
                "Unknown adapter", "model_not_found", 404);
    } else if (w.contains("card")) {
        auto adapter = w.at("card").value("default_adapter", "");
        if (!adapter.empty())
            req["model"] = id + ":" + adapter;
    }
    choose_thinking(req, w);
    const auto begin = std::chrono::steady_clock::now();
    auto elapsed = [&] {
        return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - begin)
            .count();
    };
    const bool large = req.at("input").dump().size() >= 32768;
    double first = -1;
    J response;
    auto line = [&](const string &s) {
        if (s.find("[DONE]") != string::npos && s.size() < 10)
            return;
        J event = J::parse(s);
        string type = event.at("type");
        if (type == "error")
            throw Error(502, "generation_error", "Inference error");
        if (type == "response.output_text.delta" && first < 0 && !event.value("delta", "").empty())
            first = elapsed();
        if (type == "response.completed" || type == "response.incomplete" ||
            type == "response.failed")
            response = event.at("response");
        if (emit)
            emit(s);
    };
    req["store"] = false;
    req["stream"] = bool(emit);
    try {
        if (w.value("fake", false))
            response = simulate(req, emit ? Sink(line) : Sink{}, delay);
        else {
            Client client{w.at("url"), w.value("key", "")};
            if (measurement)
                client.timeout = 30000;
            else if (emit) {
                // Bound silence rather than length, so long generations can finish.
                client.timeout = client.idle = config.idle_timeout;
            } else {
                client.timeout = config.response_timeout;
                client.idle = config.idle_timeout;
            }
            auto res = client.call("/v1/responses", req, emit ? Sink(line) : Sink{});
            if (!emit)
                response = res;
        }
        require(response.is_object() && response.contains("id"), "Worker returned no response",
                "worker_error", 502);
    } catch (const Error &e) {
        runtime.observe(w, large, false, elapsed(), -1, 0, 0, 0, -1, e.status);
        throw;
    } catch (...) {
        runtime.observe(w, large, false, elapsed(), -1, 0, 0, 0, -1, 502);
        throw;
    }
    bool success =
        response.value("status", "") == "completed" || response.value("status", "") == "incomplete";
    auto usage = response.value("usage", J(nullptr));
    auto metric = [](const J &obj, const char *name, int fallback = 0) {
        return obj.contains(name) && obj.at(name).is_number_integer()
                   ? std::max(0, obj.at(name).get<int>())
                   : fallback;
    };
    int out = metric(usage, "output_tokens"), in = metric(usage, "input_tokens");
    int hits = usage.contains("input_tokens_details")
                   ? metric(usage.at("input_tokens_details"), "cached_tokens", -1)
                   : -1;
    int bytes = 0;
    if (response.contains("output") && response["output"].is_array())
        for (const auto &item : response.at("output"))
            if (item.is_object() && item.contains("content") && item.at("content").is_array())
                for (auto &part : item.at("content"))
                    if (part.is_object() && part.value("type", "") == "output_text" &&
                        part.contains("text") && part.at("text").is_string())
                        bytes += part.at("text").get_ref<const string &>().size();
    runtime.observe(w, large, success, elapsed(), first, out, bytes, in, hits);
    if (measurement) {
        auto ms = elapsed();
        *measurement = {
            {"status", response.value("status", "")},
            {"revision", w.value("revision", "")},
            {"runtime", w.value("runtime", "")},
            {"elapsed_ms", ms},
            {"first_text_ms", first < 0 ? J(nullptr) : J(first)},
            {"output_tokens", out},
            {"tokens_per_second", out > 0 && ms > 0 ? J(1000. * out / ms) : J(nullptr)}};
        if (success)
            runtime.record_benchmark(w, *measurement);
    }
    if (!success)
        return response;
    std::lock_guard l(mu);
    count++;
    prefixes[sha(w.at("instance").get<string>() + key)] = now();
    if (prefixes.size() > 256)
        prefixes.erase(std::min_element(prefixes.begin(), prefixes.end(),
                                        [](auto &a, auto &b) { return a.second < b.second; }));
    if (first >= 0) {
        first_ms += first;
        stream_count++;
    }
    tokens += out;
    cached += std::max(0, hits);
    return response;
}
J Scheduler::benchmark(const J &request) {
    J measurement;
    J query = {
        {"model", request.at("id")},
        {"cache_salt", sha(random_id())},
        {"input", J::array({{{"role", "user"},
                             {"content", "Describe how rain forms in one short paragraph."}}})},
        {"temperature", 0},
        {"max_output_tokens", 128}};
    execute(std::move(query), [](const string &) {}, false, &measurement, request.at("card_id"));
    return measurement;
}
WireReply Scheduler::forward(GatewayCall call, const WireSink &stream) {
    string id = call.model.substr(0, call.model.find(':'));
    require(model_alias(id), "Invalid model name");
    bool admission = call.method == "POST";
    auto worker = admission ? runtime.acquire(id) : runtime.worker_snapshot(id);
    struct Lease {
        Runtime &runtime;
        const string &id;
        bool admission;
        ~Lease() {
            if (admission)
                runtime.release(id);
        }
    } lease{runtime, id, admission};
    require(call.instance.empty() || worker.at("instance") == call.instance.c_str(),
            "The video worker was replaced", "not_found", 404);
    require(model_adapter(worker, call.model), "Unknown adapter", "model_not_found", 404);
    gateway_payload(call, worker);
    Client http{worker.at("url"), worker.value("key", "")};
    if (!call.range.empty())
        http.headers["Range"] = call.range;
    // A response may be streamed, so only its start is bounded by the deadline.
    http.timeout = gateway_deadline(call.path, worker, config.response_timeout);
    http.idle = config.idle_timeout;
    auto start = std::chrono::steady_clock::now();
    auto observe = [&](int status) {
        if (admission) {
            auto elapsed =
                std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start)
                    .count();
            runtime.observe(worker, call.bytes.size() >= 32768, status >= 200 && status < 300,
                            elapsed, -1, 0, 0, 0, -1, status);
        }
    };
    try {
        auto response = http.forward(call.method, call.path, call.bytes, call.content_type, stream);
        observe(response.status);
        return response;
    } catch (const Error &error) {
        observe(error.status);
        throw;
    }
}
} // namespace mc
