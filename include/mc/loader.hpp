#pragma once
#include "gateway.hpp"
#include "runtime.hpp"
#include <functional>
#include <set>

namespace mc {
class Cluster;

// Loads a downloaded model when a request names it. The machine that takes the request
// chooses where the model goes, and the chosen one makes room and starts it.
class Loader {
  public:
    using Accepts = std::function<bool(const J &)>;
    // Where a model can go, or why nowhere.
    struct Choice {
        string node;
        // The deployment to start, or a stand-in for one of a saved card.
        J target;
        bool saved = false;
        // What has to be unloaded first, the least recently used one first.
        J evict = J::array();
        // Whether an online machine has the model at all, already loads it, has one that
        // takes this request, or could load it.
        bool known = false, loading = false, accepted = false, loadable = false;
        // What was in the way: a model in use, a machine in the middle of a change, or a
        // model that isn't unloaded for a request.
        bool used = false, changing = false, held = false;
        // Whether someone stopped it.
        bool off = false;
        // Why its last start failed.
        string error;
    };
    Loader(const Config &, Cluster &);
    void stop();
    // What a request for this deployment finds: "ready", "loading", "sleeping" when a
    // request would load it, "stopped" when someone stopped it, "failed", or "unavailable".
    static string availability(const J &host, const J &worker);
    // The same, where stopping one copy by hand also holds those that were off by then.
    static string availability(const J &nodes, const J &host, const J &worker);
    // The machine on which someone stopped a copy of this model since this copy ended, if
    // any. One that was still running then, and was unloaded later, isn't affected.
    static string stopped_on(const J &nodes, const J &worker);
    // The same for a model that is saved in a machine's library and not deployed there,
    // or "not_downloaded".
    static string card_availability(const J &host, const string &card);
    // "active", "deprecated" or "retired", as the Models API has it.
    static string lifecycle(const string &availability);
    // The saved models of a machine that no online machine has deployed under another name
    // and nobody stopped.
    static std::set<string> saved(const J &nodes, const J &host);
    // A saved model as the deployment it would become.
    static J stand_in(const J &host, const string &card);
    // Chooses a machine with room, or else the one whose least recently used models make
    // room for it. `rules` has the scaling policies in force, by model.
    // With `only`, just that machine can be chosen.
    static Choice choose(const J &nodes, const string &model, const Accepts &accepts,
                         const J &rules, const string &only = "");
    // Starts loading a model on this machine. Returns at once.
    J load(const J &request);
    // What this machine loads for requests now, and what it couldn't.
    J summary();

  private:
    const Config &c;
    Cluster &cluster;
    std::mutex mu;
    J loading = J::object(), errors = J::object();
    std::jthread job;
    void run(std::stop_token, const Choice &);
    // Waits for a deployment to leave the states a change passes through.
    J settled(std::stop_token, const string &id);
};
} // namespace mc
