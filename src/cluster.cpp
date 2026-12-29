#include "mc/cluster.hpp"
#include <algorithm>
#include <condition_variable>
#include <future>
#include <iostream>
#include <regex>
#include <set>
namespace mc {
static void pause(std::stop_token stop, std::chrono::milliseconds duration) {
    std::mutex m;
    std::condition_variable_any wake;
    std::unique_lock l(m);
    wake.wait_for(l, stop, duration, [] { return false; });
}
static void validate(const J &desc) {
    string url = desc.at("url"), pin = desc.at("pin");
    require(url.starts_with("https://") && url.find_first_of("@/?# \n\r", 8) == string::npos &&
                pin.starts_with("sha256//") && pin.size() == 52 &&
                sha(pin).substr(0, 24) == desc.at("id").get<string>(),
            "Invalid peer identity");
}
J Cluster::self() {
    auto d = c.descriptor();
    d["token"] = c.peer_secret;
    d["name"] = c.name;
    return d;
}
Cluster::Cluster(const Config &cfg)
    : c(cfg), liveness(std::max<int64_t>(1000, c.options.value("peer_timeout_ms", 5000))),
      keep(std::max<int64_t>(0, c.options.value("event_keep_ms", 3600000))),
      retention(std::max<int64_t>(0, c.options.value("event_retention_ms", 604800000))),
      started(now()), state(c), scheduler(c), intelligence(c, *this), loader(c, *this),
      attachments(c, *this, state) {
    if (fs::exists(c.dir / "peers.json"))
        peers = J::parse(read_file(c.dir / "peers.json"));
    if (fs::exists(c.dir / "removed.json"))
        removed = J::parse(read_file(c.dir / "removed.json"));
    for (auto &[id, _] : removed.items())
        peers.erase(id);
    scheduler.runtime.lenders = [this] { return lenders(); };
    monitor = std::jthread([this](std::stop_token stop) {
        std::map<string, int64_t> missing;
        while (!stop.stop_requested()) {
            scheduler.runtime.probe();
            auto nodes = members();
            tend(nodes, missing);
            try {
                scheduler.runtime.engine.look(nodes);
            } catch (const std::exception &e) {
                std::cerr << "Looking for a newer SGLang failed: " << e.what() << "\n";
            }
            for (int i = 0; i < 30 && !stop.stop_requested(); i++)
                std::this_thread::sleep_for(100ms);
        }
    });
    heart = std::jthread([this](std::stop_token stop) {
        // Every peer gets its own heartbeat, so a slow or unreachable peer
        // cannot delay the others past the liveness window.
        std::map<string, std::jthread> beats;
        int64_t pruned = 0;
        while (!stop.stop_requested()) {
            if (now() - pruned >= 2000) {
                pruned = now();
                try {
                    prune();
                } catch (const std::exception &e) {
                    std::cerr << "Event log pruning failed: " << e.what() << "\n";
                }
            }
            std::set<string> ids;
            {
                std::lock_guard l(mu);
                for (auto &[id, _] : peers.items())
                    ids.insert(id);
            }
            std::erase_if(beats, [&](const auto &beat) { return !ids.contains(beat.first); });
            for (auto &id : ids)
                if (!beats.contains(id))
                    beats.emplace(id, std::jthread([this, id](std::stop_token beat) {
                                      while (!beat.stop_requested()) {
                                          try {
                                              sync(id, true);
                                          } catch (const std::exception &) {
                                          }
                                          pause(beat, 250ms);
                                      }
                                  }));
            pause(stop, 250ms);
        }
        for (auto &[_, beat] : beats)
            beat.request_stop();
    });
    intelligence.start();
    attachments.start();
}
Cluster::~Cluster() {
    attachments.stop();
    loader.stop();
    intelligence.stop();
    heart.request_stop();
    monitor.request_stop();
    heart.join();
    monitor.join();
}
void Cluster::add(const J &desc, const string &told) {
    validate(desc);
    string id = desc.at("id");
    if (id == c.id)
        return;
    require(desc.at("token").get<string>().size() == 64, "Invalid peer token");
    std::lock_guard l(mu);
    // Peers that have not heard of a removal yet still list the removed peer.
    if (removed.contains(id))
        return;
    auto known = peers.value(id, J::object());
    auto next = desc;
    // Only the machine itself can change its name, or peers with old copies would keep
    // changing it back.
    auto name = machine_name(known.value("name", J()));
    if (name.empty())
        name = told;
    next.erase("name");
    if (!name.empty())
        next["name"] = name;
    if (known == next)
        return;
    peers[id] = std::move(next);
    save(c.dir / "peers.json", peers.dump());
}
void Cluster::rename(const string &id, const string &name) {
    std::lock_guard l(mu);
    if (name.empty() || !peers.contains(id) || peers[id].value("name", "") == name)
        return;
    peers[id]["name"] = name;
    save(c.dir / "peers.json", peers.dump());
}
string Cluster::called(const string &id) {
    std::lock_guard l(mu);
    auto name = id == c.id ? c.name : peers.value(id, J::object()).value("name", "");
    if (name.empty())
        return id.substr(0, 8);
    // Two machines can share a hostname. Then the ID tells them apart.
    int same = c.name == name;
    for (auto &peer : peers)
        same += peer.value("name", "") == name;
    return same > 1 ? name + " (" + id.substr(0, 8) + ")" : name;
}
J Cluster::lenders() {
    J out = J::array();
    std::lock_guard l(mu);
    for (auto &[id, peer] : peers.items()) {
        auto host = live.value(id, J::object());
        auto lends = host.value("lends", J());
        if (now() - seen[id] >= liveness || !lends.is_object())
            continue;
        out.push_back(
            {{"id", id},
             {"url", peer.at("url")},
             {"pin", peer.at("pin")},
             {"token", peer.at("token")},
             {"port", lends.at("port")},
             {"bind", lends.at("bind")},
             {"networks", host.value("hardware", J::object()).value("networks", J::array())}});
    }
    return out;
}
Client Cluster::client(const string &id) {
    std::lock_guard l(mu);
    require(peers.contains(id), "Unknown peer", "unknown_peer", 404);
    auto &p = peers[id];
    Client peer{p.at("url"), p.at("token"), p.at("pin")};
    peer.identity = c.dir.string();
    return peer;
}
bool Cluster::admitted(const string &authorization, const string &caller) {
    std::lock_guard l(mu);
    if (!caller.empty()) {
        auto id = sha(caller).substr(0, 24);
        if (removed.contains(id))
            return false;
        if (peers.contains(id) && peers[id].value("pin", "") == caller)
            return true;
    }
    // Callers without an enrolled certificate, such as older versions, can use the
    // shared token until the first removal. That peer knows the token too.
    return removed.empty() && same(authorization, "Bearer " + c.peer_secret);
}
void Cluster::forget(const J &removals) {
    std::lock_guard l(mu);
    bool changed = false;
    for (auto &[id, at] : removals.items()) {
        if (id == c.id || removed.contains(id) || id.size() != 24 ||
            id.find_first_not_of("0123456789abcdef") != string::npos)
            continue;
        removed[id] = at.is_number_integer() ? at : J(now());
        peers.erase(id);
        live.erase(id);
        seen.erase(id);
        replies.erase(id);
        acked.erase(id);
        changed = true;
        std::cerr << "Removed peer " << id << " from the cluster\n";
    }
    if (!changed)
        return;
    save(c.dir / "removed.json", removed.dump());
    save(c.dir / "peers.json", peers.dump());
}
void Cluster::drop(const string &id) {
    std::lock_guard l(mu);
    if (!peers.contains(id))
        return;
    peers.erase(id);
    live.erase(id);
    seen.erase(id);
    replies.erase(id);
    acked.erase(id);
    save(c.dir / "peers.json", peers.dump());
    std::cerr << "Peer " << id << " refused this machine, which was removed from the cluster\n";
}
J Cluster::unpair(const string &id) {
    require(id != c.id, "This machine can't remove itself");
    {
        std::lock_guard l(mu);
        require(peers.contains(id) || removed.contains(id), "Unknown peer", "not_found", 404);
    }
    forget({{id, now()}});
    return {{"id", id}, {"removed", true}};
}
J Cluster::removals() {
    std::lock_guard l(mu);
    return removed;
}
J Cluster::sync(string id, bool bootstrap) {
    auto remote = client(id);
    remote.timeout = 3000;
    J delta, versions = {{"versions", state.versions()}};
    double took = 0;
    try {
        auto from = std::chrono::steady_clock::now();
        delta = remote.call("/sync", versions);
        took = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - from)
                   .count();
    } catch (const Error &e) {
        if (e.code == "peer_removed")
            drop(id);
        throw;
    }
    // Apply removals before anything else in the reply.
    forget(delta.value("removed", J::object()));
    {
        std::lock_guard l(mu);
        if (!peers.contains(id))
            return J::object();
    }
    if (delta.value("snapshot", false)) {
        // The peer pruned events this store still needs. Only the heartbeat copies.
        require(bootstrap, "This peer is still copying cluster state", "catching_up", 503);
        copy(id);
    } else
        state.merge(delta.at("events"));
    auto names = delta.value("names", J::object());
    for (auto &desc : delta.at("peers"))
        add(desc, machine_name(names.value(desc.at("id").get<string>(), J())));
    rename(id, machine_name(delta.at("status").value("name", J())));
    auto here = state.versions();
    auto &there = delta.at("versions");
    int64_t pending = 0, behind = 0;
    for (auto &[k, n] : here.items())
        pending += std::max<int64_t>(0, n.get<int64_t>() - there.value(k, int64_t(0)));
    for (auto &[k, n] : there.items())
        behind += std::max<int64_t>(0, n.get<int64_t>() - here.value(k, int64_t(0)));
    std::lock_guard l(mu);
    seen[id] = now();
    auto &recent = replies[id];
    recent.push_back(took);
    if (recent.size() > 15)
        recent.pop_front();
    live[id] = delta.at("status");
    live[id]["pending"] = pending;
    live[id]["behind"] = behind;
    acked[id] = there;
    return there;
}
void Cluster::synchronize(const string &id) {
    auto wanted = sync(id);
    auto have = state.versions();
    auto missing = [&] {
        for (auto &[origin, n] : wanted.items())
            if (have.value(origin, int64_t(0)) < n.get<int64_t>())
                return true;
        return false;
    };
    while (missing()) {
        auto before = have;
        sync(id);
        have = state.versions();
        require(have != before, "This peer's changes are still arriving", "catching_up", 503);
    }
}
void Cluster::copy(const string &id) {
    std::unique_lock running(copying, std::try_to_lock);
    if (!running)
        return;
    std::cerr << "Copying cluster state from peer " << id << "\n";
    auto remote = client(id);
    remote.timeout = 60000;
    J cursor = nullptr, versions;
    int64_t clock = 0;
    do {
        if (exiting)
            return;
        auto page = remote.call("/snapshot", {{"cursor", cursor}});
        if (versions.is_null()) {
            versions = page.at("versions");
            clock = page.at("clock");
        }
        state.import_rows(page.at("rows"));
        cursor = page.at("next");
        std::lock_guard l(mu);
        seen[id] = now();
    } while (!cursor.is_null());
    state.adopt(versions, clock);
    std::cerr << "Copied cluster state from peer " << id << "\n";
}
void Cluster::prune() {
    auto floors = state.versions();
    {
        // Prune only what every enrolled peer has reported holding.
        std::lock_guard l(mu);
        for (auto &[id, _] : peers.items()) {
            auto reported = acked.find(id);
            for (auto &[origin, n] : floors.items())
                n = std::min(n.get<int64_t>(), reported == acked.end()
                                                   ? int64_t(0)
                                                   : reported->second.value(origin, int64_t(0)));
        }
    }
    auto at = now();
    state.prune(floors, (at - keep) * 1000, retention ? (at - retention) * 1000 : 0);
}
J Cluster::members() {
    auto s = scheduler.status();
    s["intelligence"] = intelligence.summary();
    s["loader"] = loader.summary();
    s["online"] = true;
    s["local"] = true;
    s["pending"] = 0;
    s["behind"] = 0;
    J all = {{c.id, s}};
    std::lock_guard l(mu);
    for (auto &[id, _] : peers.items()) {
        J other = live.value(id, J::object());
        other["name"] = peers[id].value("name", "");
        other["online"] = now() - seen[id] < liveness;
        other["last_seen"] = seen[id];
        if (auto times = replies.find(id); times != replies.end() && !times->second.empty()) {
            // One slow answer doesn't make a slow link.
            auto recent = times->second;
            std::nth_element(recent.begin(), recent.begin() + recent.size() / 2, recent.end());
            other["reply_ms"] = recent[recent.size() / 2];
        }
        other["local"] = false;
        all[id] = other;
    }
    return all;
}
string Cluster::leader() {
    auto nodes = members();
    for (auto &[id, m] : nodes.items())
        if (m["online"] == true)
            return id;
    return c.id;
}
J Cluster::plan(const J &request) {
    auto nodes = members();
    for (auto &[id, host] : nodes.items()) {
        if (!host.value("online", false))
            continue;
        try {
            if (id == c.id)
                host["profiles"] = scheduler.runtime.history().at("records");
            else {
                auto peer = client(id);
                peer.timeout = 2000;
                auto past = peer.call("/profiles", J::object());
                host["profiles"] = past.at("records");
                host["stored"] = past.value("stored", J::array());
            }
        } catch (const Error &) {
            // Only the measurements are missing for a library model.
            host["online"] = request.contains("card");
        }
    }
    if (request.contains("card"))
        return scheduler.runtime.card_plan(nodes, request);
    auto q = request;
    if (!q.contains("sglang_version"))
        q["sglang_version"] = scheduler.runtime.engine.version();
    return scheduler.runtime.plan(nodes, q);
}
// A split model can't run without every one of its parts. Each machine gets its own part
// ready, then waits, and all of them load at once when the last one is ready: a part that
// loads alone gives up long before another has downloaded its weights. A part whose
// others can't run stops, which frees its GPU.
void Cluster::tend(const J &nodes, std::map<string, int64_t> &missing) {
    auto &runtime = scheduler.runtime;
    for (auto &[id, w] : nodes.at(c.id).at("workers").items()) {
        string state = w.at("state"), group = w.value("group_id", "");
        bool preparing = state == "provisioning", pending = state == "waiting",
             loading = state == "updating";
        if (!w.contains("members") ||
            !(preparing || pending || loading || state == "ready" || state == "member" ||
              state == "unhealthy" || state == "draining"))
            continue;
        string ended, away, why;
        bool prepared = true;
        for (auto &member : w.at("members")) {
            string peer = member;
            if (peer == c.id)
                continue;
            if (!nodes.contains(peer) || nodes[peer]["online"] != true) {
                away = peer;
                continue;
            }
            auto &others = nodes[peer]["workers"];
            if (!others.contains(id) || others[id].value("group_id", "") != group) {
                away = peer;
                continue;
            }
            string theirs = others[id].at("state");
            if (theirs == "failed" || theirs == "stopped") {
                ended = peer;
                why = theirs == "stopped" ? "It was stopped there." : others[id].value("error", "");
            }
            prepared = prepared && theirs != "provisioning";
        }
        if (ended.empty() && away.empty()) {
            missing.erase(id);
            if (state == "member") {
                string first = w.at("members").front();
                if (nodes.at(first).at("workers").at(id).at("state") == "ready")
                    runtime.confirm_member(id, group);
            }
            if (pending && prepared)
                try {
                    runtime.manage({{"action", "start"}, {"id", id}, {"group_id", group}});
                } catch (const Error &e) {
                    // Another change on this machine is finishing. Ask again shortly.
                    if (e.code != "busy")
                        runtime.abandon(id, group, e.what());
                }
            continue;
        }
        bool started = !(preparing || pending || loading);
        if (!ended.empty() && !started) {
            missing.erase(id);
            runtime.abandon(id, group,
                            "The part on " + called(ended) + " didn’t start." +
                                (why.empty() ? "" : " " + why));
            continue;
        }
        // Its download can go on. The other machine may be back before it's done.
        if (preparing) {
            missing.erase(id);
            continue;
        }
        auto [it, fresh] = missing.emplace(id, now());
        if (fresh || now() - it->second < (pending ? 60000 : 15000))
            continue;
        missing.erase(id);
        if (!started) {
            runtime.abandon(id, group,
                            "Lost contact with " + called(away) +
                                ", which has another part of this model");
            continue;
        }
        try {
            runtime.manage({{"action", "drain"}, {"id", id}});
            runtime.manage({{"action", "stop"}, {"id", id}});
        } catch (const std::exception &) {
            // Requests or another job still hold it. Tried again after another wait.
        }
    }
}
J Cluster::engine(const J &q) {
    auto nodes = members();
    if (q.value("action", "list") == "list") {
        J out = J::array();
        for (auto &[id, node] : nodes.items())
            out.push_back({{"id", id},
                           {"name", node.value("name", "")},
                           {"online", node.value("online", false)},
                           {"engine", node.value("engine", J())}});
        return out;
    }
    string id = q.value("node", c.id);
    if (id == c.id)
        return scheduler.runtime.engine.change(q);
    require(nodes.contains(id), "Unknown peer", "unknown_peer", 404);
    require(nodes[id]["online"] == true, called(id) + " is offline", "unavailable", 503);
    require(nodes[id].contains("engine"),
            "Update MindCluster on " + called(id) + " to update its SGLang from here", "outdated",
            409);
    return client(id).call("/engine", q);
}
void Cluster::installs(const J &nodes, const string &id, const string &version) {
    // Peers before 0.6.1 don't say, and know only the release they came with. One that has
    // just started hasn't listed its releases yet. Releases this machine doesn't know
    // either are for whoever asks for one to judge.
    auto knows = [&](const string &node) {
        if (!nodes.at(node).contains("engine"))
            return !Engine::newer(version, Engine::base);
        auto known = nodes.at(node)["engine"].value("releases", J::array());
        return known.empty() || !Engine::newer(version, known.back());
    };
    require(!nodes.contains(id) || knows(id) || !knows(c.id),
            "Update MindCluster on " + called(id) + " to run SGLang " + version + " there",
            "outdated", 409);
}
// Where the parts of a split model meet: the first machine's own address, and a port
// away from the ones workers use and the ones the system hands out.
string Cluster::meeting(const string &first, int attempt) {
    string url = c.advertise;
    if (first != c.id) {
        std::lock_guard l(mu);
        require(peers.contains(first), "Unknown peer", "unknown_peer", 404);
        url = peers[first].at("url");
    }
    auto host = url.substr(url.find("://") + 3);
    return host.substr(0, host.rfind(':')) + ":" + std::to_string(28000 + 10 * attempt);
}
// A short preparation lease on every host prevents concurrent group placement.
// Generation is admitted only at rank zero after its readiness probe succeeds.
J Cluster::group(J spec) {
    auto ids = spec.at("members").get<std::vector<string>>();
    require(ids.size() >= 2 && std::set<string>(ids.begin(), ids.end()).size() == ids.size(),
            "Choose distinct hosts");
    auto op = spec.at("action").get<string>();
    auto manage = [&](const string &node, J job) {
        return node == c.id ? scheduler.runtime.manage(job) : client(node).call("/manage", job);
    };
    auto nodes = members();
    if (op == "stop") {
        auto id = spec.at("id").get<string>();
        auto lead = nodes.value(ids.front(), J::object()).value("workers", J::object());
        auto state = lead.value(id, J::object()).value("state", "");
        // One that hasn't started has no requests to finish.
        if (state != "provisioning" && state != "waiting" && state != "updating" &&
            state != "stopped" && state != "failed") {
            auto first = manage(ids.front(), {{"id", id}, {"action", "drain"}});
            require(first.value("active", 0) == 0,
                    "Draining group, retry when requests have finished", "busy", 409);
        }
        std::exception_ptr failure;
        for (auto &node : ids)
            try {
                manage(node, {{"id", id}, {"action", "stop"}});
            } catch (...) {
                failure = std::current_exception();
            }
        if (failure)
            std::rethrow_exception(failure);
        return {{"stopping", ids}};
    }
    require(op == "deploy", "Expected deploy or stop");
    // Every part runs the same SGLang: the newest one that all of the machines use.
    string shared;
    for (auto &id : ids) {
        string theirs = nodes.value(id, J::object())
                            .value("engine", J::object())
                            .value("version", Engine::base);
        if (shared.empty() || Engine::newer(shared, theirs))
            shared = theirs;
    }
    Runtime::deployment_defaults(spec, shared);
    if (spec["runtime"] == "native")
        for (auto &id : ids)
            installs(nodes, id, spec["sglang_version"]);
    if (spec["runtime"] == "docker")
        require(std::regex_match(spec.value("image", ""),
                                 std::regex("lmsysorg/sglang@sha256:[a-f0-9]{64}")),
                "Pin group image digest");
    // Each machine downloads its own copy, so a branch could give them different files.
    auto pinned = [](const J &part) {
        return std::regex_match(part.value("revision", ""), std::regex("[a-f0-9]{40}"));
    };
    if (spec.value("profile", "") == "card") {
        auto &card = spec.at("card");
        spec["revision"] = card.value("revision", "");
        auto parts = card.value("parts", J::object());
        if (auto tokenizer = card.value("tokenizer", J()); tokenizer.is_object())
            parts["tokenizer"] = tokenizer;
        for (auto &[name, part] : parts.items())
            require(pinned(part), "Pin the revision of " + name + " for group");
    }
    require(pinned(spec), "Pin model revision for group");
    bool choose = spec.value("rendezvous", "").empty();
    if (!choose)
        require(
            std::regex_match(spec.value("rendezvous", ""), std::regex("[a-zA-Z0-9.-]+:[0-9]{1,5}")),
            "Set a reachable rendezvous address");
    string fingerprint;
    int pp = spec.value("pp", 1);
    auto gpus = spec.value("gpus", J::array({0}));
    require(!gpus.empty() && gpus.is_array() && pp >= 1 && (gpus.size() * ids.size()) % pp == 0,
            "Invalid parallel layout");
    for (auto &id : ids) {
        require(nodes.contains(id) && nodes[id]["online"] == true, "Unreachable group host",
                "unavailable", 503);
        require(nodes[id].value("joint_start", false),
                "Update MindCluster on " + called(id) + " to split a model with it", "outdated",
                409);
        auto hw = nodes[id].at("hardware");
        auto cards = hw.value("gpus", J::array());
        for (auto &g : gpus) {
            auto index = g.get<size_t>();
            require(index < cards.size(), "Missing GPU", "no_gpu", 409);
            string key = hw.value("arch", "") + ":" + cards.at(index).at("name").get<string>();
            if (fingerprint.empty())
                fingerprint = key;
            require(key == fingerprint, "Group needs matching GPU models and architectures");
        }
    }
    spec["nodes"] = ids.size();
    spec["gpus"] = gpus;
    spec["group_id"] = random_id("group_");
    std::vector<string> held, sent;
    auto release = [&] {
        auto job = spec;
        job["action"] = "abort";
        for (auto &id : held)
            try {
                manage(id, job);
            } catch (...) {
            }
        held.clear();
    };
    try {
        for (int attempt = 0; held.size() < ids.size(); attempt++) {
            if (choose) {
                spec["rendezvous"] = meeting(ids.front(), attempt);
                require(std::regex_match(spec["rendezvous"].get<string>(),
                                         std::regex("[a-zA-Z0-9.-]+:[0-9]{1,5}")),
                        "Set a reachable rendezvous address");
            }
            auto hold = spec;
            hold["action"] = "reserve";
            // SGLang waits for a port someone chose, which may only be busy for a moment.
            if (!choose)
                hold.erase("rendezvous");
            try {
                for (auto &id : ids) {
                    manage(id, hold);
                    held.push_back(id);
                }
            } catch (const Error &e) {
                if (!choose || e.code != "meeting_port" || attempt == 20)
                    throw;
                release();
            }
        }
        spec["action"] = "deploy";
        for (size_t i = 0; i < ids.size(); i++) {
            spec["rank"] = i;
            manage(ids[i], spec);
            sent.push_back(ids[i]);
        }
    } catch (...) {
        release();
        for (auto &id : sent)
            try {
                manage(id, {{"id", spec.at("id")}, {"action", "stop"}});
            } catch (...) {
            }
        throw;
    }
    return {{"id", spec.at("group_id")}, {"members", ids}, {"state", "provisioning"}};
}
J Cluster::invite() {
    std::lock_guard l(mu);
    std::erase_if(invites, [](const auto &entry) { return entry.second < now(); });
    auto d = c.descriptor();
    auto code = random_id("", 32);
    invites[code] = now() + 300000;
    d["invite"] = code;
    d["name"] = c.name;
    return d;
}
J Cluster::pair(J q) {
    validate(q);
    require(q.at("id").get<string>() != c.id, "Cannot pair with this node");
    {
        std::lock_guard l(mu);
        require(!removed.contains(q.at("id").get<string>()),
                "That machine was removed from this cluster", "peer_removed", 403);
    }
    Client remote{q.at("url"), q.at("invite"), q.at("pin"), 5000};
    remote.identity = c.dir.string();
    auto d = remote.call("/join", self());
    require(d.at("id") == q.at("id"), "Peer mismatch");
    auto name = machine_name(d.value("name", J()));
    add(d, name);
    return {{"id", d["id"]}, {"name", name}};
}
// How long a conversation lease lasts unless it's released sooner.
constexpr int64_t lease_ms = 300000;
J Cluster::lock(const J &q) {
    string key = q.at("key"), ticket = random_id();
    {
        std::lock_guard l(mu);
        auto &lease = leases[key];
        auto held = holding.find(key);
        require(lease.second < now() && (held == holding.end() || held->second < now()),
                "Conversation is busy", "busy", 409);
        // Reserved while the other peers are asked, so two leaders asking at once
        // both see the conversation as taken.
        lease = {ticket, now() + lease_ms};
    }
    bool busy = true;
    try {
        busy = taken(key);
    } catch (...) {
    }
    if (busy) {
        unlock({{"key", key}, {"ticket", ticket}});
        require(false, "Conversation is busy", "busy", 409);
    }
    return {{"ticket", ticket}, {"key", key}};
}
J Cluster::held(const J &q) {
    string key = q.at("key"), leader = q.value("leader", "");
    std::lock_guard l(mu);
    auto granted = leases.find(key);
    auto holder = holding.find(key);
    auto wrote = released.find(key);
    return {{"held", (granted != leases.end() && granted->second.second > now()) ||
                         (holder != holding.end() && holder->second > now())},
            {"wrote", wrote != released.end() && wrote->second.first != leader &&
                          now() - wrote->second.second < liveness}};
}
// The leader can change while a lease is held: a peer with a lower ID comes online,
// the leader restarts and forgets its leases, or peers disagree about who is online.
// Before granting a lease, the leader asks the other peers whether they granted or
// hold one on the same key, and refuses while one does. That hands the lease over to
// whichever peer leads now. A peer that just wrote the key under another leader is
// synchronized from first, so the next holder reads its writes.
// The leader asks the peers it counts as online, and every known peer until its first
// syncs. A peer that doesn't answer, such as one on an older version, counts as having
// no lease. Without a consensus protocol, a peer cut off from this one can still write.
bool Cluster::taken(const string &key) {
    std::vector<string> ids;
    {
        std::lock_guard l(mu);
        bool starting = now() - started < liveness;
        for (auto &[id, _] : peers.items())
            if (starting || now() - seen[id] < liveness)
                ids.push_back(id);
    }
    std::vector<std::future<J>> answers;
    for (auto &id : ids)
        answers.push_back(std::async(std::launch::async, [this, id, key] {
            try {
                auto peer = client(id);
                peer.timeout = 2000;
                return peer.call("/held", {{"key", key}, {"leader", c.id}});
            } catch (...) {
                return J::object();
            }
        }));
    bool held = false;
    std::vector<string> writers;
    for (size_t i = 0; i < ids.size(); i++) {
        auto answer = answers[i].get();
        held = held || answer.value("held", false);
        if (answer.value("wrote", false))
            writers.push_back(ids[i]);
    }
    if (held)
        return true;
    for (auto &id : writers)
        try {
            synchronize(id);
        } catch (...) {
            // The next holder would miss its writes. Stay busy until heartbeats copy them.
            return true;
        }
    return false;
}
void Cluster::unlock(const J &q) {
    std::lock_guard l(mu);
    auto it = leases.find(q.at("key").get<string>());
    if (it != leases.end() && it->second.first == q.at("ticket").get<string>())
        leases.erase(it);
}
J Cluster::serial(string key, const std::function<J()> &work) {
    if (key.empty())
        return work();
    const J q = {{"key", key}};
    auto end = now() + 30000;
    auto offline = [&](const string &id) {
        std::lock_guard l(mu);
        seen[id] = 0;
    };
    // The leader's /unlock synchronizes back from this peer before releasing.
    auto leases = [&](const string &id) {
        auto remote = client(id);
        remote.timeout = 10000;
        return remote;
    };
    string head = leader();
    for (;;) {
        bool local = head == c.id;
        J ticket;
        try {
            ticket = local ? lock(q) : leases(head).call("/lock", q);
        } catch (const Error &e) {
            if (now() > end)
                throw;
            if (!local && e.status == 502) {
                offline(head);
                head = leader();
                continue;
            }
            if (e.status != 409)
                throw;
            // Uneven waits, so two peers that refused each other don't retry in step.
            auto wait = 20 + std::stoi(random_id("", 1), nullptr, 16) % 60;
            std::this_thread::sleep_for(std::chrono::milliseconds(wait));
            continue;
        }
        if (!local) {
            // Other peers ask about it if the leader changes while this peer works.
            std::lock_guard l(mu);
            holding[key] = now() + lease_ms;
        }
        // Remembers the write until heartbeats have copied it, for a leader that
        // takes over before then.
        auto wrote = [&] {
            std::erase_if(released, [&](auto &w) { return now() - w.second.second >= liveness; });
            released[key] = {head, now()};
        };
        auto release = [&] {
            if (local) {
                {
                    std::lock_guard l(mu);
                    wrote();
                }
                unlock(ticket);
            } else {
                ticket["source"] = c.id;
                try {
                    leases(head).call("/unlock", ticket);
                } catch (const Error &) {
                    offline(head);
                } catch (...) {
                    // The hold must end anyway, or every leader would refuse the key.
                }
                std::lock_guard l(mu);
                wrote();
                holding.erase(key);
            }
        };
        if (!local) {
            try {
                synchronize(head);
            } catch (const Error &e) {
                // Give the lease back before trying the next leader. Otherwise the
                // old leader keeps the key busy for the full lease when it returns.
                try {
                    release();
                } catch (...) {
                }
                if (e.status != 502 || now() > end)
                    throw;
                offline(head);
                head = leader();
                continue;
            }
        }
        try {
            auto result = work();
            release();
            return result;
        } catch (...) {
            try {
                release();
            } catch (...) {
            }
            throw;
        }
    }
}
Reply Cluster::rpc(Request &r, const Sink &emit) {
    require(r.method == "POST", "Expected POST");
    auto auth = r.headers["authorization"];
    auto &q = r.body;
    {
        std::lock_guard l(mu);
        require(r.caller.empty() || !removed.contains(sha(r.caller).substr(0, 24)),
                "This machine was removed from the cluster", "peer_removed", 403);
    }
    if (r.path == "/join") {
        std::lock_guard l(mu);
        require(auth.starts_with("Bearer "), "Invalid invitation", "unauthorized", 401);
        auto it = invites.find(auth.substr(7));
        require(it != invites.end() && it->second > now(), "Invalid or expired invitation",
                "unauthorized", 401);
        // A removed machine needs a new identity before it can pair again.
        require(!removed.contains(q.value("id", "")), "This machine was removed from the cluster",
                "peer_removed", 403);
        invites.erase(it);
    } else
        require(admitted(auth, r.caller), "Peer authentication required", "unauthorized", 401);
    if (r.path == "/join") {
        add(q, machine_name(q.value("name", J())));
        return self();
    }
    if (r.path == "/sync") {
        // A peer behind the pruned history copies a snapshot. Older peers see no events.
        bool snapshot = state.behind(q.at("versions"));
        auto events = snapshot ? J::array() : state.since(q.at("versions"));
        auto v = state.versions();
        auto status = scheduler.status();
        status["intelligence"] = intelligence.summary();
        status["loader"] = loader.summary();
        status["extraction_backlog"] = state.backlog();
        status["extraction_active"] = state.extracting();
        for (auto &w : status["workers"])
            w.erase("key");
        std::lock_guard l(mu);
        // Names go apart from the peers. A version before names compares whole records, and
        // would save its list again each time two peers differed.
        J others = peers, names = J::object();
        for (auto &[id, desc] : others.items()) {
            if (auto name = desc.value("name", ""); !name.empty())
                names[id] = name;
            desc.erase("name");
        }
        J reply{{"peers", others},  {"names", names}, {"removed", removed},
                {"events", events}, {"versions", v},  {"status", status}};
        if (snapshot)
            reply["snapshot"] = true;
        return reply;
    }
    if (r.path == "/snapshot")
        return state.export_rows(q.value("cursor", J(nullptr)));
    if (r.path == "/lock")
        return lock(q);
    if (r.path == "/held")
        return held(q);
    if (r.path == "/unlock") {
        try {
            synchronize(q.at("source"));
        } catch (...) {
        }
        unlock(q);
        return J::object();
    }
    if (r.path == "/profiles")
        return scheduler.runtime.history();
    if (r.path == "/intelligence")
        return intelligence.admin(q, true);
    // Older peers ask the coordinator before each request.
    if (r.path == "/pick")
        return J{{"id", pick(members(), q.at("model"), q.at("prefix"), q.at("schema"),
                             q.value("large", false), false, q.value("extraction", false))}};
    if (r.path == "/extract")
        return scheduler.execute(q, {}, true);
    if (r.path == "/gateway") {
        GatewayCall call{r.headers["x-mc-method"],   r.headers["x-mc-path"],
                         r.headers["x-mc-model"],    std::move(r.bytes),
                         r.headers["content-type"],  r.headers["range"],
                         r.headers["x-mc-instance"], r.headers["x-mc-cache-salt"]};
        bool buffer = (call.path == "/v1/videos" ||
                       (call.path.starts_with("/v1/videos/") && !call.path.ends_with("/content")));
        return scheduler.forward(std::move(call), buffer ? WireSink{} : r.wire);
    }
    if (r.path == "/infer")
        return scheduler.execute(q, q.value("stream", false) ? emit : Sink{});
    if (r.path == "/attachment")
        return attachments.serve(q);
    if (r.path == "/artifact")
        return scheduler.runtime.artifact(q);
    if (r.path == "/artifact-data") {
        scheduler.runtime.artifact_data(q, r.wire);
        return J::object();
    }
    if (r.path == "/checkpoint")
        return scheduler.runtime.checkpoint(q);
    if (r.path == "/checkpoint-data") {
        scheduler.runtime.checkpoint_data(q, r.wire);
        return J::object();
    }
    if (r.path == "/engine")
        return scheduler.runtime.engine.change(q);
    if (r.path == "/manage")
        return scheduler.runtime.manage(q);
    if (r.path == "/load")
        return loader.load(q);
    if (r.path == "/worker-details")
        return scheduler.runtime.worker_details(q);
    if (r.path == "/worker-benchmark")
        return scheduler.benchmark(q);
    throw Error(404, "not_found", "Unknown peer operation");
}
string Cluster::pick(const J &nodes, const string &model, const string &prefix, bool schema,
                     bool large, bool dispatch, bool extraction, string preferred,
                     const string &endpoint) {
    // A burst can arrive entirely between two heartbeats. Use this ingress's
    // outstanding requests as a lower bound, without counting them twice once
    // the host reports them. The host still enforces the actual capacity.
    auto view = nodes;
    std::lock_guard l(mu);
    for (const auto &[target, count] : dispatched) {
        const auto &[node, alias] = target;
        if (alias != model || !view.contains(node) || !view[node].contains("workers") ||
            !view[node]["workers"].contains(model))
            continue;
        auto &worker = view[node]["workers"][model];
        if (worker.value("active", 0) < count) {
            worker["active"] = count;
            if (node == preferred)
                preferred.clear();
        }
    }
    auto selected =
        Scheduler::select(view, model, prefix, schema, large, preferred, extraction, endpoint);
    if (dispatch)
        ++dispatched[{selected, model}];
    return selected;
}
Cluster::Dispatch::~Dispatch() {
    std::lock_guard lock(cluster.mu);
    auto entry = cluster.dispatched.find(target);
    if (--entry->second == 0)
        cluster.dispatched.erase(entry);
}
// Whether a machine has this model, deployed or only saved in its library.
static bool has(const J &nodes, const string &model) {
    return std::any_of(nodes.begin(), nodes.end(), [&](const J &node) {
        return node.value("workers", J::object()).contains(model) ||
               node.value("library", J::object()).value("cards", J::object()).contains(model);
    });
}
string Cluster::resolve_model(const string &name) {
    auto colon = name.find(':');
    auto alias = state.get("model_aliases", "", name.substr(0, colon), false);
    if (alias.is_null() || alias.value("target", "").empty())
        return name;
    auto target = alias.at("target").get<string>();
    if (colon != string::npos) {
        require(target.find(':') == string::npos, "Alias already selects an adapter");
        target += name.substr(colon);
    }
    return target;
}
// The same rule the gateway applies to its routes.
string Cluster::sole_model(const std::function<bool(const J &)> &serves) {
    std::set<string> ready, cold;
    auto nodes = members();
    for (const auto &[id, peer] : nodes.items()) {
        if (!peer.value("online", false) || !peer.contains("workers"))
            continue;
        for (const auto &[name, worker] : peer.at("workers").items()) {
            if (worker.value("rank", 0) != 0 || !serves(worker))
                continue;
            auto state = worker.value("state", "");
            if (state == "ready")
                ready.insert(name);
            else if ((state == "stopped" || state == "updating") &&
                     intelligence.governed(intelligence.policy(name), id, worker))
                cold.insert(name);
        }
    }
    const auto &found = ready.empty() ? cold : ready;
    require(!found.empty(), "No ready model supports this endpoint", "not_found", 404);
    require(found.size() == 1, "Specify a model when multiple models support this endpoint");
    return *found.begin();
}
J Cluster::chat_options(const string &name) {
    auto model = resolve_model(name);
    model.resize(std::min(model.size(), model.find(':')));
    J found;
    auto nodes = members();
    for (const auto &peer : nodes) {
        if (!peer.value("online", false) || !peer.contains("workers") ||
            !peer.at("workers").contains(model))
            continue;
        const auto &worker = peer.at("workers").at(model);
        auto options = worker.value("chat_options", J::object());
        if (!options.is_object())
            options = J::object();
        // Copies of one model agree, except where one was started by an older version.
        options["images"] = reads_images(worker);
        if (found.is_null() || options.size() > found.size() ||
            (options["images"] == true && found["images"] == false))
            found = std::move(options);
    }
    return found;
}
J Cluster::generate(J r, const Sink &emit, bool extraction) {
    r["model"] = resolve_model(r.at("model"));

    string model = r.at("model"), key = Scheduler::prefix(r);
    bool images = has_images(r.at("input"));
    bool large = images || r.at("input").dump().size() >= 32768;
    bool schema = r.contains("text") &&
                  r.at("text").value("format", J::object()).value("type", "") == "json_schema";
    auto nodes = members();
    // Adapter requests share the base worker's admission limit and leases.
    auto separator = model.find(':');
    auto requested = model;
    model.resize(separator == string::npos ? model.size() : separator);
    if (!extraction && has(nodes, model)) {
        intelligence.request(model);
        intelligence.load_on_demand(nodes, model, [&](const J &worker) {
            return worker.value("chat_capable", true) &&
                   (!schema || worker.value("schema", true)) && (!images || reads_images(worker)) &&
                   model_adapter(worker, requested);
        });
    }
    if (images)
        for (auto &node : nodes)
            if (node.contains("workers") && node["workers"].contains(model) &&
                !reads_images(node["workers"].at(model)))
                node["workers"].erase(model);
    if (separator != string::npos) {
        for (auto &node : nodes) {
            if (!node.contains("workers") || !node["workers"].contains(model))
                continue;
            auto &w = node.at("workers").at(model);
            if (!model_adapter(w, requested))
                node["workers"].erase(model);
        }
    }
    // Every peer routes with its own view: worker loads from heartbeats a quarter second
    // old at most, plus its own requests still in flight. Asking the coordinator first
    // added a round trip to each request, and its answer only broke exact ties.
    string id;
    std::exception_ptr last_failure;
    for (;;) {
        try {
            id = pick(nodes, model, key, schema, large, true, extraction, id);
        } catch (const Error &e) {
            if (!extraction && e.status == 429)
                intelligence.request(model, true);
            if (last_failure)
                std::rethrow_exception(last_failure);
            throw;
        }
        Dispatch dispatch{*this, {id, model}};
        bool sent = false;
        J final;
        Sink relay = [&](const string &s) {
            if (s.size() < 10 && s.find("[DONE]") != string::npos)
                return;
            auto e = J::parse(s);
            string type = e.at("type");
            if (type == "response.completed" || type == "response.incomplete" ||
                type == "response.failed")
                final = e.at("response");
            sent = true;
            emit(s);
        };
        try {
            r["stream"] = bool(emit);
            Sink out = emit ? relay : Sink{};
            if (id == c.id)
                return scheduler.execute(r, out, extraction);
            // The peer applies the same limits to its worker. The margin lets its
            // error arrive before this side gives up.
            auto peer = client(id);
            peer.idle = c.idle_timeout + 10000;
            peer.timeout = emit ? peer.idle : c.response_timeout + 10000;
            auto res = peer.call(extraction ? "/extract" : "/infer", r, out);
            if (!emit)
                return res;
            require(!final.is_null(), "Worker stream ended prematurely", "stream_failed", 502);
            return final;
        } catch (const Error &e) {
            if (!extraction && e.status == 429)
                intelligence.request(model, true);
            if (sent || (e.status != 429 && e.status != 502 && e.status != 503))
                throw;
            nodes.erase(id);
            if (nodes.empty())
                throw;
            last_failure = std::current_exception();
            id.clear();
        }
    }
}
WireReply Cluster::forward_to(const string &node, GatewayCall call, const WireSink &stream,
                              const J &worker) {
    if (node == c.id)
        return scheduler.forward(std::move(call), stream);
    auto peer = client(node);
    // The peer applies the same deadline to its worker. The margin lets its error
    // arrive before this side gives up.
    peer.timeout = gateway_deadline(call.path, worker, c.response_timeout) + 10000;
    peer.idle = c.idle_timeout + 10000;
    peer.headers = {{"X-MC-Method", call.method},
                    {"X-MC-Path", call.path},
                    {"X-MC-Model", call.model},
                    {"X-MC-Instance", call.instance},
                    {"X-MC-Cache-Salt", call.cache_salt}};
    if (!call.range.empty())
        peer.headers["Range"] = call.range;
    return peer.forward("POST", "/gateway", call.bytes, call.content_type, stream);
}

