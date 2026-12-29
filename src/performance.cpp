#include "mc/performance.hpp"
#include <algorithm>
#include <cmath>
#include <limits>
#include <tuple>

namespace mc {
namespace {
constexpr size_t max_profiles = 64;
const J *card(const J &hw, int index) {
    if (hw.contains("gpus"))
        for (auto &g : hw.at("gpus"))
            if (g.value("index", 0) == index)
                return &g;
    return nullptr;
}
void update(J &row, const string &field, double value) {
    // A new observation contributes 20% after the first sample.
    row[field] = row.value(field, value) * 0.8 + value * 0.2;
}
int budget(int peak) {
    return peak > 0 ? peak + std::max(1024, peak / 10) : 0;
}
} // namespace

Performance::Performance(const fs::path &dir, const fs::path &catalog)
    : file(dir / "performance.json") {
    if (fs::exists(catalog))
        seeds = J::parse(read_file(catalog));
    if (!fs::exists(file))
        return;
    try {
        auto saved = J::parse(read_file(file));
        require(saved.at("version") == 1 && saved.at("records").is_object() &&
                    saved.at("records").size() <= max_profiles,
                "Invalid performance history");
        for (auto &[id, row] : saved.at("records").items()) {
            require(row.at("key").is_object() && id == sha(row.at("key").dump()) &&
                        row.at("buckets").is_object() && row.at("updated").is_number_integer(),
                    "Invalid observation");
            for (auto &[k, v] : row.items())
                if (k != "key" && k != "buckets")
                    require(v.is_number(), "Invalid profile statistic");
            for (auto &b : row.at("buckets")) {
                require(b.is_object(), "Invalid bucket");
                for (auto &v : b)
                    require(v.is_number(), "Invalid observation");
            }
        }
        records = std::move(saved["records"]);
    } catch (const std::exception &) {
        storage_error = true;
    }
}
Performance::~Performance() {
    flush();
}
void Performance::flush() noexcept {
    if (!dirty)
        return;
    try {
        save(file, J{{"version", 1}, {"records", records}}.dump());
        dirty = storage_error = false;
    } catch (const std::exception &) {
        storage_error = true;
    }
}
J Performance::report() const {
    return {{"records", records}, {"storage_error", storage_error}, {"benchmarks", seeds}};
}
J Performance::identity(const J &hw, const J &w) {
    auto gpus = w.value("gpus", J::array({0}));
    int count = gpus.size(), nodes = w.value("nodes", 1), pp = w.value("pp", 1);
    if (count < 1 || pp < 1 || nodes < 1)
        return nullptr;
    string name;
    for (auto &g : gpus) {
        auto c = card(hw, g.get<int>());
        if (!c && w.value("managed", false))
            return nullptr;
        string device = c ? c->value("name", "") : "external";
        if (!name.empty() && name != device)
            return nullptr;
        name = device;
    }
    auto env = w.value("environment", J::object());
    auto native = hw.value("native", J::object());
    string runtime = w.value("runtime", "external");
    string version = runtime == "docker" ? w.value("image", "") : w.value("sglang_version", "");
    string model = w.value("profile", "");
    if (model == "card" && w.contains("card")) {
        string family = w.at("card").value("family", "");
        bool omni = family == "omni" || family == "tts" || family == "asr" || family == "audio";
        model += "-" + sha(w.at("card").dump() + w.value("tuning", J::object()).dump());
        // On shared memory these workers once took most of what was free for their cache.
        // They no longer do, so what was measured then doesn't count against them.
        if (omni && hw.value("unified", false))
            model += "-capped";
    }
    if (model.empty())
        model = "external-" + sha(w.value("id", "") + "|" + w.value("url", ""));
    return {{"profile", model},
            {"revision", w.value("revision", "")},
            {"arch", hw.value("arch", "unknown")},
            {"gpu", name},
            {"unified", hw.value("unified", false)},
            {"runtime", runtime},
            {"version", version},
            {"cuda", env.value("cuda", native.value("cuda", ""))},
            {"nodes", nodes},
            {"tp", nodes * count / pp},
            {"pp", pp},
            {"rdma", nodes > 1 && hw.value("rdma", false)}};
}
int Performance::available(const J &hw, const J &w) {
    if (hw.value("unified", false))
        return hw.value("available_mib", -1);
    int least = std::numeric_limits<int>::max();
    for (auto &g : w.value("gpus", J::array({0}))) {
        auto c = card(hw, g.get<int>());
        if (!c || c->value("total_mib", 0) <= 0)
            return -1;
        least = std::min(least, c->value("free_mib", -1));
    }
    return least == std::numeric_limits<int>::max() ? -1 : least;
}
string Performance::bucket(bool large, int active) {
    return string(large ? "long_" : "short_") + (active <= 1   ? "1"
                                                 : active <= 4 ? "2_4"
                                                               : "5_plus");
}
J &Performance::entry(const J &key) {
    string id = sha(key.dump());
    if (!records.contains(id)) {
        if (records.size() >= max_profiles) {
            auto oldest = std::min_element(records.begin(), records.end(), [](auto &a, auto &b) {
                return a.at("updated") < b.at("updated");
            });
            records.erase(oldest);
        }
        records[id] = {{"key", key}, {"buckets", J::object()}};
    }
    auto &row = records[id];
    row["updated"] = now();
    dirty = true;
    return row;
}
void Performance::observe(const J &key, const string &bucket, bool success, double elapsed,
                          double first, int output, int bytes, int input, int cached) {
    if (key.is_null())
        return;
    auto &row = entry(key);
    auto &b = row["buckets"][bucket];
    if (b.is_null())
        b = J::object();
    if (!row.contains("failure_rate"))
        row["failure_rate"] = 0.;
    update(row, "failure_rate", success ? 0 : 1);
    if (!success) {
        row["failures"] = row.value("failures", 0LL) + 1;
        return;
    }
    b["samples"] = b.value("samples", 0LL) + 1;
    update(b, "elapsed_ms", elapsed);
    if (first >= 0)
        update(b, "ttft_ms", first);
    if (output > 0)
        update(b, "output_tokens_per_second", 1000. * output / elapsed);
    if (bytes > 0)
        update(b, "visible_bytes_per_second", 1000. * bytes / elapsed);
    if (input > 0 && cached >= 0 && cached <= input)
        update(b, "cache_fraction", double(cached) / input);
}
void Performance::memory(const J &key, int peak, int resident, int64_t startup) {
    if (key.is_null() || peak <= 0)
        return;
    auto &row = entry(key);
    row["peak_mib"] = std::max(row.value("peak_mib", 0), peak);
    if (resident > 0)
        update(row, "resident_mib", resident);
    if (startup > 0)
        update(row, "startup_ms", startup);
}
J Performance::lookup(const J &key) const {
    return records.value(sha(key.dump()), J::object());
}
J Performance::baseline(const J &key) const {
    if (key.is_null() || seeds.empty())
        return {};
    for (auto k : {"arch", "gpu", "unified", "runtime", "version", "cuda"})
        if (seeds.at(k) != key.at(k))
            return {};
    auto model = seeds.at("models").value(key.at("profile").get<string>(), J::object());
    if (model.empty() || key.at("revision") != model.at("revision"))
        return {};
    if (key.at("nodes") == 1 && key.at("tp") == 1 && key.at("pp") == 1)
        return model;
    if (key.at("nodes") == 2 && key.at("rdma") == true &&
        ((key.at("tp") == 2 && key.at("pp") == 1) || (key.at("tp") == 1 && key.at("pp") == 2)))
        return model;
    return {};
}
int Performance::required(const J &key) const {
    if (key.is_null())
        return 0;
    int peak = lookup(key).value("peak_mib", 0);
    auto model = baseline(key);
    if (!model.empty()) {
        string kind = key.at("nodes") == 1 ? "single" : key.at("pp") == 2 ? "pipeline" : "tensor";
        if (model.contains(kind))
            peak = std::max(peak, model.at(kind).value("peak_mib", 0));
    }
    return budget(peak);
}
// A model's own measurement decides at launch, so it decides here too. Each machine goes
// by what it measured itself.
void Performance::measured(J &plan, const J &peers, const J &request, const string &local) const {
    auto apply = [&](J &place) {
        // A split model has a part on each machine. Every one of them needs a measurement,
        // and the largest part decides.
        auto members = place.value("members", J::array({place.at("node")}));
        J spec = {{"profile", "card"},
                  {"managed", true},
                  {"card", plan.at("card")},
                  {"tuning", plan.at("settings")},
                  {"revision", plan.at("card").at("revision")},
                  {"runtime", request.value("runtime", "native")},
                  {"nodes", members.size()},
                  {"pp", members.size() > 1 ? request.value("pp", 1) : 1},
                  {"gpus", place.at("gpus")}};
        for (auto name : {"image", "sglang_version"})
            if (request.contains(name))
                spec[name] = request.at(name);
        int peak = 0, free = std::numeric_limits<int>::max();
        double startup = 0;
        for (auto &member : members) {
            string node = member;
            auto &host = peers.at(node);
            auto &hw = host.at("hardware");
            auto key = identity(hw, spec);
            if (key.is_null())
                return;
            auto record =
                node == local
                    ? lookup(key)
                    : host.value("profiles", J::object()).value(sha(key.dump()), J::object());
            if (record.value("peak_mib", 0) <= 0)
                return;
            peak = std::max(peak, record.at("peak_mib").get<int>());
            // Only the machine that takes requests knows how long a start took.
            startup = std::max(startup, record.value("startup_ms", 0.));
            free = std::min(free, available(hw, spec));
        }
        int need = budget(peak);
        constexpr int64_t mib = 1024 * 1024;
        place["measured"] = peak * mib;
        place["required"] = need * mib;
        place["startup_ms"] = startup;
        place["short"] = "";
        if (!place.at("errors").empty())
            return;
        place["fits"] = place.value("replacing", false) || free < 0 ? "maybe"
                        : free >= need                              ? "yes"
                                                                    : "no";
    };
    for (auto &place : plan.at("candidates"))
        apply(place);
    if (!plan.at("selected").is_null())
        apply(plan.at("selected"));
    // A split model takes several machines and stops when one of them does, so it's only
    // suggested when no single machine will do.
    plan["recommendation"] = nullptr;
    for (bool split : {false, true})
        for (auto fits : {"yes", "maybe"})
            for (auto &place : plan.at("candidates"))
                if (plan.at("recommendation").is_null() && place.contains("members") == split &&
                    place.at("fits") == fits)
                    plan["recommendation"] = place;
}
bool Performance::evictable(const J &w, int64_t idle_ms, int64_t floor) {
    return w.value("managed", false) && !w.value("pinned", false) && !w.contains("members") &&
           !w.value("fake", false) && w.value("nodes", 1) == 1 && w.value("state", "") == "ready" &&
           w.value("active", 0) == 0 && idle_ms >= floor;
}

// Compare one GPU per host. A plan is a snapshot, never a reservation.
J Performance::plan(const J &peers, const J &q) const {
    string profile = q.at("profile"), revision = q.value("revision", "");
    require(profile == "gpt-oss" || profile == "qwen3-small" || profile == "qwen3",
            "Unknown model profile");
    require(revision.size() == 40 && revision.find_first_not_of("0123456789abcdef") == string::npos,
            "Plan with a pinned model revision");
    int clients = q.value("clients", 1);
    require(clients > 0 && clients <= 1024, "Expected 1 to 1024 clients");
    bool shared = q.value("shared_prefix", false), large = q.value("long_prompt", false);
    string goal = q.value("goal", "throughput");
    require(goal == "latency" || goal == "throughput", "Expected latency or throughput");
    string workload = clients == 1 ? (shared ? "warm" : "cold") : (shared ? "shared" : "isolated");
    J spec = {{"profile", profile},
              {"revision", revision},
              {"runtime", "native"},
              {"sglang_version", q.value("sglang_version", "1.0.0")}};
    struct Slot {
        string node;
        int gpu;
        const J *host;
        const J *owner;
    };
    std::vector<Slot> slots;
    for (auto &[id, host] : peers.items()) {
        if (!host.value("online", false) || host.value("busy", false))
            continue;
        auto &hw = host.at("hardware");
        if (!hw.contains("gpus") || hw.value("native", J::object()).contains("error"))
            continue;
        for (const auto &g : hw.at("gpus")) {
            int index = g.value("index", 0);
            const J *owner = nullptr;
            for (auto &w : host.at("workers")) {
                string state = w.value("state", "");
                if (state == "stopped" || state == "staged" || state == "failed")
                    continue;
                for (auto &gpu : w.value("gpus", J::array()))
                    if (gpu == index)
                        owner = &w;
            }
            slots.push_back({id, index, &host, owner});
        }
    }
    J options = J::array();
    auto evaluate = [&](string layout, const Slot &a, const Slot *b) {
        bool group = layout == "tensor" || layout == "pipeline";
        if (b && (a.node == b->node || (group && a.gpu != b->gpu)))
            return;
        spec["nodes"] = group ? 2 : 1;
        spec["pp"] = layout == "pipeline" ? 2 : 1;
        J placements = J::array(), benchmark, first_key;
        double cost = 0, latency = 0, rate = 0, bytes = 0, failures = 0;
        int samples = std::numeric_limits<int>::max(), eviction_count = 0;
        bool all_rates = true, all_latency = true, all_bytes = true;
        string block, group_id;
        for (auto slot : {&a, b}) {
            if (!slot)
                continue;
            auto &host = *slot->host;
            auto &hw = host.at("hardware");
            spec["gpus"] = J::array({slot->gpu});
            auto key = identity(hw, spec);
            if (key.is_null() || (!first_key.is_null() && key != first_key))
                return;
            first_key = key;
            auto seed = baseline(key);
            if (!seed.empty() && !large &&
                (clients == 1 || clients == seed.at("clients").get<int>()) &&
                seed.contains(layout) && seed.at(layout).contains(workload)) {
                auto &v = seed.at(layout).at(workload);
                benchmark = {{"rate", v.at(0)}, {"unit", seed.at("unit")}, {"ttft_ms", v.at(1)}};
            }
            auto record = host.at("profiles").value(sha(key.dump()), J::object());
            int need = std::max(required(key), budget(record.value("peak_mib", 0)));
            int free = available(hw, spec);
            J place = {{"node", slot->node},
                       {"gpu", slot->gpu},
                       {"available_mib", free},
                       {"required_mib", need ? J(need) : J(nullptr)},
                       {"action", "deploy"}};
            if (auto w = slot->owner) {
                auto state = w->value("state", "");
                if (w->value("managed", false) && identity(hw, *w) == key &&
                    (state == "ready" || state == "member")) {
                    place["action"] = "reuse";
                    place["id"] = w->at("id");
                    if (group)
                        group_id = w->value("group_id", "");
                    cost -= 0.05;
                } else if (evictable(*w, w->value("idle_ms", 0LL),
                                     host.value("evict_idle_ms", idle_floor)) &&
                           w->contains("lease_epoch")) {
                    place["action"] = "evict_first";
                    place["id"] = w->at("id");
                    place["lease_epoch"] = w->at("lease_epoch");
                    ++eviction_count;
                    auto previous = w->value("performance", J::object());
                    // Prefer cold, inexpensive workers. Reclaim credit uses measured resident
                    // memory.
                    cost += (previous.value("startup_ms", 0.) + 60000.) /
                            (60000. + w->value("idle_ms", 0LL));
                    if (free >= 0)
                        free += int(previous.value("resident_mib", 0.) * 0.9);
                } else {
                    block = "gpu_in_use";
                }
            }
            if (place["action"] != "reuse" && block.empty()) {
                if (free < 0 || !need)
                    block = "unknown_memory";
                else if (free < need)
                    block = "insufficient_memory";
            }
            placements.push_back(place);
            // Only rank zero serves requests. Other ranks supply memory observations.
            if (group && slot == b)
                continue;
            int load = layout == "replicas" ? (clients + (slot == &a)) / 2 : clients;
            auto bucket_data =
                record.value("buckets", J::object()).value(bucket(large, load), J::object());
            samples = std::min(samples, bucket_data.value("samples", 0));
            failures = std::max(failures, record.value("failure_rate", 0.));
            all_latency &= bucket_data.contains("ttft_ms");
            latency = std::max(latency, bucket_data.value("ttft_ms", 0.));
            all_rates &= bucket_data.contains("output_tokens_per_second");
            rate += load * bucket_data.value("output_tokens_per_second", 0.);
            all_bytes &= bucket_data.contains("visible_bytes_per_second");
            bytes += load * bucket_data.value("visible_bytes_per_second", 0.);
        }
        if (group && (placements[0]["action"] == "reuse" || placements[1]["action"] == "reuse")) {
            if (!a.owner || !b->owner || group_id.empty() ||
                a.owner->value("group_id", "") != group_id ||
                b->owner->value("group_id", "") != group_id || a.owner->value("rank", -1) != 0 ||
                b->owner->value("rank", -1) != 1)
                return;
        }
        if (layout == "replicas" && placements[0].contains("id") && placements[1].contains("id") &&
            placements[0]["action"] == "reuse" && placements[1]["action"] == "reuse" &&
            placements[0]["id"] != placements[1]["id"])
            return;
        J option = {
            {"layout", layout},   {"placements", placements},    {"benchmark", benchmark},
            {"samples", samples}, {"evictions", eviction_count}, {"eligible", block.empty()},
            {"cost", cost},       {"failure_rate", failures}};
        if (!block.empty())
            option["reason"] = block;
        if (group)
            option["fabric"] = a.host->at("hardware").value("rdma", false) &&
                                       b->host->at("hardware").value("rdma", false)
                                   ? "rdma_capable"
                                   : "tcp";
        if (samples >= 3 && all_latency)
            option["learned_ttft_ms"] = latency;
        if (samples >= 3 && all_rates)
            option["estimated_output_tokens_per_second"] = rate;
        if (samples >= 3 && all_bytes)
            option["estimated_visible_bytes_per_second"] = bytes;
        options.push_back(option);
    };
    for (auto &a : slots) {
        evaluate("single", a, nullptr);
        for (auto &b : slots) {
            if (clients > 1 && a.node < b.node)
                evaluate("replicas", a, &b);
            if (a.node < b.node || (a.owner && a.owner->value("rank", -1) == 0)) {
                evaluate("tensor", a, &b);
                evaluate("pipeline", a, &b);
            }
        }
    }
    // Use a common unit across candidates. In particular Harmony visible tokens
    // must never be mixed with reported output tokens (including reasoning).
    bool measured = false, learned = false, tokens = false, bytes = false;
    bool comparable_bytes = true;
    double peak_bytes = 0, peak_benchmark = 0;
    for (auto &o : options)
        if (o["eligible"] == true) {
            measured |= !o["benchmark"].is_null();
            tokens |= o.contains("estimated_output_tokens_per_second");
            bytes |= o.contains("estimated_visible_bytes_per_second");
            if (!o.at("benchmark").is_null()) {
                comparable_bytes &= o.at("benchmark").at("unit") == "visible_tokens_per_second" &&
                                    o.contains("estimated_visible_bytes_per_second");
                peak_bytes =
                    std::max(peak_bytes, o.value("estimated_visible_bytes_per_second", 0.));
                peak_benchmark =
                    std::max(peak_benchmark, o.at("benchmark").at("rate").get<double>());
            }
        }
    // Compare relative speeds only when every measured Harmony candidate has
    // observations. Bytes cannot be converted to tokens using a fixed ratio.
    bool relative = measured && comparable_bytes && peak_bytes > 0 && goal == "throughput";
    string metric = goal == "latency" ? "learned_ttft_ms"
                    : relative || (!measured && !tokens && bytes)
                        ? "estimated_visible_bytes_per_second"
                        : "estimated_output_tokens_per_second";
    for (auto &o : options)
        learned |= o.at("eligible") == true && o.contains(metric);
    for (auto &o : options) {
        auto &bench = o["benchmark"];
        bool known = !bench.is_null();
        double score = 0;
        string source = "conservative";
        if (known) {
            score = goal == "latency" ? 1000. / bench.at("ttft_ms").get<double>()
                                      : bench.at("rate").get<double>();
            source = "benchmark";
        }
        if (o.contains(metric) &&
            (!measured || (known && (relative || goal == "latency" ||
                                     bench["unit"] == "output_tokens_per_second")))) {
            double weight = std::min(1., o["samples"].get<int>() / 16.);
            double observed = o.at(metric);
            if (goal == "latency")
                observed = 1000. / std::max(1., observed);
            if (relative) {
                score /= peak_benchmark;
                observed /= peak_bytes;
            }
            score = known ? score * (1 - weight) + observed * weight : observed;
            source = known && weight < 1 ? "blended" : "observed";
        } else if (!measured && !learned) {
            score = o["layout"] == "single" ? 1 : 0.5;
        }
        o["source"] = source;
        o["score"] =
            score * (1 - o.at("failure_rate").get<double>()) / (1 + o.at("cost").get<double>());
        o.erase("cost");
    }
    std::stable_sort(options.begin(), options.end(), [](const J &x, const J &y) {
        if (x.at("eligible") != y.at("eligible"))
            return x.at("eligible") > y.at("eligible");
        if (x.at("evictions") != y.at("evictions"))
            return x.at("evictions") < y.at("evictions");
        return x.at("score") > y.at("score");
    });
    J recommended;
    if (!options.empty() && options.front()["eligible"] == true)
        recommended = options.front();
    return {{"recommendation", recommended},
            {"options", options},
            {"workload", workload},
            {"goal", goal}};
}
} // namespace mc
