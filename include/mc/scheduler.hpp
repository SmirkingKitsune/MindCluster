#pragma once
#include "gateway.hpp"
#include "runtime.hpp"
namespace mc {
struct Scheduler {
    Runtime runtime;
    explicit Scheduler(const Config &c)
        : runtime(c), config(c), delay(c.options.value("fake_delay_ms", 0)) {}
    J status();
    static string prefix(const J &);
    static string select(const J &members, const string &model, const string &prefix, bool schema,
                         bool large = false, const string &preferred = {}, bool extraction = false,
                         const string &endpoint = {});
    J execute(J req, const Sink &emit, bool extraction = false, J *measurement = nullptr,
              const string &card_id = "");
    J benchmark(const J &request);
    WireReply forward(GatewayCall call, const WireSink &stream);

  private:
    const Config &config;
    int delay;
    std::mutex mu;
    std::map<string, int64_t> prefixes;
    int64_t count = 0, started = now(), cached = 0, tokens = 0, first_ms = 0, stream_count = 0;
};
string text_of(const J &);
} // namespace mc
