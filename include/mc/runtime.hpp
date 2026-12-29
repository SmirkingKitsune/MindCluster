#pragma once
#include "engine.hpp"
#include "performance.hpp"
#include <set>
#include <sys/types.h>
namespace mc {
struct Runtime {
    explicit Runtime(const Config &);
    ~Runtime();
    J status();
    J history();
    J plan(const J &peers, const J &request);
    J card_plan(const J &peers, const J &request);
    void observe(const J &worker, bool large, bool success, double elapsed, double first = -1,
                 int output = 0, int bytes = 0, int input = 0, int cached = -1, int status = 0);
    J manage(J);
    J catalog(const string &action, const J &request);
    J worker_details(const J &request);
    void record_benchmark(const J &worker, J &sample);
    // Whether a server could listen on this port now.
    static bool bindable(int port);
    // Fills in what a deployment leaves out. `release` is the SGLang it gets.
    static void deployment_defaults(J &, const string &release);
    static string replica_key(const J &worker);
    J artifact(const J &);
    void artifact_data(const J &, const WireSink &);
    void transfer(const Client &, const string &);
    // The machines a download here may copy a checkpoint from, for the helper.
    std::function<J()> lenders;
    // The files of a checkpoint this machine has, by its key, for another one to copy.
    J checkpoint(const J &);
    void checkpoint_data(const J &, const WireSink &);
    void probe();
    void confirm_member(const string &id, const string &group);
    // Gives up on this machine's part of a split model that isn't running yet, because
    // another machine can't run its own.
    void abandon(const string &id, const string &group, const string &why);
    // Leave room for foreground work even when several peers target the same host.
    static int admission_limit(int capacity, bool extraction) {
        return extraction && capacity > 1 ? capacity / 2 : capacity;
    }
    // This machine's SGLang.
    Engine engine;
    J acquire(const string &, bool extraction = false);
    J worker_snapshot(const string &);
    void release(const string &);

  private:
    const Config &c;
    Performance performance;
    struct Activity {
        string epoch = random_id();
        string instance = random_id();
        bool group_ready = false;
        int64_t last = now();
        int before = -1, peak = 0;
        int64_t launched = 0;
        J errors = J::array();
    };
    std::map<string, Activity> activity;
    std::mutex mu;
    J workers = J::object(), hw = J::object();
    // What this machine could load without a download, from the monitor's helper.
    J library = J::object();
    int64_t sampled_at = 0, started_at = now();
    // When a deployment here last finished changing, which moves its memory.
    int64_t changed_at = 0;
    // How long a model here goes unused before it may be unloaded for another.
    const int64_t evict_idle;
    int64_t requests = 0, failures = 0, output_tokens = 0, first_samples = 0;
    double first_total = 0;
    // The same counts for each worker since this daemon started.
    J served = J::object();
    std::set<string> missed_health;
    string reservation;
    int64_t reserved_until = 0;
    // Lifecycle helpers by worker. A deploy, start or rollback runs alone. A stop or
    // drain of another worker may run beside it.
    std::map<string, std::jthread> tasks;
    std::map<string, string> jobs; // workers whose helper is running now, and its action
    std::mutex download_mu;
    string active_download;
    std::jthread download_task;
    // The checkpoints other machines asked for: the folder and files of each, by its key.
    std::mutex lent_mu;
    std::map<string, J> lent;
    std::mutex kids_mu;
    std::set<pid_t> kids; // helper processes running now
    // The helper of each lifecycle job, and the jobs told to stop: the state each worker
    // is left in, and why.
    std::map<string, pid_t> helpers;
    std::map<string, std::pair<string, string>> halted;
    void halt(const string &id, const string &state, const string &why);
    // The long-lived helper that answers the monitor's checks. Only the monitor thread
    // uses it, and the helper stops when that thread exits.
    struct Monitor {
        pid_t pid = -1;
        int to = -1, from = -1;
        string unread;
    } helper;
    J ask_monitor(const J &request, int timeout_ms);
    void close_monitor(bool force);
    J invoke(const string &, J, const string &job = {});
    J change(J);
    void persist();
};
} // namespace mc
