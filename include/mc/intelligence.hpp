#pragma once
#include "gateway.hpp"
#include <condition_variable>
#include <deque>

namespace mc {
class Cluster;

class Intelligence {
    struct Demand {
        std::map<int64_t, std::pair<int, int>> windows;
        int64_t last = 0;
        int64_t warm_until = 0;
    };
    const Config &c;
    Cluster &cluster;
    std::mutex mu, policies_mu, history_mu;
    std::condition_variable_any wake;
    bool pending = false;
    void signal();
    std::map<string, Demand> demand;
    std::deque<J> samples;
    J decisions = J::object();
    std::jthread controller;
    int64_t sample_period;
    int appended = 0;
    void cycle(std::stop_token);
    void capture(const J &node);
    J series(int minutes);
    J balance(const J &policy, const J &nodes);
    // Has a model that isn't running loaded, unless something loads it already. Returns
    // false where routing the request gives the better answer, and throws when it can't
    // be loaded now. `node` becomes the machine the loader asked, if it asked one.
    bool begin(const J &nodes, const string &model,
               const std::function<bool(const J &)> &compatible, string &node);

  public:
    Intelligence(const Config &, Cluster &);
    void start();
    void stop();
    J admin(const J &, bool relayed = false);
    J summary();
    J policy(const string &id);
    // The policies in force, by model: those enabled, whose controller is online.
    J rules(const J &nodes);
    bool governed(const J &policy, const string &peer, const J &worker) const;
    void request(const string &model, bool pressure = false);
    // Loads a model for work that waits until it's ready.
    void warm(const string &model);
    // Before a request goes to a model that isn't running: has it loaded, by its scaling
    // policy or else where the loader finds room. Returns whether it became ready, with
    // `nodes` renewed, and throws while it loads or when it can't.
    bool load_on_demand(J &nodes, const string &model,
                        const std::function<bool(const J &)> &compatible);
};
} // namespace mc
