#include "mc/intelligence.hpp"
#include "mc/cluster.hpp"
#include <algorithm>
#include <cmath>
#include <fstream>
#include <iostream>

namespace mc {
namespace {
using namespace std::chrono_literals;
constexpr int64_t bucket_ms = 5000;
constexpr int64_t window_ms = 20000;
constexpr int64_t day_ms = 86400000;
constexpr size_t max_samples = 5760;

const J *worker_at(const J &node, const string &name) {
    if (!node.contains("workers"))
        return nullptr;
    const auto &workers = node.at("workers");
    auto found = workers.find(name);
    return found == workers.end() ? nullptr : &*found;
}
// The reason can hold paths of that machine, so an application isn't told it.
string not_loaded(const string &model) {
    return model + " didn't load. Its page in Models says why.";
}
// Says why a model that isn't running can't be loaded for a request. Returns false where
// the routing that follows has the better answer.
bool refuse(const Loader::Choice &choice, const J &nodes, const string &model) {
    if (!choice.known)
        return false;
    bool deployed = std::any_of(nodes.begin(), nodes.end(), [&](const J &node) {
        return node.value("online", false) && worker_at(node, model);
    });
    if (!choice.accepted) {
        require(deployed, "Model does not support this request", "unsupported_model");
        return false;
    }
    if (!choice.loadable) {
        require(!choice.off, model + " was stopped by hand. Start it in Models to use it again.",
                "unavailable", 503);
        require(choice.error.empty(), not_loaded(model), "unavailable", 503);
        require(deployed, model + " isn't downloaded, or no machine can load it for a request",
                "model_not_found", 404);
        return false;
    }
    require(choice.error.empty(), not_loaded(model), "unavailable", 503);
    Error full(503, "no_capacity",
               choice.used ? "There's no room to load " + model +
                                 " while other models are in use. Retry the request later."
               : choice.changing
                   ? "The machine that has room for " + model +
                         " is loading or unloading another model. Retry the request shortly."
               : choice.held
                   ? "There's no room to load " + model +
                         ". The models in its place are pinned, or can't be unloaded for a request."
                   : "There isn't enough free memory to load " + model + ".");
    if (choice.used || choice.changing)
        full.retry_after = choice.used ? 30 : 5;
    throw full;
}
int option(const J &q, const string &name, int fallback, int low, int high) {
    auto number = q.value(name, J(fallback));
    require(number.is_number_integer() && number >= low && number <= high, "Invalid " + name);
    return number.get<int>();
}
bool installed(const J &worker) {
    auto state = worker.value("state", "");
    return !Runtime::replica_key(worker).empty() && (state == "ready" || state == "stopped");
}
bool occupied(const J &node, const J &target) {
    for (const auto &other : node.at("workers")) {
        if (other.at("id") == target.at("id") || other.at("state") == "stopped" ||
            other.at("state") == "failed" || other.at("state") == "staged")
            continue;
        const auto &gpus = target.at("gpus");
        for (const auto &gpu : other.value("gpus", J::array()))
            if (std::find(gpus.begin(), gpus.end(), gpu) != gpus.end())
                return true;
        if (target.value("port", 0) && target.value("port", 0) == other.value("port", 0))
            return true;
    }
    return false;
}
int budget(const J &nodes, const J &policy, const J &host, const J &worker) {
    int need = std::max(worker.value("required_mib", 0), policy.value("minimum_free_mib", 0));
    auto key = Performance::identity(host.at("hardware"), worker);
    if (key.is_null())
        return 0;
    auto name = policy.at("id").get<string>();
    for (const auto &peer : nodes)
        if (const auto *other = worker_at(peer, name);
            other && peer.contains("hardware") &&
            Runtime::replica_key(*other) == policy.at("replica_key").get_ref<const string &>() &&
            Performance::identity(peer.at("hardware"), *other) == key)
            need = std::max(need, other->value("required_mib", 0));
    return need;
}
int headroom(const J &nodes, const J &policy, const J &host, const J &worker) {
    if (host.value("busy", false) || now() - host.value("hardware_sample_at", 0LL) >= 15000 ||
        occupied(host, worker))
        return -1;
    auto need = budget(nodes, policy, host, worker);
    auto free = Performance::available(host.at("hardware"), worker);
    return need > 0 && free >= 0 ? free - need : -1;
}
} // namespace

Intelligence::Intelligence(const Config &config, Cluster &cluster)
    : c(config), cluster(cluster),
      sample_period(1000LL * option(c.options, "telemetry_seconds", 15, 2, 300)) {
    std::ifstream file(c.dir / "utilization.jsonl");
    string line;
    while (std::getline(file, line)) {
        auto sample = J::parse(line, nullptr, false);
        if (sample.is_object() && sample.contains("at") && sample.at("at").is_number_integer() &&
            sample.at("at") >= now() - day_ms && sample.contains("totals")) {
            samples.push_back(std::move(sample));
            if (samples.size() > max_samples)
                samples.pop_front();
        }
    }
    // Compact the file on the next sample after loading the retained window.
    appended = 240;
}
void Intelligence::start() {
    controller = std::jthread([this](std::stop_token token) { cycle(token); });
}
void Intelligence::stop() {
    controller.request_stop();
    controller.join();
}
void Intelligence::signal() {
    std::lock_guard lock(mu);
    pending = true;
    wake.notify_one();
}
J Intelligence::policy(const string &id) {
    return cluster.state.get("scaling_policies", "", id, false);
}
J Intelligence::rules(const J &nodes) {
    J found = J::object();
    for (const auto &rule : cluster.state.list("scaling_policies", ""))
        if (rule.value("enabled", false) &&
            nodes.value(rule.at("owner").get<string>(), J::object()).value("online", false))
            found[rule.at("id").get<string>()] = rule;
    return found;
}
bool Intelligence::governed(const J &rule, const string &peer, const J &worker) const {
    if (rule.is_null() || !rule.value("enabled", false) ||
        Runtime::replica_key(worker) != rule.at("replica_key").get_ref<const string &>())
        return false;
    const auto &enrolled = rule.at("peers");
    return std::find(enrolled.begin(), enrolled.end(), peer) != enrolled.end();
}
void Intelligence::request(const string &model, bool pressure) {
    std::lock_guard lock(mu);
    int64_t at = now();
    if (!demand.contains(model) && demand.size() >= 128) {
        auto oldest =
            std::min_element(demand.begin(), demand.end(), [](const auto &a, const auto &b) {
                return a.second.last < b.second.last;
            });
        demand.erase(oldest);
    }
    auto &row = demand[model];
    row.last = at;
    auto &count = row.windows[at / bucket_ms * bucket_ms];
    if (pressure)
        ++count.second;
    else
        ++count.first;
    while (!row.windows.empty() && row.windows.begin()->first < at - 2 * window_ms - bucket_ms)
        row.windows.erase(row.windows.begin());
}
void Intelligence::warm(const string &model) {
    if (auto rule = policy(model); !rule.is_null() && rule.value("enabled", false)) {
        std::lock_guard lock(mu);
        if (demand.size() < 128 || demand.contains(model)) {
            auto &row = demand[model];
            auto at = now();
            if (row.warm_until <= at) {
                pending = true;
                wake.notify_one();
            }
            row.warm_until = at + 10000;
        }
    }
    auto nodes = cluster.members();
    for (const auto &peer : nodes)
        if (auto worker = worker_at(peer, model);
            worker && peer.value("online", false) && worker->at("state") == "ready")
            return;
    try {
        string node;
        begin(
            nodes, model, [](const J &worker) { return worker.value("chat_capable", true); }, node);
    } catch (const Error &) {
        // The work stays due, and asks again.
    }
}
J Intelligence::summary() {
    std::lock_guard lock(mu);
    int64_t at = now();
    J view = J::object();
    for (const auto &[model, row] : demand) {
        if (at - row.last >= day_ms && row.warm_until <= at)
            continue;
        int recent = 0, prior = 0, rejected = 0;
        for (const auto &[from, count] : row.windows) {
            if (from >= at - window_ms)
                recent += count.first;
            else if (from >= at - 2 * window_ms)
                prior += count.first;
            // Rejections in any bucket that overlaps the last bucket_ms, so pressure
            // doesn't vanish the moment a new bucket begins.
            if (from > at - 2 * bucket_ms)
                rejected += count.second;
        }
        view[model] = {{"recent", recent},
                       {"prior", prior},
                       {"pressure", rejected},
                       {"last_request_at", row.last},
                       {"warming_requested", row.warm_until > at}};
    }
    return {{"demand", view}, {"decisions", decisions}, {"supported", true}};
}

bool Intelligence::begin(const J &nodes, const string &model,
                         const std::function<bool(const J &)> &compatible, string &node) {
    auto policies = rules(nodes);
    if (policies.contains(model)) {
        // The controller starts a replica only where there is room already.
        const auto &rule = policies.at(model);
        bool can_load = false;
        for (const auto &[id, peer] : nodes.items())
            if (auto w = worker_at(peer, model);
                w && peer.value("online", false) && governed(rule, id, *w) && compatible(*w) &&
                (w->at("state") == "updating" || w->at("state") == "starting" ||
                 (w->at("state") == "stopped" && headroom(nodes, rule, peer, *w) >= 0)))
                can_load = true;
        if (can_load) {
            if (rule.at("owner") == c.id.c_str())
                signal();
            return true;
        }
    }
    auto choice = Loader::choose(nodes, model, compatible, policies);
    if (choice.loading)
        return true;
    if (choice.node.empty())
        return refuse(choice, nodes, model);
    try {
        if (choice.node == c.id)
            cluster.loader.load({{"id", model}});
        else {
            auto peer = cluster.client(choice.node);
            peer.timeout = 2500;
            peer.call("/load", {{"id", model}});
        }
    } catch (const Error &e) {
        // Usually something else changed there since its last heartbeat.
        if (e.code != "busy")
            std::cerr << cluster.called(choice.node) << " can't load " << model << ": " << e.what()
                      << "\n";
        Error busy(503, "no_capacity",
                   "The machine chosen for " + model + " is busy. Retry the request shortly.");
        busy.retry_after = 5;
        throw busy;
    }
    node = choice.node;
    return true;
}
bool Intelligence::load_on_demand(J &nodes, const string &model,
                                  const std::function<bool(const J &)> &compatible) {
    auto ready = [&](const J &members) {
        for (const auto &peer : members)
            if (auto worker = worker_at(peer, model);
                worker && peer.value("online", false) && worker->at("state") == "ready" &&
                worker->value("rank", 0) == 0 && compatible(*worker))
                return true;
        return false;
    };
    // When the last load for a request failed, by the clock of the machine it failed on.
    auto failures = [&] {
        J found = J::object();
        for (const auto &[id, peer] : nodes.items()) {
            auto errors = peer.value("loader", J::object()).value("errors", J::object());
            found[id] = errors.value(model, J::object()).value("at", int64_t(0));
        }
        return found;
    };
    if (ready(nodes))
        return false;
    string node;
    auto before = failures();
    if (!begin(nodes, model, compatible, node))
        return false;
    // Keep HTTP slots available when a cold GPU worker takes minutes to load.
    auto until = std::chrono::steady_clock::now() + 3s;
    do {
        if (exiting)
            return false;
        std::this_thread::sleep_for(100ms);
        nodes = cluster.members();
        if (ready(nodes))
            return true;
        require(node.empty() || failures().value(node, J()) == before.value(node, J()),
                not_loaded(model), "unavailable", 503);
    } while (std::chrono::steady_clock::now() < until);
    Error loading(503, "model_loading", model + " is loading. Retry the request shortly.");
    loading.retry_after = 5;
    throw loading;
}

void Intelligence::capture(const J &node) {
    int64_t at = node.value("hardware_sample_at", 0LL);
    if (!at)
        return;
    // Disk writes and history queries must not block the inference demand counters.
    std::lock_guard lock(history_mu);
    if (!samples.empty() && at - samples.back().at("at").get<int64_t>() < sample_period)
        return;
    const auto &hardware = node.at("hardware");
    J point = {{"at", at}, {"totals", node.at("inference_totals")}, {"gpus", J::array()}};
    for (auto key : {"ram_mib", "available_mib", "unified"})
        if (hardware.contains(key))
            point[key] = hardware.at(key);
    for (const auto &gpu : hardware.value("gpus", J::array())) {
        J reading = J::object();
        for (auto key : {"index", "uuid", "util", "total_mib", "free_mib"})
            if (gpu.contains(key))
                reading[key] = gpu.at(key);
        point["gpus"].push_back(reading);
    }
    int active = 0, capacity = 0;
    for (const auto &worker : node.at("workers"))
        if (worker.value("state", "") == "ready") {
            active += worker.value("active", 0);
            capacity += worker.value("capacity", 0);
        }
    point["active"] = active;
    point["capacity"] = capacity;
    samples.push_back(point);
    while (samples.size() > max_samples || samples.front().at("at") < at - day_ms)
        samples.pop_front();
    auto path = c.dir / "utilization.jsonl";
    if (++appended >= 240) {
        string data;
        for (const auto &sample : samples)
            data += sample.dump() + '\n';
        save(path, data);
        appended = 0;
    } else {
        std::ofstream file(path, std::ios::app);
        file << point.dump() << '\n';
        if (!file)
            appended = 240;
    }
}

J Intelligence::series(int minutes) {
    std::lock_guard lock(history_mu);
    auto begin =
        std::lower_bound(samples.begin(), samples.end(), now() - minutes * 60000LL,
                         [](const J &point, int64_t cutoff) { return point.at("at") < cutoff; });
    size_t step = std::max<size_t>(1, (samples.end() - begin + 238) / 239);
    J points = J::array();
    for (auto it = begin; it != samples.end();) {
        auto point = *it;
        if (!points.empty()) {
            const auto &previous = points.back();
            const auto &a = previous.at("totals"), &b = point.at("totals");
            double seconds =
                (point.at("at").get<int64_t>() - previous.at("at").get<int64_t>()) / 1000.;
            if (seconds > 0 && a.at("started_at") == b.at("started_at")) {
                auto delta = [&](const string &key) {
                    return b.at(key).get<double>() - a.at(key).get<double>();
                };
                point["requests_per_second"] = delta("requests") / seconds;
                point["tokens_per_second"] = delta("tokens") / seconds;
                point["failed_requests"] = delta("failures");
                if (auto n = delta("first_samples"); n > 0)
                    point["ttft_ms"] = delta("first_total_ms") / n;
                // Samples from before models were counted say nothing about them.
                if (a.contains("models") && b.contains("models")) {
                    auto &rates = point["models"] = J::object();
                    for (auto &[id, after] : b.at("models").items()) {
                        auto before = a.at("models").value(id, J::object());
                        auto grew = [&](const char *key) {
                            return after.at(key).get<double>() - before.value(key, 0.);
                        };
                        auto &rate = rates[id];
                        rate["requests_per_second"] = grew("requests") / seconds;
                        rate["tokens_per_second"] = grew("tokens") / seconds;
                        rate["failed_requests"] = grew("failures");
                        if (auto n = grew("first_samples"); n > 0)
                            rate["ttft_ms"] = grew("first_total_ms") / n;
                    }
                }
            }
        }
        points.push_back(std::move(point));
        if (it + 1 == samples.end())
            break;
        auto distance = samples.end() - it - 1;
        it += std::min(step, size_t(distance));
    }
    for (auto &point : points)
        point.erase("totals");
    return {{"node", c.id}, {"points", points}, {"sample_seconds", sample_period / 1000}};
}

J Intelligence::admin(const J &q, bool relayed) {
    string action = q.value("action", "list");
    if (action == "list")
        return cluster.state.list("scaling_policies", "");
    auto forward = [&](const string &id) {
        require(!relayed, "Request arrived on the wrong intelligence controller", "wrong_owner",
                409);
        auto client = cluster.client(id);
        client.timeout = 5000;
        auto result = client.call("/intelligence", q);
        if (action == "save")
            try {
                cluster.synchronize(id);
            } catch (const Error &) {
                // Policy edits are durable on the controller after acknowledgement.
            }
        return result;
    };
    if (action == "history") {
        string node = q.value("node", c.id);
        return node == c.id ? series(option(q, "minutes", 60, 5, 1440)) : forward(node);
    }
    string name = q.at("model");
    require(model_alias(name), "Invalid model name");
    auto nodes = cluster.members();
    if (action == "placement") {
        auto node = q.value("node", "");
        const J *source = nullptr;
        for (const auto &[id, peer] : nodes.items())
            if ((node.empty() || node == id) && peer.value("online", false))
                if (auto *w = worker_at(peer, name); w && w->value("managed", false)) {
                    source = w;
                    break;
                }
        require(source != nullptr, "Choose a managed model deployment", "model_not_found", 404);
        if (source->contains("card")) {
            auto request = source->value("tuning", J::object());
            request["card"] = source->at("card");
            request["runtime"] = source->value("runtime", "native");
            request["install"] = source->value("install", "auto");
            request["alias"] = name;
            request["node"] = node;
            request["gpus"] = source->at("gpus");
            auto result = cluster.plan(request);
            result["kind"] = "card";
            return result;
        }
        int observed = 1;
        for (const auto &peer : nodes) {
            auto view = peer.value("intelligence", J::object()).value("decisions", J::object());
            if (view.contains(name))
                observed = std::max(
                    observed, int(std::ceil(view.at(name).value("forecast_concurrency", 0.))));
        }
        auto request = q;
        request["clients"] = option(q, "clients", std::min(observed, 1024), 1, 1024);
        request["profile"] = source->at("profile");
        request["revision"] = source->at("revision");
        request["sglang_version"] = source->value("sglang_version", "1.0.0");
        auto result = cluster.plan(request);
        result["kind"] = "distributed";
        result["clients"] = request.at("clients");
        return result;
    }
    require(action == "save", "Unknown cluster intelligence operation", "not_found", 404);
    auto old = policy(name);
    string owner = old.is_null() ? q.value("owner", c.id) : old.at("owner").get<string>();
    if (owner != c.id)
        return forward(owner);
    std::lock_guard lock(policies_mu);
    old = policy(name);
    require(!old.is_null() ||
                std::all_of(
                    nodes.begin(), nodes.end(),
                    [](const J &node) {
                        return node.value("online", false) &&
                               node.value("intelligence", J::object()).value("supported", false);
                    }),
            "Bring all upgraded peers online to establish a policy controller", "unavailable", 503);
    if (!old.is_null() && !q.value("enabled", true)) {
        old["enabled"] = false;
        return cluster.state.put("scaling_policies", "", old);
    }
    auto enrolled = q.value("peers", old.is_null() ? J::array({c.id}) : old.at("peers"));
    require(enrolled.is_array() && !enrolled.empty() && enrolled.size() <= 32,
            "Choose 1 to 32 replica peers");
    std::set<string> unique;
    string key;
    for (const auto &id_value : enrolled) {
        string id = id_value;
        require(unique.insert(id).second && nodes.contains(id) &&
                    nodes.at(id).value("online", false) &&
                    nodes.at(id).value("intelligence", J::object()).value("supported", false),
                "Choose distinct, online peers that support scaling");
        auto worker = worker_at(nodes.at(id), name);
        require(worker && installed(*worker),
                "Each replica must already be provisioned and ready or stopped");
        auto same = Runtime::replica_key(*worker);
        require(key.empty() || key == same,
                "Choose matching pinned model revisions and runtime settings");
        key = same;
    }
    int max = option(q, "max_replicas", enrolled.size(), 1, enrolled.size());
    int min = option(q, "min_replicas", 0, 0, max);
    J row = {{"id", name},
             {"owner", c.id},
             {"peers", enrolled},
             {"replica_key", key},
             {"enabled", q.value("enabled", true)},
             {"min_replicas", min},
             {"max_replicas", max},
             {"target_percent", option(q, "target_percent", 75, 25, 95)},
             {"idle_seconds", option(q, "idle_seconds", 300, 10, 86400)},
             {"minimum_free_mib", option(q, "minimum_free_mib", 0, 0, 16777216)},
             {"events", old.is_null() ? J::array() : old.at("events")}};
    // A new policy may warm a minimum immediately, even without traffic.
    auto result = cluster.state.put("scaling_policies", "", row);
    signal();
    return result;
}

J Intelligence::balance(const J &rule, const J &nodes) {
    string model = rule.at("id");
    int64_t at = now(), last = 0;
    int ready = 0, warming = 0, active = 0, capacity = 0, recent = 0, prior = 0, pressure = 0;
    bool pending_work = false;
    double elapsed = 0., latency_samples = 0., startup_seconds = 20.;
    int idle_seconds = rule.at("idle_seconds");
    int64_t idle_ms = idle_seconds * 1000LL;
    int64_t longest_idle = -1;
    string cold, scale_in;
    int best_margin = -1;
    J placements = J::array();
    const auto &events = rule.at("events");
    for (const auto &[id, host] : nodes.items()) {
        if (!host.value("online", false))
            continue;
        auto signals = host.value("intelligence", J::object()).value("demand", J::object());
        if (signals.contains(model)) {
            const auto &load = signals.at(model);
            recent += load.value("recent", 0);
            prior += load.value("prior", 0);
            pressure += load.value("pressure", 0);
            pending_work |= load.value("warming_requested", false);
            last = std::max(last, std::min(at, load.value("last_request_at", int64_t(0))));
        }
        auto w = worker_at(host, model);
        if (!w)
            continue;
        string state = w->at("state");
        bool controlled = governed(rule, id, *w);
        if (state == "ready" && w->value("rank", 0) == 0 &&
            Runtime::replica_key(*w) == rule.at("replica_key").get_ref<const string &>()) {
            active += w->value("active", 0);
            capacity += w->value("capacity", 0);
            auto profile = w->value("performance", J::object());
            startup_seconds = std::max(startup_seconds, profile.value("startup_ms", 0.) / 1000.);
            for (const auto &bucket : profile.value("buckets", J::object())) {
                double count = std::min(16., bucket.value("samples", 0.));
                elapsed += count * bucket.value("elapsed_ms", 0.);
                latency_samples += count;
            }
        }
        if (!controlled)
            continue;
        int margin = state == "stopped" ? headroom(nodes, rule, host, *w) : -1;
        if (margin >= 0 && !w->value("error", "").empty() &&
            std::any_of(events.begin(), events.end(), [&](const J &event) {
                return event.at("node") == id.c_str() && event.at("action") == "start" &&
                       at - event.at("at").get<int64_t>() < 60000;
            }))
            margin = -1;
        if (state == "stopped" && margin > best_margin) {
            best_margin = margin;
            cold = id;
        }
        if (state == "ready") {
            ++ready;
            int64_t idle = w->value("idle_ms", 0LL);
            if (idle >= idle_ms && idle > longest_idle && !w->value("pinned", false) &&
                w->value("active", 0) == 0 && !host.value("busy", false)) {
                longest_idle = idle;
                scale_in = id;
            }
        } else if (state == "starting" || state == "updating" || state == "provisioning") {
            ++warming;
        }
        placements.push_back({{"node", id},
                              {"state", state},
                              {"free_mib", Performance::available(host.at("hardware"), *w)},
                              {"required_mib", budget(nodes, rule, host, *w)},
                              {"start_eligible", margin >= 0}});
    }
    double duration =
        latency_samples ? std::clamp(elapsed / latency_samples / 1000., .05, 180.) : 1.;
    double window = window_ms / 1000.;
    double lead = std::clamp(startup_seconds, 5., 120.);
    double rate = recent / window;
    double trend = (recent - prior) / window / window;
    double projected = std::clamp(rate + trend * lead, 0., 4 * rate);
    double forecast = std::max(double(active), projected * duration);
    double target = rule.at("target_percent").get<int>() / 100.;
    int min = rule.at("min_replicas"), max = rule.at("max_replicas");
    bool quiet = at - last >= idle_ms;
    // A short idle timeout can expire before the cold-start request window does.
    bool recent_request = !quiet && last && at - last < 12000;
    J result = {{"ready", ready},
                {"warming", warming},
                {"capacity", capacity},
                {"active", active},
                {"requests_per_second", rate},
                {"pressure", pressure},
                {"forecast_concurrency", forecast},
                {"lead_seconds", lead},
                {"placements", placements},
                {"reason", "within_target"}};
    int64_t previous = events.empty() ? 0 : events.back().at("at").get<int64_t>();
    int64_t cooldown = std::clamp(idle_ms / 3, int64_t(5000), int64_t(60000));
    bool wake_after_stop = !capacity && (recent_request || pending_work) && !events.empty() &&
                           events.back().at("action") == "stop" &&
                           events.back().at("status") == "accepted";
    if (warming || (!wake_after_stop && at - previous < cooldown)) {
        result["reason"] = warming ? "loading" : "cooldown";
        return result;
    }
    string action, node, reason;
    if (ready < max &&
        (ready < min || (!capacity && (recent_request || pending_work)) || pressure > 0 ||
         (!quiet && capacity && recent >= 5 && forecast >= capacity * target))) {
        reason = ready < min ? "minimum"
                 : !capacity ? "incoming_request"
                 : pressure  ? "capacity_pressure"
                             : "demand_forecast";
        if (cold.empty()) {
            result["reason"] = "no_eligible_replica";
            return result;
        }
        node = cold;
        action = "start";
    } else if (ready > min && !scale_in.empty() && !pressure && !pending_work) {
        const auto &worker = nodes.at(scale_in).at("workers").at(model);
        int remaining = capacity - worker.value("capacity", 0);
        bool spare = remaining > 0 && forecast <= remaining * target * .5;
        if (quiet || spare) {
            node = scale_in;
            action = "stop";
            reason = quiet ? "idle" : "spare_capacity";
        }
    }
    if (action.empty())
        return result;
    const auto &host = nodes.at(node);
    const auto &worker = host.at("workers").at(model);
    J event = {{"at", at}, {"action", action}, {"node", node}, {"reason", reason}};
    try {
        J spec = {{"action", "auto-" + action},
                  {"id", model},
                  {"replica_key", rule.at("replica_key")},
                  {"lease_epoch", worker.at("lease_epoch")},
                  {"idle_ms", idle_ms},
                  {"required_mib", budget(nodes, rule, host, worker)}};
        if (node == c.id)
            cluster.scheduler.runtime.manage(spec);
        else {
            auto peer = cluster.client(node);
            peer.timeout = 2500;
            peer.call("/manage", spec);
        }
        event["status"] = "accepted";
    } catch (const std::exception &e) {
        event["status"] = "blocked";
        event["error"] = e.what();
    }
    auto update = rule;
    update["events"].push_back(event);
    if (update["events"].size() > 32)
        update["events"].erase(update["events"].begin());
    cluster.state.put("scaling_policies", "", update);
    result["reason"] = reason;
    result["latest_action"] = event;
    return result;
}

void Intelligence::cycle(std::stop_token token) {
    while (!token.stop_requested()) {
        try {
            capture(cluster.scheduler.runtime.status());
            J updates = J::object();
            auto policies = cluster.state.list("scaling_policies", "");
            for (const auto &candidate : policies) {
                if (token.stop_requested())
                    return;
                if (!candidate.value("enabled", false) || candidate.at("owner") != c.id.c_str())
                    continue;
                std::lock_guard lock(policies_mu);
                auto id = candidate.at("id").get<string>();
                auto current = policy(id);
                if (!current.is_null() && current.value("enabled", false))
                    updates[id] = balance(current, cluster.members());
            }
            std::lock_guard lock(mu);
            decisions = std::move(updates);
        } catch (const std::exception &) {
            // Telemetry and automation never prevent inference when a peer or disk is unavailable.
        }
        std::unique_lock lock(mu);
        wake.wait_for(lock, token, 750ms, [&] { return pending; });
        pending = false;
    }
}
} // namespace mc
