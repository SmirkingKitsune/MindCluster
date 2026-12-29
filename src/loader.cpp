#include "mc/loader.hpp"
#include "mc/cluster.hpp"
#include <algorithm>
#include <iostream>
#include <tuple>

namespace mc {
namespace {
using namespace std::chrono_literals;
// How old a machine's memory reading may be, and how long a load that failed isn't
// tried again there.
constexpr int64_t fresh_ms = 15000, retry_ms = 30000;
// How long a model that ended can take to give its memory back.
constexpr int64_t settle_ms = 5000;

J object(const J &from, const string &key) {
    auto found = from.find(key);
    return found != from.end() && found->is_object() ? *found : J::object();
}
bool idle_state(const string &state) {
    return state == "stopped" || state == "failed" || state == "staged";
}
bool overlap(const J &a, const J &b) {
    auto gpus = a.value("gpus", J::array());
    for (const auto &gpu : b.value("gpus", J::array()))
        if (std::find(gpus.begin(), gpus.end(), gpu) != gpus.end())
            return true;
    return false;
}
// What a model takes, in MiB: measured where it has run before, or else its size.
struct Need {
    int measured = 0, weights = 0, estimate = 0;
    bool known() const {
        return measured > 0 || weights > 0;
    }
    // A model this machine can't hold however much is unloaded.
    bool beyond(const J &hw) const {
        int total = 0;
        if (hw.value("unified", false))
            total = hw.value("ram_mib", 0);
        else
            for (const auto &gpu : hw.value("gpus", J::array()))
                total = std::max(total, gpu.value("total_mib", 0));
        return total > 0 && (measured ? measured : weights) >= total;
    }
    // The rules of the launch itself. See shortfall() in provisioning.py.
    bool fits(const J &hw, int free) const {
        if (free < 0 || !known())
            return false;
        if (measured)
            return free >= measured;
        if (!hw.value("unified", false))
            return free >= weights + std::max(2048, int(weights * 0.15));
        return free >= estimate || (free >= weights && free >= 0.75 * hw.value("ram_mib", 0));
    }
};
Need need(const J &host, const J &worker, bool saved) {
    auto library = object(host, "library");
    auto size = object(object(library, saved ? "cards" : "deployments"), worker.value("id", ""));
    return {worker.value("required_mib", 0), size.value("weights_mib", 0),
            size.value("required_mib", 0)};
}
// The memory that unloading a deployment gives back, counted low.
int resident(const J &host, const J &worker) {
    double measured = object(worker, "performance").value("resident_mib", 0.);
    return int(0.9 * (measured > 0 ? measured : need(host, worker, false).weights));
}
const J *rule_for(const J &rules, const string &node, const J &worker) {
    auto rule = rules.find(worker.value("id", ""));
    if (rule == rules.end() || Runtime::replica_key(worker) != rule->value("replica_key", ""))
        return nullptr;
    const auto &peers = rule->at("peers");
    return std::find(peers.begin(), peers.end(), node) == peers.end() ? nullptr : &*rule;
}
// Whether a scaling policy needs this replica to keep its minimum.
bool kept(const J &nodes, const J &rules, const string &node, const J &worker) {
    const auto *rule = rule_for(rules, node, worker);
    if (!rule || rule->value("min_replicas", 0) <= 0)
        return false;
    int ready = 0;
    for (const auto &[id, host] : nodes.items()) {
        auto copy = object(object(host, "workers"), worker.at("id"));
        ready += host.value("online", false) && copy.value("state", "") == "ready" &&
                 rule_for(rules, id, copy);
    }
    return ready <= rule->value("min_replicas", 0);
}
// Whether a request may unload this. A video being made holds no lease, and a video
// model's jobs end with it, so those stay until they are stopped by hand, as in scaling.
bool standing(const J &worker) {
    return !worker.value("managed", false) || worker.value("pinned", false) ||
           Runtime::replica_key(worker).empty();
}
bool can_start(const J &host, const J &worker) {
    auto state = worker.value("state", "");
    if (worker.value("stopped_by_hand", false))
        return false;
    if (!host.value("loads", false) || !worker.value("managed", false) ||
        worker.value("fake", false) || worker.value("external", false) ||
        worker.contains("members") || worker.value("nodes", 1) != 1)
        return false;
    if (need(host, worker, false).beyond(object(host, "hardware")))
        return false;
    // One that failed isn't tried again until someone starts or deploys it, or each
    // request would unload other models for it. One that only ended with its machine or
    // its daemon is.
    return (state == "stopped" && worker.value("error", "").empty()) ||
           (state == "failed" && worker.value("interrupted", false));
}
} // namespace

Loader::Loader(const Config &config, Cluster &cluster) : c(config), cluster(cluster) {}

string Loader::availability(const J &host, const J &worker) {
    auto state = worker.value("state", ""), id = worker.value("id", "");
    if (state == "ready")
        return "ready";
    if (object(object(host, "loader"), "loading").contains(id))
        return "loading";
    if (state == "updating" || state == "starting")
        return "loading";
    // A new deployment downloads its files first, unless they are here already.
    if (state == "provisioning") {
        auto card = object(worker, "card").value("id", "");
        auto entry = object(object(object(host, "library"), "cards"), card);
        return entry.value("downloaded", false) ? "loading" : "not_downloaded";
    }
    if (can_start(host, worker))
        return "sleeping";
    if (state == "failed" || state == "unhealthy" || !worker.value("error", "").empty())
        return "failed";
    return state == "stopped" && worker.value("stopped_by_hand", false) ? "stopped" : "unavailable";
}
string Loader::availability(const J &nodes, const J &host, const J &worker) {
    auto found = availability(host, worker);
    return found == "sleeping" && !stopped_on(nodes, worker).empty() ? "stopped" : found;
}
string Loader::stopped_on(const J &nodes, const J &worker) {
    // A copy that ended under an earlier version has no time.
    auto ended = worker.value("stopped_at", int64_t(0));
    for (const auto &[node, host] : nodes.items()) {
        auto copy = object(object(host, "workers"), worker.value("id", ""));
        if (copy.value("stopped_by_hand", false) && copy.value("stopped_at", ended) >= ended)
            return node;
    }
    return "";
}
string Loader::card_availability(const J &host, const string &card) {
    auto entry = object(object(object(host, "library"), "cards"), card);
    if (!entry.value("downloaded", false))
        return "not_downloaded";
    if (object(object(host, "loader"), "loading").contains(card))
        return "loading";
    auto hw = object(host, "hardware");
    // SGLang itself may still need installing, which is a download too.
    bool able = host.value("loads", false) && !hw.value("gpus", J::array()).empty() &&
                !object(hw, "native").contains("error") &&
                entry.value("sglang_version", J()).is_string() &&
                !need(host, {{"id", card}}, true).beyond(hw);
    return able ? "sleeping" : "unavailable";
}
string Loader::lifecycle(const string &availability) {
    return availability == "ready"                                   ? "active"
           : availability == "loading" || availability == "sleeping" ? "deprecated"
                                                                     : "retired";
}
std::set<string> Loader::saved(const J &nodes, const J &host) {
    std::set<string> found;
    auto cards = object(object(host, "library"), "cards");
    for (const auto &[id, _] : cards.items())
        found.insert(id);
    // Its deployment speaks for it, whatever it's called there.
    auto here = object(host, "workers");
    for (const auto &[id, _] : here.items())
        found.erase(id);
    for (const auto &peer : nodes) {
        auto workers = object(peer, "workers");
        for (const auto &[id, worker] : workers.items()) {
            auto card = object(worker, "card").value("id", "");
            // One that someone stopped doesn't come back on another machine either, even
            // while the one it was stopped on is offline.
            if (worker.value("stopped_by_hand", false)) {
                found.erase(id);
                found.erase(card);
            } else if (peer.value("online", false) && !card.empty() && card != id &&
                       lifecycle(availability(peer, worker)) != "retired")
                found.erase(card);
        }
    }
    return found;
}
J Loader::stand_in(const J &host, const string &card) {
    auto entry = object(object(object(host, "library"), "cards"), card);
    auto details = object(entry, "card");
    J worker = {{"id", card},      {"state", "stopped"},
                {"managed", true}, {"profile", "card"},
                {"card", details}, {"chat_capable", details.value("family", "") == "llm"},
                {"schema", false}};
    if (entry.contains("vision"))
        worker["vision"] = entry.at("vision");
    return worker;
}

Loader::Choice Loader::choose(const J &nodes, const string &model, const Accepts &accepts,
                              const J &rules, const string &only) {
    Choice best;
    // Higher is better: no eviction, then the longest unused of the last ones evicted,
    // fewer evictions, an existing deployment, and the most memory to spare.
    std::tuple<bool, int64_t, int, bool, int> rank;
    int64_t failed_at = 0;
    for (const auto &[node, host] : nodes.items()) {
        if (!host.value("online", false) || (!only.empty() && node != only))
            continue;
        auto workers = object(host, "workers");
        bool deployed = workers.contains(model);
        if (!deployed && !saved(nodes, host).contains(model))
            continue;
        best.known = true;
        auto worker = deployed ? workers.at(model) : stand_in(host, model);
        if (worker.value("rank", 0) != 0 || !accepts(worker))
            continue;
        best.accepted = true;
        auto found = deployed ? availability(nodes, host, worker) : card_availability(host, model);
        best.loading |= found == "loading";
        best.off |= found == "stopped";
        if (found == "failed" && best.error.empty())
            best.error = worker.value("error", "");
        if (found != "sleeping")
            continue;
        best.loadable = true;
        if (auto past = object(object(object(host, "loader"), "errors"), model);
            now() - past.value("at", int64_t(0)) < retry_ms) {
            if (past.value("at", int64_t(0)) > failed_at) {
                failed_at = past.at("at");
                best.error = past.value("error", "");
            }
            continue;
        }
        const auto &hw = host.at("hardware");
        if (host.value("busy", false) || !object(object(host, "loader"), "loading").empty() ||
            now() - host.value("hardware_sample_at", int64_t(0)) >= fresh_ms) {
            best.changing = true;
            continue;
        }
        bool settling = host.value("hardware_sample_at", int64_t(0)) <
                        host.value("changed_at", int64_t(0)) + settle_ms;
        J targets = J::array();
        if (deployed)
            targets.push_back(worker);
        else
            for (const auto &gpu : hw.value("gpus", J::array())) {
                worker["gpus"] = J::array({gpu.value("index", 0)});
                targets.push_back(worker);
            }
        for (const auto &target : targets) {
            auto wanted = need(host, target, !deployed);
            if (const auto *rule = rule_for(rules, node, target); rule && wanted.measured)
                wanted.measured = std::max(wanted.measured, rule->value("minimum_free_mib", 0));
            int free = Performance::available(hw, target);
            bool shared = hw.value("unified", false), blocked = false;
            // What must go, for its GPU or port, and what else could.
            std::vector<const J *> leaving, others;
            for (const auto &other : workers) {
                if (other.at("id") == target.at("id") || idle_state(other.value("state", "")))
                    continue;
                bool gpu = overlap(target, other);
                bool conflict = gpu || (target.value("port", 0) &&
                                        target.value("port", 0) == other.value("port", 0));
                if (!conflict && !shared)
                    continue;
                bool stays = standing(other) || kept(nodes, rules, node, other);
                if (stays ||
                    !Performance::evictable(other, other.value("idle_ms", int64_t(0)),
                                            host.value("evict_idle_ms", Performance::idle_floor)) ||
                    !other.contains("lease_epoch")) {
                    // Without a conflict it only keeps its memory.
                    if (conflict) {
                        blocked = true;
                        (stays ? best.held : best.used) = true;
                    }
                    continue;
                }
                if (conflict)
                    leaving.push_back(&other);
                else if (resident(host, other) > 0)
                    others.push_back(&other);
            }
            if (blocked)
                continue;
            auto idle = [](const J *w) { return w->value("idle_ms", int64_t(0)); };
            auto longest = [&](const J *a, const J *b) { return idle(a) > idle(b); };
            std::sort(others.begin(), others.end(), longest);
            for (const auto *other : leaving)
                if (shared || overlap(target, *other))
                    free += resident(host, *other);
            size_t required = leaving.size();
            for (const auto *other : others) {
                if (wanted.fits(hw, free))
                    break;
                leaving.push_back(other);
                free += resident(host, *other);
            }
            if (!wanted.fits(hw, free)) {
                best.changing |= settling;
                continue;
            }
            // Keep the ones that turn out not to be needed, the latest used first.
            for (size_t i = leaving.size(); i-- > required;)
                if (int less = free - resident(host, *leaving[i]); wanted.fits(hw, less)) {
                    free = less;
                    leaving.erase(leaving.begin() + i);
                }
            std::sort(leaving.begin(), leaving.end(), longest);
            std::tuple score{leaving.empty(), leaving.empty() ? 0 : idle(leaving.back()),
                             -int(leaving.size()), deployed, free};
            if (!best.node.empty() && score <= rank)
                continue;
            rank = score;
            best.node = node;
            best.target = target;
            best.saved = !deployed;
            best.evict = J::array();
            for (const auto *other : leaving)
                best.evict.push_back(
                    {{"id", other->at("id")}, {"lease_epoch", other->at("lease_epoch")}});
        }
    }
    return best;
}

J Loader::summary() {
    std::lock_guard lock(mu);
    for (auto it = errors.begin(); it != errors.end();)
        it = now() - it->at("at").get<int64_t>() < 2 * retry_ms ? std::next(it) : errors.erase(it);
    return {{"loading", loading}, {"errors", errors}};
}
void Loader::stop() {
    job.request_stop();
    if (job.joinable())
        job.join();
}
J Loader::load(const J &request) {
    string id = request.at("id");
    // Another machine may have begun since the asking one last heard from it.
    auto nodes = cluster.members();
    for (const auto &[node, host] : nodes.items())
        if (node != c.id && host.value("online", false))
            if (object(object(host, "loader"), "loading").contains(id))
                return {{"loading", true}};
    // What makes room is decided here again, from this machine's workers as they are now.
    auto choice =
        choose(nodes, id, [](const J &) { return true; }, cluster.intelligence.rules(nodes), c.id);
    if (choice.loading)
        return {{"loading", true}};
    require(!choice.node.empty(), "This machine has no room for the model now", "busy", 409);
    std::lock_guard lock(mu);
    if (loading.contains(id))
        return {{"loading", true}};
    require(loading.empty(), "Another model is loading here", "busy", 409);
    J evicting = J::array();
    for (const auto &other : choice.evict)
        evicting.push_back(other.at("id"));
    loading[id] = {{"at", now()}, {"evicting", evicting}};
    errors.erase(id);
    // The last job has ended, since nothing is loading.
    job = std::jthread([this, choice](std::stop_token token) { run(token, choice); });
    return {{"loading", true}};
}
J Loader::settled(std::stop_token token, const string &id) {
    for (;;) {
        auto worker = object(cluster.scheduler.runtime.status().at("workers"), id);
        auto state = worker.value("state", "");
        if (state != "updating" && state != "provisioning")
            return worker;
        require(!token.stop_requested() && !exiting, "The daemon is stopping", "stopping", 503);
        std::this_thread::sleep_for(200ms);
    }
}
void Loader::run(std::stop_token token, const Choice &choice) {
    string id = choice.target.at("id"), problem;
    auto &runtime = cluster.scheduler.runtime;
    try {
        int64_t freed = 0;
        for (const auto &other : choice.evict) {
            string name = other.at("id");
            std::cerr << "Unloading " << name << " to make room for " << id << "\n";
            runtime.manage(
                {{"action", "evict"}, {"id", name}, {"lease_epoch", other.at("lease_epoch")}});
            require(settled(token, name).value("state", "") == "stopped",
                    name + " couldn't be unloaded", "busy", 409);
            freed = now();
        }
        // The memory shows as free in the first reading after the last one ended, or in
        // one of the next few.
        for (auto until = now() + 30000;; std::this_thread::sleep_for(200ms)) {
            require(!token.stop_requested() && !exiting, "The daemon is stopping", "stopping", 503);
            auto host = runtime.status();
            const auto &hw = host.at("hardware");
            auto wanted = need(host, choice.target, choice.saved);
            if (choice.evict.empty() ||
                (host.at("hardware_sample_at") > freed &&
                 wanted.fits(hw, Performance::available(hw, choice.target))))
                break;
            require(now() < until, "Unloading other models didn't free the memory it needs",
                    "no_capacity", 503);
        }
        if (choice.saved) {
            auto card = runtime.catalog("cards", {{"action", "resolve"}, {"id", id}});
            auto host = runtime.status();
            std::set<int> ports;
            for (const auto &worker : host.at("workers"))
                ports.insert(worker.value("port", 0));
            int port = 30000;
            while (ports.contains(port) || !Runtime::bindable(port))
                ++port;
            auto entry = object(object(object(host, "library"), "cards"), id);
            require(entry.value("downloaded", false), "Its files were removed", "not_found", 404);
            runtime.manage({{"action", "deploy"},
                            {"profile", "card"},
                            {"id", id},
                            {"card", card},
                            {"tuning", {{"preset", "latency"}}},
                            {"revision", card.at("revision")},
                            {"runtime", "native"},
                            {"install", "auto"},
                            {"sglang_version", entry.at("sglang_version")},
                            {"gpus", choice.target.at("gpus")},
                            {"port", port}});
        } else
            runtime.manage({{"action", "start"}, {"id", id}});
        auto worker = settled(token, id);
        if (worker.value("state", "") != "ready")
            problem = worker.value("error", "It didn't start");
    } catch (const std::exception &e) {
        problem = e.what();
    }
    if (!problem.empty())
        std::cerr << "Loading " << id << " for a request failed: " << problem << "\n";
    std::lock_guard lock(mu);
    loading.erase(id);
    if (!problem.empty())
        errors[id] = {{"at", now()}, {"error", problem}};
}
} // namespace mc
