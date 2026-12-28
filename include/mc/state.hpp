#pragma once
#include "core.hpp"
#include <map>
#include <set>
#include <utility>
#include <vector>
struct sqlite3;
namespace mc {
// Users and named endpoints are kept in collections that every version replicates, under
// tenants of their own. A new collection would stop older peers from synchronizing.
inline const string user_records = "users", endpoint_records = "endpoints";
struct State {
    explicit State(const Config &);
    ~State();
    State(const State &) = delete;
    J get(string kind, string tenant, string id, bool required = true);
    J list(string kind, string tenant, string parent = "");
    // The `limit` most recently written top-level rows, newest first.
    J recent(string kind, string tenant, size_t limit);
    J put(string kind, string tenant, J value, string parent = "");
    void start_routine(const string &agent, const J &routine, const J &run);
    // Deletes this store's copies of an agent's finished runs beyond the newest `keep`.
    // Returns the number deleted.
    size_t trim_runs(const string &agent, size_t keep);
    void erase(string kind, string tenant, string id);
    // Stores a turn. A stored response keeps only its own input items and points at the
    // response it continues, or at the conversation items written before it.
    void append(string tenant, string cid, J items, J response = nullptr, J turn = nullptr,
                string parent = "", J job = nullptr, J background = J::array(),
                string memory_conversation = "");
    // The input a stored response was given, rebuilt from its ancestors, then its output if
    // `output`. Returns {items, ids}, with response IDs from this one back to the oldest.
    J lineage(string tenant, string id, bool output);
    J branch(string tenant, string cid, string through, string label);
    enum class Outcome { Complete, Busy, Retry };
    J claim_job();
    void finish_job(const J &job, Outcome outcome, const J &records);
    int extracting();
    int backlog();
    J extraction_status(const string &tenant);
    J versions();
    // True when a peer at these versions needs events this store has already pruned.
    bool behind(const J &versions);
    J since(const J &versions);
    void merge(const J &events);
    // Copy every row to a peer that is behind the pruned history, one page at a time.
    J export_rows(const J &cursor);
    void import_rows(const J &rows);
    // After importing a copy, continue replication from the source's versions.
    void adopt(const J &versions, int64_t clock);
    // Delete events every peer has acknowledged once older than `settled`, and any
    // event older than `expired`. Clocks are in microseconds. Returns the number deleted.
    int64_t prune(const J &acknowledged, int64_t settled, int64_t expired);
    J snapshot(string tenant, string cid);
    // When each of a tenant's conversations last gained an item, in milliseconds, by ID.
    J activity(const string &tenant);
    // Deletes a conversation with its items, responses, summaries and its own memories, in
    // one write. Memories shared by every conversation stay.
    void forget_chat(const string &tenant, const string &cid);
    // Deletes everything stored for a tenant.
    void forget_tenant(const string &tenant);
    // How many records of a kind each tenant has, by tenant.
    J totals(const string &kind);
    // The people whose data is kept apart, oldest first: {id, name, space, created_at}. A
    // user's `space` is the tenant that holds their chats, memories and files.
    J users();
    // The image files that stored messages use: SHA-256 of the tenant, SHA-256 of the file.
    std::vector<std::pair<string, string>> attachments();
    bool uses_attachment(const string &folder, const string &file);
    // Rises whenever attachments() may have changed.
    uint64_t attachment_changes() const {
        return image_changes;
    }
    J memories(string tenant, string cid, bool include_global = true);
    string lookup(const string &key, bool manage);
    // The application record for a key, with its limits.
    J credential(const string &key, bool manage);
    J issue(const string &name, bool manage, string token = "", J limits = J::object(),
            const string &user = "");
    // Replaces an application's limits. An empty object removes them.
    J limit(const string &id, J limits);

  private:
    using Rows = std::vector<std::vector<string>>;
    std::recursive_mutex mu;
    sqlite3 *db = nullptr;
    // Only one daemon owns this database. Claims disappear on process exit.
    std::set<std::pair<string, string>> claimed;
    string node;
    int64_t clock = 0;
    std::atomic<uint64_t> image_changes{1};
    // Per origin: the last applied sequence number, and the highest pruned one.
    std::map<string, int64_t> heads, bases;
    Rows sql(const string &, std::vector<string> args = {});
    void write(J ops, J job = nullptr, const J *completed = nullptr);
    void apply(const J &e, const J &job = nullptr, const J *completed = nullptr);
    void store(const J &op, const string &stamp, int64_t &position);
    void advance(int64_t ts);
    void forget_user_ids();
    // Records which image files a message or a response uses, from its data.
    void note_images(const string &kind, const string &tenant, const string &id, const J &data);
    void note_removal(const string &tenant, const string &id, const J &next, const string &stamp);
};
} // namespace mc
