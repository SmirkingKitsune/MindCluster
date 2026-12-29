#pragma once
#include "attachments.hpp"
#include "gateway.hpp"
#include "intelligence.hpp"
#include "loader.hpp"
#include "scheduler.hpp"
#include "state.hpp"
#include <deque>
namespace mc {
class Cluster {
    const Config &c;
    // A peer is online while its last successful sync is younger than this.
    const int64_t liveness;
    // Event log retention: acknowledged events are kept this long, any event at most `retention`.
    const int64_t keep, retention;
    // When this daemon started. Until its first syncs, every peer counts as offline.
    const int64_t started;
    std::mutex mu, copying;
    J peers = J::object(), live = J::object();
    // The latest versions each peer reported. Events every peer has can be pruned.
    std::map<string, J> acked;
    // Peers removed from the cluster, by ID, with the time of removal. Never shrinks.
    J removed = J::object();
    std::map<string, int64_t> seen, invites;
    // How long the latest heartbeats to each peer took, in milliseconds.
    std::map<string, std::deque<double>> replies;
    // Conversation leases this peer granted as leader, by key: ticket and expiry.
    std::map<string, std::pair<string, int64_t>> leases;
    // Leases this peer holds from another peer while it works, by key: expiry.
    std::map<string, int64_t> holding;
    // Keys this peer wrote under a lease in the last `liveness` ms, by key: the peer
    // that granted the lease, and when it was released.
    std::map<string, std::pair<string, int64_t>> released;
    std::map<std::pair<string, string>, int> dispatched;
    string pick(const J &nodes, const string &model, const string &prefix, bool schema, bool large,
                bool dispatch, bool extraction, string preferred = {}, const string &endpoint = {});
    struct Dispatch {
        Cluster &cluster;
        std::pair<string, string> target;
        ~Dispatch();
    };
    WireReply forward_to(const string &node, GatewayCall call, const WireSink &stream,
                         const J &worker = J::object());
    std::jthread heart, monitor;
    J self();
    // The online machines that let others copy the checkpoints they have, with the
    // networks each is on and what this one calls them with.
    J lenders();
    // Enrolls a peer, or updates its address. `told` is what another peer calls it, kept
    // only until the machine gives its own name.
    void add(const J &, const string &told = "");
    // Keeps what a peer calls itself, for when it's offline.
    void rename(const string &id, const string &name);
    // Brings one page of a peer's changes, and returns the versions the peer holds.
    J sync(string id, bool bootstrap = false);
    void copy(const string &id);
    void prune();
    void forget(const J &removals);
    void drop(const string &id);
    void tend(const J &nodes, std::map<string, int64_t> &missing);
    string meeting(const string &first, int attempt);
    J lock(const J &);
    void unlock(const J &);
    // Whether this peer granted or holds an unexpired lease on a key, and whether it
    // wrote the key under a lease from a peer other than the asking leader so recently
    // that heartbeats may not have copied the writes yet.
    J held(const J &);
    // Before a leader grants a lease: whether another peer granted or holds one on the
    // key. Peers that wrote it under another leader are synchronized from first.
    bool taken(const string &key);

  public:
    State state;
    Scheduler scheduler;
    Intelligence intelligence;
    Loader loader;
    Attachments attachments;
    explicit Cluster(const Config &);
    ~Cluster();
    J members();
    // What to call a peer in a message: its machine name, or part of its ID.
    string called(const string &id);
    string leader();
    Client client(const string &id);
    // Whether a peer request may proceed, given its bearer token and certificate pin.
    bool admitted(const string &authorization, const string &caller);
    J unpair(const string &id);
    J removals();
    // Brings every change a peer holds when asked, however many pages that takes.
    void synchronize(const string &id);
    J group(J spec);
    J plan(const J &);
    // Every machine's SGLang, or a change to one machine's.
    J engine(const J &);
    // Refuses a deployment with an SGLang the machine doesn't know how to install.
    void installs(const J &nodes, const string &id, const string &version);
    J invite();
    J pair(J);
    Reply rpc(Request &, const Sink &);
    string resolve_model(const string &name);
    WireReply gateway(GatewayCall call, const string &owner, const WireSink &stream);
    J generate(J, const Sink &emit = {}, bool extraction = false);
    // The model a request that names none goes to: the only ready model that can serve
    // it, or else the only stopped one that scaling would start for it.
    string sole_model(const std::function<bool(const J &)> &serves);
    // What an online deployment of a model, by name, alias or adapter, reports about chats,
    // with `images` for whether it reads them. Null when no online peer has the model.
    J chat_options(const string &name);
    J serial(string key, const std::function<J()> &);
};
} // namespace mc
