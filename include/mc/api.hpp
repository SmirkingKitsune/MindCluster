#pragma once
#include "agents.hpp"
#include "cluster.hpp"
#include <condition_variable>

namespace mc {
struct Api {
    explicit Api(const Config &);
    ~Api();
    Reply handle(Request &, const Sink &);

  private:
    const Config &c;
    Cluster cluster;
    State &db;
    std::mutex mu;
    std::condition_variable wake;
    unsigned foreground = 0;
    std::chrono::steady_clock::time_point quiet_after{};
    std::vector<std::jthread> extractors;
    // Inference by application key on this daemon, for the key's limits.
    struct Usage {
        int active = 0;
        int rate = 0; // the requests_per_minute the bucket was filled for
        double tokens = 0;
        std::chrono::steady_clock::time_point at{};
    };
    std::mutex usage_mu;
    std::map<string, Usage> usage;
    // Holds one of a key's concurrent requests until it finishes.
    struct Admission {
        Api *api = nullptr;
        string app;
        Admission() = default;
        Admission(Api *api, string app) : api(api), app(std::move(app)) {}
        Admission(const Admission &) = delete;
        Admission(Admission &&other) noexcept : api(other.api), app(std::move(other.app)) {
            other.api = nullptr;
        }
        ~Admission();
    };
    Admission admit(const J &application);
    Agents agents;
    // The tenant that holds what a key stores. A key assigned to a user shares that user's,
    // whatever X-MindCluster-User says. Any other key has its own for each header value.
    string space(const J &application, const string &user, bool stored);
    // Refuses while a peer runs a version without users, which would keep writing to a
    // key's own space.
    void users_ready();
    // A user by ID or name.
    J account(const string &name);
    // The user this machine's desktop belongs to, or "".
    string operating_user();
    J users(const J &);
    J endpoints(const J &);
    void extract(std::stop_token);
    J admin(const string &, const J &);
    J respond(const J &, const string &, bool, const Sink &, const string &memory_mode = "");
    // The replayed tail of a conversation or response chain. Older turns are folded into a
    // stored summary, placed in `extra`, once the tail outgrows compact_bytes.
    J context(const string &tenant, const string &cid, const string &model, J &extra);
    J chain(const string &tenant, const string &previous, const string &model, J &extra);
    J compact(const string &tenant, const string &model, const J &history, size_t skip,
              string prior, J &extra, const std::function<void(const string &, size_t)> &save);
    J learn(const J &);
    // The least thinking a model can do, for the daemon's own short requests.
    J brief(const string &model);
};
} // namespace mc