namespace {
// For a body the gateway rewrote. Only the machine that answered stays from the worker's.
Headers json_headers(const Headers &from) {
    Headers headers{{"content-type", "application/json"}};
    if (auto node = from.find("x-mindcluster-node"); node != from.end())
        headers.insert(*node);
    return headers;
}
bool good(int status) {
    return status >= 200 && status < 300;
}
bool retryable(int status) {
    return status == 429 || status >= 500;
}
WireReply video_response(WireReply reply, const string &id) {
    if (!good(reply.status))
        return reply;
    auto video = J::parse(reply.bytes, nullptr, false);
    require(video.is_object(), "Worker returned an invalid video job", "upstream_error", 502);
    video["id"] = id;
    for (auto key : {"url", "urls", "file_path", "file_paths", "lidar", "remixed_from_video_id"})
        video.erase(key);
    reply.headers = json_headers(reply.headers);
    reply.bytes = video.dump();
    return reply;
}
// SGLang Diffusion names the file each image was saved to on the worker's host, and a
// worker URL for it. Gateway clients get the image itself.
WireReply image_response(WireReply reply) {
    if (!good(reply.status))
        return reply;
    auto images = J::parse(reply.bytes, nullptr, false);
    require(images.is_object(), "Worker returned an invalid image response", "upstream_error", 502);
    if (auto data = images.find("data"); data != images.end() && data->is_array())
        for (auto &image : *data)
            if (image.is_object())
                for (auto key : {"url", "file_path", "file_paths"})
                    image.erase(key);
    for (auto key : {"url", "urls", "file_path", "file_paths"})
        images.erase(key);
    reply.headers = json_headers(reply.headers);
    reply.bytes = images.dump();
    return reply;
}
} // namespace

