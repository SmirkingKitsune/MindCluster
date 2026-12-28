#pragma once
#include "cluster.hpp"
#include <condition_variable>
#include <deque>
#include <memory>

namespace mc {
class McpTools;
class Agents {
    using Infer = std::function<J(const J &, const string &, const string &)>;
    // A run's MCP sessions, one per server, closed when the run ends.
    using Sessions = std::map<string, std::unique_ptr<McpTools>>;
    // Releases a chat held in `active`, if this holder reserved it.
    struct Lease {
        Agents &owner;
        string key;
        bool held = true;
        ~Lease();
    };
    // A claimed routine occurrence, waiting for a worker.
    struct Job {
        J agent, row, log;
    };
    const Config &c;
    Cluster &cluster;
    State &db;
    Infer infer;
    std::mutex mu;
    std::condition_variable_any wake, work;
    bool nudged = false;
    std::set<string> active;
    size_t limit, busy = 0;
    // Runs each daemon keeps per agent.
    size_t history;
    std::deque<Job> queue;
    std::vector<std::jthread> workers;
    std::jthread scheduler;

    // The user an agent belongs to, or "" while there are none. An agent from before there
    // were users belongs to the first one.
    string user_of(const J &agent);
    J forward(const string &owner, const J &request, bool relayed);
    J servers(const J &request, bool relayed);
    J chat(const J &agent, const J &request, const string &action);
    J conversation(const J &agent, const string &id, const string &label, const J &peer = nullptr);
    J routine(const J &agent, const J &request, const string &creator);
    J run(const J &agent, const string &cid, const string &prompt, J record, bool tools,
          bool reserved = false);
    J tools_for(const J &agent, J &log, Sessions &sessions);
    J use_tool(const J &agent, const string &name, const J &args, const J &available,
               Sessions &sessions, bool record_outgoing = true);
    void trim();
    void claim(const J &agent, const string &routine);
    void fail(const string &tenant, const J &log, const std::exception &error);
    void schedule(std::stop_token);
    void perform(std::stop_token);

  public:
    Agents(const Config &, Cluster &, Infer);
    // `account` in a request is the user it's for, whose agents alone it can see.
    J handle(const J &, bool relayed = false);
    // Deletes a user's agents, with their chats, routines and runs.
    void forget(const string &user);
    // How many agents each user has, by user ID.
    J totals();
    void stop();
    size_t concurrency() const {
        return limit;
    }
    size_t retained() const {
        return history;
    }
};
} // namespace mc
