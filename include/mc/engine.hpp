#pragma once
#include "core.hpp"
namespace mc {
// This machine's SGLang: the releases installed here, the newest one published, and
// installing a newer one. Every machine reports its own to the cluster, which can update
// it from any other.
class Engine {
  public:
    // Runs a helper job and returns its result.
    using Helper = std::function<J(const string &, J)>;
    // What a machine deploys with until a newer release is installed there: VERSION in
    // native.py. Peers before 0.6.1 don't report theirs, and know no newer one.
    static constexpr const char *base = "1.0.0";
    Engine(const Config &, Helper);
    J status();
    // The release new deployments here use.
    string version();
    // Takes what the monitor's helper found installed.
    void sample(const J &report);
    // Asks the package index for the newest release once a day, unless a peer has asked
    // since. `peers` is the cluster's members.
    void look(const J &peers);
    // Installs a release ({"action":"install"}) or asks for the newest ("check").
    J change(const J &request);
    // Waits for a running job, whose helper has been told to stop.
    void finish();
    static bool newer(const string &a, const string &b);
    // How often to ask for the newest release, in ms. Never if 0.
    const int64_t every;

  private:
    const Config &c;
    Helper help;
    std::mutex mu;
    // What the helper reports, and the last answer of the package index, which is saved.
    J found = J::object(), release = J::object();
    // The install that runs now, or the last one if it failed.
    J job;
    string problem, told;
    bool checking = false;
    int64_t asked = 0;
    const int64_t started = now();
    std::jthread installing, asking;
    string update();
    J view();
    void check();
};
} // namespace mc
