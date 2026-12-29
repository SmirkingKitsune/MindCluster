// Where a model that a request names is loaded, and what makes room for it.
#include "mc/loader.hpp"
#include <iostream>
using namespace mc;
#define CHECK(x)                                                                                   \
    do {                                                                                           \
        if (!(x))                                                                                  \
            throw std::runtime_error(#x);                                                          \
    } while (false)

static J gpu(int index) {
    return {{"index", index}, {"name", "GPU"}, {"total_mib", 48000}, {"free_mib", 46000}};
}
static J machine(bool unified, int gpus, int free) {
    J hw = {
        {"unified", unified}, {"ram_mib", 120000}, {"available_mib", free}, {"gpus", J::array()}};
    for (int i = 0; i < gpus; i++)
        hw["gpus"].push_back(gpu(i));
    return {{"online", true},
            {"loads", true},
            {"hardware", hw},
            {"hardware_sample_at", now()},
            {"library", {{"cards", J::object()}, {"deployments", J::object()}}},
            {"workers", J::object()}};
}
// A deployment of `mib`, which takes that much once loaded and as much to load.
static J deployment(const string &id, const string &state, int mib, int64_t idle, int on = 0) {
    static int port = 40000;
    return {{"id", id},
            {"state", state},
            {"managed", true},
            {"profile", "qwen3"},
            {"revision", string(40, 'a')},
            {"runtime", "native"},
            {"gpus", J::array({on})},
            {"port", port++},
            {"active", 0},
            {"idle_ms", idle},
            {"required_mib", mib},
            {"performance", {{"resident_mib", mib}}},
            {"lease_epoch", "epoch-" + id}};
}
static void put(J &host, const J &worker) {
    host["workers"][worker.at("id").get<string>()] = worker;
}
static J card(const string &id, int mib, bool downloaded = true) {
    return {{"card", {{"id", id}, {"family", "llm"}, {"adapters", J::array({"terse"})}}},
            {"downloaded", downloaded},
            {"weights_mib", mib},
            {"required_mib", mib + 16000},
            {"sglang_version", "1.0.0"}};
}
static Loader::Choice choose(const J &nodes, const string &model, const J &rules = J::object(),
                             const string &only = "") {
    return Loader::choose(nodes, model, [](const J &) { return true; }, rules, only);
}
static std::vector<string> evicted(const Loader::Choice &choice) {
    std::vector<string> ids;
    for (const auto &other : choice.evict) {
        CHECK(other.at("lease_epoch") == "epoch-" + other.at("id").get<string>());
        ids.push_back(other.at("id"));
    }
    return ids;
}
using Ids = std::vector<string>;

static void rules_of_room() {
    J a = machine(true, 1, 110000);
    put(a, deployment("wanted", "stopped", 60000, 0));
    J nodes = {{"a", a}};
    auto choice = choose(nodes, "wanted");
    CHECK(choice.node == "a" && choice.evict.empty() && !choice.saved);
    CHECK(!choose(nodes, "missing").known);

    // One GPU runs one model, so whatever is on it has to go, however small.
    nodes["a"]["hardware"]["available_mib"] = 100000;
    put(nodes["a"], deployment("small", "ready", 5000, 60000));
    CHECK(evicted(choose(nodes, "wanted")) == Ids{"small"});
    // Not while it's in use, was just used, or is protected.
    auto protect = [&](const char *field, const J &value) {
        auto view = nodes;
        view["a"]["workers"]["small"][field] = value;
        return choose(view, "wanted");
    };
    for (auto [field, value] : {std::pair<const char *, J>{"active", 1}, {"idle_ms", 59999}}) {
        auto blocked = protect(field, value);
        CHECK(blocked.node.empty() && blocked.loadable && blocked.used && !blocked.held);
    }
    for (auto [field, value] : {std::pair<const char *, J>{"pinned", true},
                                {"managed", false},
                                {"external", true},
                                {"members", J::array({"a", "b"})},
                                {"nodes", 2}}) {
        auto blocked = protect(field, value);
        CHECK(blocked.node.empty() && blocked.held && !blocked.used);
    }
    // A video being made holds no lease, and unloading the model would end it.
    CHECK(protect("card", {{"family", "diffusion-media"}}).held);
    CHECK(evicted(protect("card", {{"family", "diffusion-media"}, {"media_kind", "image"}})) ==
          Ids{"small"});
    // The machine can set how long a model has to go unused.
    auto patient = nodes;
    patient["a"]["evict_idle_ms"] = 60001;
    CHECK(choose(patient, "wanted").used);
    patient["a"]["evict_idle_ms"] = 1000;
    patient["a"]["workers"]["small"]["idle_ms"] = 1000;
    CHECK(evicted(choose(patient, "wanted")) == Ids{"small"});

    // Unloading what can go wouldn't make the room, so nothing is.
    nodes["a"]["hardware"]["available_mib"] = 50000;
    auto full = choose(nodes, "wanted");
    CHECK(full.node.empty() && full.loadable && !full.used && !full.held);
    // Unless the reading is from before a model that just ended gave its memory back.
    nodes["a"]["changed_at"] = now() - 1000;
    CHECK(choose(nodes, "wanted").changing);
    // A port is as exclusive as a GPU.
    auto ports = J{{"a", machine(true, 2, 110000)}};
    put(ports["a"], deployment("wanted", "stopped", 60000, 0, 0));
    put(ports["a"], deployment("other", "ready", 9000, 90000, 1));
    CHECK(choose(ports, "wanted").evict.empty());
    ports["a"]["workers"]["other"]["port"] = ports["a"]["workers"]["wanted"]["port"];
    CHECK(evicted(choose(ports, "wanted")) == Ids{"other"});
}
static void least_recently_used() {
    // Several models share one memory, each on a GPU of its own.
    J a = machine(true, 5, 10000);
    put(a, deployment("wanted", "stopped", 60000, 0, 0));
    put(a, deployment("oldest", "ready", 30000, 900000, 1));
    put(a, deployment("older", "ready", 30000, 800000, 2));
    put(a, deployment("newer", "ready", 30000, 700000, 3));
    J nodes = {{"a", a}};
    CHECK((evicted(choose(nodes, "wanted")) == Ids{"oldest", "older"}));
    // One that adds nothing stays, even as the least recently used.
    put(nodes["a"], deployment("tiny", "ready", 0, 990000, 4));
    CHECK((evicted(choose(nodes, "wanted")) == Ids{"oldest", "older"}));
    // So does one whose memory turns out not to be needed.
    nodes["a"]["workers"]["tiny"] = deployment("tiny", "ready", 2000, 990000, 4);
    CHECK((evicted(choose(nodes, "wanted")) == Ids{"oldest", "older"}));
    // One that's in use is passed over for the next.
    nodes["a"]["workers"]["oldest"]["active"] = 1;
    CHECK((evicted(choose(nodes, "wanted")) == Ids{"older", "newer"}));
    // Reclaimed memory counts at 90% of what was measured.
    nodes["a"]["workers"]["wanted"]["required_mib"] = 10000 + 2 * 27000 + 1800;
    CHECK((evicted(choose(nodes, "wanted")) == Ids{"tiny", "older", "newer"}));
    nodes["a"]["workers"]["wanted"]["required_mib"] = 10000 + 2 * 27000 + 1801;
    CHECK(choose(nodes, "wanted").node.empty());

    // GPUs with memory of their own: only what's on that GPU makes room there.
    J b = machine(false, 2, 0);
    b["hardware"]["gpus"][1]["free_mib"] = 4000;
    put(b, deployment("wanted", "stopped", 40000, 0, 1));
    put(b, deployment("elsewhere", "ready", 40000, 990000, 0));
    put(b, deployment("here", "ready", 42000, 70000, 1));
    CHECK(evicted(choose({{"b", b}}, "wanted")) == Ids{"here"});
}
static void which_machine() {
    J a = machine(true, 1, 30000), b = a;
    for (auto host : {&a, &b})
        put(*host, deployment("wanted", "stopped", 80000, 0));
    put(a, deployment("recent", "ready", 80000, 70000));
    put(b, deployment("old", "ready", 80000, 600000));
    J nodes = {{"a", a}, {"b", b}};
    // The machine whose model went unused the longest gives way.
    auto choice = choose(nodes, "wanted");
    CHECK(choice.node == "b" && evicted(choice) == Ids{"old"});
    CHECK(choose(nodes, "wanted", J::object(), "a").node == "a");
    // One with room comes before any eviction, even with its copy only in the library.
    J c = machine(true, 1, 110000);
    c["library"]["cards"]["wanted"] = card("wanted", 50000);
    nodes["c"] = c;
    choice = choose(nodes, "wanted");
    CHECK(choice.node == "c" && choice.saved && choice.target.at("gpus") == J::array({0}));
    // Not one that's offline, busy, already loading something, or without a fresh reading.
    for (auto [field, value] : {std::pair<const char *, J>{"online", false},
                                {"busy", true},
                                {"loads", false},
                                {"hardware_sample_at", now() - 16000},
                                {"loader", {{"loading", {{"else", J::object()}}}}},
                                {"loader", {{"errors", {{"wanted", {{"at", now()}}}}}}}}) {
        auto view = nodes;
        view["c"][field] = value;
        CHECK(choose(view, "wanted").node == "b");
    }
    // A scaling policy keeps its minimum of replicas ready.
    auto key = Runtime::replica_key(b.at("workers").at("old"));
    J rules = {{"old", {{"replica_key", key}, {"peers", {"a", "b"}}, {"min_replicas", 1}}}};
    nodes.erase("c");
    CHECK(choose(nodes, "wanted", rules).node == "a");
    rules["old"]["min_replicas"] = 0;
    CHECK(choose(nodes, "wanted", rules).node == "b");
    // Somewhere it's loading already.
    nodes["a"]["workers"]["wanted"]["state"] = "updating";
    CHECK(choose(nodes, "wanted").loading);
}
static void lifecycles() {
    J host = machine(true, 1, 110000);
    auto life = [&](const J &worker) {
        return Loader::lifecycle(Loader::availability(host, worker));
    };
    auto with = [](J worker, const J &fields) {
        worker.update(fields);
        return worker;
    };
    auto stopped = deployment("m", "stopped", 60000, 0);
    CHECK(life(deployment("m", "ready", 60000, 0)) == "active");
    CHECK(life(stopped) == "deprecated");
    for (auto state : {"updating", "starting"})
        CHECK(life(deployment("m", state, 60000, 0)) == "deprecated");
    for (auto state : {"failed", "unhealthy", "draining", "staged", "provisioning"})
        CHECK(life(deployment("m", state, 60000, 0)) == "retired");
    // Its last start failed, so a request doesn't try it again.
    CHECK(life(with(stopped, {{"error", "Out of memory"}})) == "retired");
    CHECK(Loader::availability(host, with(stopped, {{"error", "Out of memory"}})) == "failed");
    // It only ended with its machine.
    auto failed = deployment("m", "failed", 60000, 0);
    CHECK(life(with(failed, {{"interrupted", true}, {"error", "gone"}})) == "deprecated");
    // Someone stopped it. That holds even if the machine went down while it stopped, but a
    // failure since then says more.
    J by_hand = {{"stopped_by_hand", true}};
    CHECK(Loader::availability(host, with(stopped, by_hand)) == "stopped");
    CHECK(Loader::lifecycle("stopped") == "retired");
    CHECK(life(with(with(failed, by_hand), {{"interrupted", true}})) == "retired");
    CHECK(Loader::availability(host, with(with(stopped, by_hand), {{"error", "Out of memory"}})) ==
          "failed");
    CHECK(life(with(stopped, {{"members", J::array({"a", "b"})}, {"nodes", 2}})) == "retired");
    CHECK(life(with(stopped, {{"managed", false}})) == "retired");
    // It could never fit here.
    CHECK(life(with(stopped, {{"required_mib", 120000}})) == "retired");
    auto off = host;
    off["loads"] = false;
    CHECK(Loader::availability(off, stopped) == "unavailable");

    auto &cards = host["library"]["cards"];
    cards = {{"here", card("here", 50000)},
             {"away", card("away", 50000, false)},
             {"huge", card("huge", 130000)},
             {"engineless", card("engineless", 50000)}};
    cards["engineless"]["sglang_version"] = nullptr;
    CHECK(Loader::card_availability(host, "here") == "sleeping");
    CHECK(Loader::card_availability(host, "away") == "not_downloaded");
    CHECK(Loader::card_availability(host, "huge") == "unavailable");
    CHECK(Loader::card_availability(host, "engineless") == "unavailable");
    auto bare = host;
    bare["hardware"]["gpus"] = J::array();
    CHECK(Loader::card_availability(bare, "here") == "unavailable");
    for (auto kind : {"failed", "unavailable", "not_downloaded", "offline"})
        CHECK(Loader::lifecycle(kind) == "retired");
    // A deployment speaks for its card, whatever it's called, unless it's broken.
    J nodes = {{"a", host}, {"b", machine(true, 1, 110000)}};
    CHECK(Loader::saved(nodes, nodes["a"]).contains("here"));
    auto renamed = with(deployment("mine", "ready", 60000, 0), {{"card", {{"id", "here"}}}});
    put(nodes["b"], renamed);
    CHECK(!Loader::saved(nodes, nodes["a"]).contains("here"));
    CHECK(!choose(nodes, "here").known);
    nodes["b"]["workers"]["mine"]["state"] = "failed";
    CHECK(Loader::saved(nodes, nodes["a"]).contains("here"));
    // One that someone stopped doesn't come back from another machine's library, whether
    // the machine it was stopped on is online or not.
    nodes["b"]["workers"]["mine"].update({{"state", "stopped"}, {"stopped_by_hand", true}});
    CHECK(!Loader::saved(nodes, nodes["a"]).contains("here"));
    nodes["b"]["online"] = false;
    CHECK(!Loader::saved(nodes, nodes["a"]).contains("here"));
    nodes["b"]["workers"] = {
        {"here", with(deployment("here", "stopped", 60000, 0), {{"stopped_by_hand", true}})}};
    CHECK(!choose(nodes, "here").known);
    nodes["b"]["online"] = true;
    auto refused = choose(nodes, "here");
    CHECK(refused.known && refused.off && !refused.loadable && refused.node.empty());
    nodes["b"]["workers"]["here"].erase("stopped_by_hand");
    CHECK(choose(nodes, "here").loadable);
    put(nodes["a"], deployment("here", "failed", 60000, 0));
    CHECK(!Loader::saved(nodes, nodes["a"]).contains("here"));
    auto worker = Loader::stand_in(host, "here");
    CHECK(model_adapter(worker, "here:terse") && !model_adapter(worker, "here:other"));
    CHECK(gateway_endpoints(worker).dump().find("/v1/chat/completions") != string::npos);
}
static void stopped_by_hand() {
    auto copy = [](const string &state, int64_t ended, bool by_hand = false) {
        auto worker = deployment("m", state, 60000, 0);
        if (ended)
            worker["stopped_at"] = ended;
        if (by_hand)
            worker["stopped_by_hand"] = true;
        return worker;
    };
    J nodes = {{"a", machine(true, 1, 110000)}, {"b", machine(true, 1, 110000)}};
    auto here = [&](const J &worker) {
        put(nodes["a"], worker);
        auto found = choose(nodes, "m");
        CHECK(found.loadable == (found.node == "a"));
        CHECK(found.loadable || found.off);
        return Loader::availability(nodes, nodes["a"], worker);
    };
    // Someone stopped the copy on b when this one was off already, so the model stays off.
    put(nodes["b"], copy("stopped", 2000, true));
    CHECK(here(copy("stopped", 1000)) == "stopped");
    CHECK(here(copy("stopped", 0)) == "stopped");
    CHECK(Loader::stopped_on(nodes, copy("stopped", 1000)) == "b");
    // This one was still running then, and made room for another model later.
    CHECK(here(copy("stopped", 3000)) == "sleeping");
    CHECK(Loader::stopped_on(nodes, copy("stopped", 3000)).empty());
    // The machine it was stopped on needn't be online.
    nodes["b"]["online"] = false;
    CHECK(here(copy("stopped", 1000)) == "stopped");
    nodes["b"]["online"] = true;
    // Starting that copy ends it, as does unloading it for another model after that.
    for (auto worker : {copy("ready", 0), copy("stopped", 4000)}) {
        put(nodes["b"], worker);
        CHECK(Loader::availability(nodes, nodes["a"], copy("stopped", 1000)) == "sleeping");
    }
}
int main() {
    stopped_by_hand();
    rules_of_room();
    least_recently_used();
    which_machine();
    lifecycles();
    std::cout << "Models are loaded where they fit, after the least recently used ones make room\n";
}