WireReply Cluster::gateway(GatewayCall call, const string &owner, const WireSink &stream) {
    call.cache_salt = sha("gateway/" + owner);
    if (call.path.starts_with("/v1/videos/")) {
        auto public_id = call.path.substr(11);
        bool content = public_id.ends_with("/content");
        if (content)
            public_id.resize(public_id.size() - 8);
        auto job = state.get("video_jobs", owner, public_id);
        string job_id = job.at("worker_id");
        require(video_id(job_id), "Invalid video job");
        call.model = job.at("worker");
        call.instance = job.at("instance");
        call.path = "/v1/videos/" + job_id + (content ? "/content" : "");
        auto response = forward_to(job.at("node"), call, content ? stream : WireSink{});
        if (call.method == "DELETE" && good(response.status))
            state.erase("video_jobs", owner, public_id);
        return content ? response : video_response(std::move(response), public_id);
    }
    auto nodes = members();
    std::set<string> available;
    // A version before the Messages API has no route for it.
    bool messages = call.path.starts_with("/v1/messages");
    string outdated;
    if (!call.model.empty())
        call.model = resolve_model(call.model);
    auto colon = call.model.find(':');
    string alias = call.model.substr(0, colon);
    if (!call.model.empty())
        require(model_alias(alias) &&
                    (colon == string::npos || model_alias(call.model.substr(colon + 1))),
                "Invalid model name");
    auto compatible = [&](const J &worker) {
        return supports_gateway(worker, call) && model_adapter(worker, call.model);
    };
    if (messages)
        for (auto &[id, peer] : nodes.items())
            if (!peer.value("messages", false)) {
                if (peer.value("online", false) &&
                    peer.value("workers", J::object()).contains(alias))
                    outdated = id;
                peer["online"] = false;
            }
    if (alias.empty()) {
        std::set<string> cold;
        bool ready = false;
        for (const auto &[id, peer] : nodes.items()) {
            if (!peer.value("online", false) || !peer.value("gateway", false))
                continue;
            for (const auto &[name, worker] : peer.at("workers").items()) {
                if (!compatible(worker) || worker.value("rank", 0) != 0)
                    continue;
                ready |= worker.at("state") == "ready";
                if (worker.at("state") == "stopped" || worker.at("state") == "updating")
                    if (intelligence.governed(intelligence.policy(name), id, worker))
                        cold.insert(name);
            }
        }
        if (!ready && !cold.empty()) {
            require(cold.size() == 1, "Specify a model when multiple models support this endpoint");
            alias = call.model = *cold.begin();
        }
    }
    if (!alias.empty() && has(nodes, alias)) {
        intelligence.request(alias);
        intelligence.load_on_demand(nodes, alias, compatible);
    }
    require(outdated.empty() ||
                std::any_of(nodes.begin(), nodes.end(),
                            [&](const J &peer) {
                                return peer.value("online", false) &&
                                       peer.value("workers", J::object()).contains(alias);
                            }),
            "Update MindCluster on " + called(outdated) + " to use the Messages API with it",
            "outdated", 409);
    bool named = false;
    // Why the named model can't take this call, when it serves the endpoint.
    string refusal;
    for (auto &peer : nodes) {
        if (!peer.value("online", false) || !peer.value("gateway", false) ||
            !peer.contains("workers")) {
            peer["online"] = false;
            continue;
        }
        auto &workers = peer["workers"];
        for (auto it = workers.begin(); it != workers.end();) {
            bool matching_name = alias.empty() || it.key() == alias;
            named |= matching_name;
            if (!matching_name || !compatible(it.value())) {
                if (matching_name && !alias.empty() && refusal.empty())
                    refusal = gateway_refusal(it.value(), call);
                it = workers.erase(it);
                continue;
            }
            if (it.value().value("state", "") == "ready" && it.value().value("rank", 0) == 0)
                available.insert(it.key());
            ++it;
        }
    }
    if (alias.empty()) {
        require(!available.empty(), "No ready model supports this endpoint", "not_found", 404);
        require(available.size() == 1,
                "Specify a model when multiple models support this endpoint");
        alias = call.model = *available.begin();
        intelligence.request(alias);
    } else if (named && std::none_of(nodes.begin(), nodes.end(), [&](const J &peer) {
                   return peer.value("online", false) && peer.at("workers").contains(alias);
               })) {
        throw Error(400, "unsupported_model",
                    refusal.empty() ? "Model does not support this endpoint or adapter" : refusal);
    }

    bool video = call.path == "/v1/videos";
    // Image responses are read whole, to take the worker's file paths out.
    bool image = call.path.starts_with("/v1/images/");
    std::optional<WireReply> last_reply;
    std::exception_ptr last_failure;
    for (;;) {
        string node;
        try {
            try {
                node = pick(nodes, alias, "", false, call.bytes.size() >= 32768, true, false, {},
                            call.path);
            } catch (const Error &e) {
                if (e.code != "capacity")
                    throw;
                // Remote heartbeats can still show a finished request as active.
                // Try the owning peer, which enforces its current admission limit.
                auto fresh = nodes;
                for (auto &[id, peer] : fresh.items())
                    if (id != c.id && peer.value("online", false) &&
                        peer["workers"].contains(alias))
                        peer["workers"][alias]["active"] = 0;
                node = pick(fresh, alias, "", false, call.bytes.size() >= 32768, true, false, {},
                            call.path);
            }
        } catch (const Error &e) {
            if (e.status == 429)
                intelligence.request(alias, true);
            if (last_reply)
                return std::move(*last_reply);
            if (last_failure)
                std::rethrow_exception(last_failure);
            throw;
        }
        Dispatch dispatch{*this, {node, alias}};
        if (video)
            call.instance = nodes.at(node).at("workers").at(alias).at("instance");
        bool sent = false;
        // Tells the application which machine answered.
        auto machine = called(node);
        WireSink relay = [&](int status, const Headers &headers, std::string_view bytes) {
            sent = true;
            auto with = headers;
            with["x-mindcluster-node"] = machine;
            stream(status, with, bytes);
        };
        try {
            auto response = forward_to(node, call, !video && !image && stream ? relay : WireSink{},
                                       nodes.at(node).at("workers").at(alias));
            response.headers["x-mindcluster-node"] = machine;
            if (image && good(response.status))
                return image_response(std::move(response));
            if (video && good(response.status)) {
                auto data = J::parse(response.bytes, nullptr, false);
                require(data.is_object() && data.contains("id") && data.at("id").is_string(),
                        "Worker returned no video job ID", "upstream_error", 502);
                string id = data.at("id");
                require(video_id(id), "Worker returned an invalid video ID", "upstream_error", 502);
                auto public_id = random_id("video_");
                state.put("video_jobs", owner,
                          {{"id", public_id},
                           {"worker_id", id},
                           {"node", node},
                           {"worker", call.model},
                           {"instance", call.instance},
                           {"model", alias},
                           {"created_at", now() / 1000}});
                return video_response(std::move(response), public_id);
            }
            if (sent || !retryable(response.status) || (video && response.status != 429))
                return response;
            if (response.status == 429)
                intelligence.request(alias, true);
            last_failure = {};
            last_reply = std::move(response);
        } catch (const Error &error) {
            if (error.status == 429)
                intelligence.request(alias, true);
            if (sent || !retryable(error.status) || (video && error.status != 429))
                throw;
            last_reply.reset();
            last_failure = std::current_exception();
        }
        nodes.erase(node);
    }
}
} // namespace mc
