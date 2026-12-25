#include "mc/scheduler.hpp"
#include <iostream>
using namespace mc;
#define CHECK(x)                                                                                   \
    do {                                                                                           \
        if (!(x))                                                                                  \
            throw std::runtime_error(#x);                                                          \
    } while (false)

int main(int, char **argv) {
    auto dir = fs::temp_directory_path() / random_id("mc-profile-");
    fs::create_directories(dir);
    auto catalog = J::parse(read_file(argv[1])).at("models");
    J hw = {{"arch", "aarch64"},
            {"unified", true},
            {"available_mib", 115000},
            {"rdma", true},
            {"native", {{"cuda", "13.0"}}},
            {"gpus", J::array({J{{"index", 0}, {"name", "NVIDIA GB10"}}})}};
    J peer = {{"hardware", hw},
              {"online", true},
              {"profiles", J::object()},
              {"workers", J::object()},
              {"prefixes", J::array()}};
    J nodes = {{"a", peer}, {"b", peer}};
    J q = {{"profile", "qwen3-small"},
           {"revision", catalog["qwen3-small"]["revision"]},
           {"clients", 8}};
    J gpt = {{"profile", "gpt-oss"}, {"revision", catalog["gpt-oss"]["revision"]}, {"clients", 4}};
    J key;
    {
        Performance perf(dir, argv[1]);
        auto best = [&](const J &request) {
            return perf.plan(nodes, request).at("recommendation");
        };
        CHECK(best(q)["layout"] == "replicas");
        q["shared_prefix"] = true;
        CHECK(best(q)["layout"] == "tensor");
        q["goal"] = "latency";
        CHECK(best(q)["layout"] == "replicas");
        CHECK(best(gpt)["layout"] == "tensor");
        CHECK(best(gpt)["benchmark"]["unit"] == "visible_tokens_per_second");
        // A consistent local reversal must eventually outweigh the shipped prior.
        auto spec = gpt;
        spec.update({{"runtime", "native"}, {"sglang_version", "1.0.0"}});
        for (int n : {1, 2}) {
            spec["nodes"] = n;
            auto k = Performance::identity(hw, spec);
            for (int i = 0; i < 16; ++i)
                perf.observe(k, "short_2_4", true, n == 1 ? 200 : 800, 30, 0, 500, 0, -1);
        }
        for (auto &m : nodes)
            m["profiles"] = perf.report()["records"];
        CHECK(best(gpt)["layout"] == "single" && best(gpt)["source"] == "observed");
        nodes = {{"a", peer}, {"b", peer}};
        nodes["b"]["hardware"]["available_mib"] = 40000;
        CHECK(best(gpt)["layout"] == "single");
        nodes["a"]["hardware"]["available_mib"] = 90000;
        CHECK(best(gpt).is_null());
        nodes["b"]["hardware"]["available_mib"] = 70000;
        CHECK(best(gpt)["layout"] == "tensor");
        nodes["b"]["hardware"]["rdma"] = false;
        CHECK(best(gpt).is_null());
        nodes = {{"a", peer}, {"b", peer}};
        nodes["b"]["online"] = false;
        CHECK(best(gpt)["layout"] == "single");
        nodes["a"]["hardware"]["gpus"][0]["name"] = "Different GPU";
        CHECK(best(gpt).is_null());
        nodes["a"] = peer;
        J w = {{"id", "resident"},    {"gpus", J::array({0})},
               {"profile", "qwen3"},  {"revision", string(40, 'a')},
               {"runtime", "native"}, {"sglang_version", "1.0.0"},
               {"managed", true},     {"idle_ms", 75000},
               {"state", "ready"},    {"active", 0},
               {"capacity", 4},       {"lease_epoch", "ticket"}};
        nodes["a"]["workers"]["resident"] = w;
        CHECK(best(gpt)["placements"][0]["action"] == "evict_first");
        CHECK(!Performance::evictable(w, 59999));
        for (auto field : {"active", "pinned", "members"}) {
            auto protected_worker = w;
            if (string(field) == "active")
                protected_worker[field] = 1;
            else
                protected_worker[field] = true;
            nodes["a"]["workers"]["resident"] = protected_worker;
            CHECK(best(gpt).is_null());
        }
        nodes["a"] = peer;
        key = Performance::identity(hw, w);
        auto other = key;
        other["revision"] = string(40, 'b');
        perf.memory(key, 22000, 21000, 5000);
        CHECK(perf.required(key) == 24200 && perf.required(other) == 0);
        auto discrete = hw;
        discrete["unified"] = false;
        // Omni workers are measured apart from when their cache had no limit. Only shared
        // memory has one.
        auto capped = [&](const J &machine, const char *family) {
            auto speech = w;
            speech["profile"] = "card";
            speech["card"] = {{"family", family}};
            return Performance::identity(machine, speech)
                .at("profile")
                .get<string>()
                .ends_with("-capped");
        };
        for (auto family : {"asr", "tts", "omni", "audio"})
            CHECK(capped(hw, family) && !capped(discrete, family));
        CHECK(!capped(hw, "llm") && !capped(hw, "diffusion-media"));
        discrete["gpus"][0].update({{"total_mib", 40000}, {"free_mib", 16000}});
        CHECK(Performance::available(discrete, w) == 16000);
        CHECK(Performance::available(hw, w) == 115000);
        for (int i = 0; i < 10; ++i)
            perf.observe(key, "short_1", true, 200, 10, 0, 300, 0, -1);
        perf.observe(key, "long_1", true, 4000, 3000, 80, 210, 8000, 4000);
        perf.observe(key, "short_1", false, 200, 0, 0, 0, 0, -1);
        auto history = perf.lookup(key);
        CHECK(history["buckets"]["long_1"]["cache_fraction"] == 0.5);
        CHECK(!history["buckets"]["short_1"].contains("output_tokens_per_second"));
        CHECK(history["buckets"]["short_1"]["visible_bytes_per_second"] == 1500.);
        nodes["a"]["profiles"] = perf.report()["records"];
        CHECK(best(w)["source"] == "observed");
        // A library model split over two machines goes by what each of them measured, and
        // is only suggested when no single machine will do.
        J big = {{"family", "llm"}, {"revision", string(40, 'c')}};
        J part = {{"profile", "card"},           {"managed", true},      {"card", big},
                  {"tuning", J::object()},       {"runtime", "native"},  {"nodes", 2},
                  {"revision", string(40, 'c')}, {"gpus", J::array({0})}};
        auto place = [](const char *fits) {
            return J{{"node", "a"},     {"gpus", J::array({0})}, {"errors", J::array()},
                     {"required", 900}, {"short", "guess"},      {"fits", fits}};
        };
        auto joined = place("maybe");
        joined["members"] = {"a", "b"};
        J pair = {{"a", peer}, {"b", peer}};
        auto judge = [&](const char *alone) {
            J plan = {{"card", big},
                      {"settings", J::object()},
                      {"selected", nullptr},
                      {"candidates", J::array({joined, place(alone)})}};
            perf.measured(plan, pair, J::object(), "a");
            return plan;
        };
        CHECK(judge("maybe")["recommendation"] == place("maybe"));
        CHECK(judge("no")["recommendation"] == joined);
        perf.memory(Performance::identity(hw, part), 80000, 80000, 450000);
        // One of the two hasn't measured its part.
        CHECK(judge("no")["recommendation"] == joined);
        pair["b"]["profiles"] = perf.report()["records"];
        auto known = judge("no")["recommendation"];
        CHECK(known["measured"] == 80000LL * 1024 * 1024 && known["fits"] == "yes");
        CHECK(known["startup_ms"] == 450000. && known["short"] == "");
        pair["b"]["hardware"]["available_mib"] = 87000;
        CHECK(judge("no")["recommendation"].is_null());
        for (auto &m : nodes) {
            m["online"] = true;
            m["workers"]["resident"] = w;
            m["workers"]["resident"]["performance"] = history;
        }
        auto select = [&] {
            return Scheduler::select(nodes, "resident", "prefix", false, false, "a");
        };
        auto &a = nodes["a"]["workers"]["resident"];
        a["performance"]["buckets"]["short_1"]["ttft_ms"] = 200;
        CHECK(select() == "b");
        nodes["b"]["workers"]["resident"]["active"] = 4;
        CHECK(select() == "a");
        nodes["b"]["workers"]["resident"]["active"] = 0;
        a["state"] = "draining";
        CHECK(select() == "b");
        a["state"] = "ready";
        a["members"] = J::array({"a", "b"});
        a["group_id"] = "lost";
        CHECK(select() == "b");
    }
    {
        Performance restored(dir, argv[1]);
        CHECK(restored.lookup(key)["failures"] == 1);
        CHECK(restored.required(key) == 24200);
        for (int i = 0; i < 70; ++i) {
            key["revision"] = std::to_string(i);
            restored.memory(key, 5, 3, 500);
        }
        CHECK(restored.report()["records"].size() == 64);
    }
    save(dir / "performance.json", "corrupt");
    Performance fallback(dir, argv[1]);
    CHECK(fallback.report()["storage_error"] == true);
    fs::remove_all(dir);
}
