#include "mc/state.hpp"
#include <algorithm>
#include <set>
#include <sqlite3.h>
namespace mc {
namespace {
// Earlier versions kept each user's raw ID in "users". Nothing reads it, so this version
// drops those rows wherever they come from. The kind stays so older peers' events and
// copies are still accepted.
const std::set<string> kinds = {
    "applications",   "users",      "conversations", "responses",       "items",
    "memories",       "summaries",  "model_aliases", "video_jobs",      "agents",
    "agent_routines", "agent_runs", "mcp_servers",   "scaling_policies"};
string table(const string &kind) {
    require(kinds.contains(kind), "Unknown collection");
    return kind;
}
J op(string k, string t, J v, string parent = "") {
    return {{"kind", k}, {"tenant", t}, {"id", v.at("id")}, {"parent", parent}, {"data", v}};
}
// The files behind the images in a stored message, or in a stored response's own input.
std::set<string> image_files(const J &record) {
    std::set<string> files;
    auto scan = [&](const J &item) {
        if (!item.is_object() || !item.contains("content") || !item["content"].is_array())
            return;
        for (auto &part : item["content"]) {
            if (!part.is_object() || part.value("type", "") != "input_image")
                continue;
            auto id = part.value("file_id", J());
            // A peer sent this. Anything but a plain hash could name a path.
            if (id.is_string() && id.get_ref<const string &>().size() == 69 &&
                id.get_ref<const string &>().starts_with("file_") &&
                id.get_ref<const string &>().find_first_not_of("0123456789abcdef", 5) ==
                    string::npos)
                files.insert(id.get_ref<const string &>().substr(5));
        }
    };
    scan(record);
    if (record.contains("turn") && record["turn"].is_array())
        for (auto &item : record["turn"])
            scan(item);
    return files;
}
J without_users(const J &ops) {
    J kept = J::array();
    for (const auto &o : ops)
        if (o.value("kind", "") != "users")
            kept.push_back(o);
    return kept;
}
} // namespace
State::Rows State::sql(const string &q, std::vector<string> args) {
    sqlite3_stmt *raw = nullptr;
    if (sqlite3_prepare_v2(db, q.c_str(), -1, &raw, nullptr) != SQLITE_OK)
        throw std::runtime_error(sqlite3_errmsg(db));
    std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> stmt(raw, sqlite3_finalize);
    int i = 0;
    for (auto &s : args)
        sqlite3_bind_text(raw, ++i, s.c_str(), s.size(), SQLITE_TRANSIENT);
    Rows result;
    for (;;) {
        int r = sqlite3_step(raw);
        if (r == SQLITE_DONE)
            return result;
        if (r != SQLITE_ROW)
            throw std::runtime_error(sqlite3_errmsg(db));
        auto &row = result.emplace_back();
        for (int c = 0; c < sqlite3_column_count(raw); c++) {
            auto v = sqlite3_column_text(raw, c);
            row.emplace_back(v ? (const char *)v : "");
        }
    }
}
State::State(const Config &c) : node(c.id) {
    if (sqlite3_open((c.dir / "state.db").c_str(), &db) != SQLITE_OK)
        throw std::runtime_error("Cannot open state database");
    sql("PRAGMA journal_mode=WAL");
    sql("PRAGMA synchronous=FULL");
    sql("PRAGMA secure_delete=ON");
    sql("CREATE TABLE IF NOT EXISTS extraction(tenant TEXT,response TEXT,job TEXT,retry INTEGER "
        "DEFAULT 0,attempts INTEGER DEFAULT 0,PRIMARY KEY(tenant,response))");
    for (auto &k : kinds) {
        sql("CREATE TABLE IF NOT EXISTS " + k +
            "(tenant TEXT,id TEXT,parent TEXT,stamp TEXT,position INTEGER,data TEXT,PRIMARY "
            "KEY(tenant,id))");
        sql("CREATE INDEX IF NOT EXISTS by_parent_" + k + " ON " + k +
            "(tenant,parent,stamp,position)");
    }
    sql("CREATE TABLE IF NOT EXISTS content_parts(tenant TEXT,item TEXT,position INTEGER,type "
        "TEXT,data TEXT,PRIMARY KEY(tenant,item,position))");
    sql("CREATE TABLE IF NOT EXISTS tool_calls(tenant TEXT,item TEXT,call_id TEXT,kind "
        "TEXT,PRIMARY KEY(tenant,item))");
    sql("CREATE TABLE IF NOT EXISTS provenance(tenant TEXT,memory TEXT,response TEXT,PRIMARY "
        "KEY(tenant,memory))");
    // When a forget or an edit last removed some memory wording, derived on every peer from
    // the changes it applies.
    sql("CREATE TABLE IF NOT EXISTS memory_removals(tenant TEXT,scope TEXT,digest TEXT,stamp "
        "TEXT,PRIMARY KEY(tenant,scope,digest))");
    // The image files each stored message uses, derived on every peer from the rows it
    // stores. An earlier version may already have received such rows from a newer peer.
    bool derive =
        sql("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachment_uses'").empty();
    sql("CREATE TABLE IF NOT EXISTS attachment_uses(folder TEXT,file TEXT,kind TEXT,id "
        "TEXT,PRIMARY "
        "KEY(folder,file,kind,id))");
    sql("CREATE INDEX IF NOT EXISTS attachment_uses_by_record ON attachment_uses(folder,kind,id)");
    if (derive)
        for (string k : {"items", "responses"})
            for (auto &r :
                 sql("SELECT tenant,id,data FROM " + k + " WHERE data LIKE '%\"input_image\"%'"))
                note_images(k, r[0], r[1], J::parse(r[2]));
    sql("CREATE TABLE IF NOT EXISTS tombstones(kind TEXT,tenant TEXT,id TEXT,PRIMARY "
        "KEY(kind,tenant,id))");
    sql("CREATE TABLE IF NOT EXISTS events(origin TEXT,seq INTEGER,clock INTEGER,ops TEXT,PRIMARY "
        "KEY(origin,seq))");
    sql("CREATE INDEX IF NOT EXISTS events_by_clock ON events(origin,clock)");
    sql("CREATE TABLE IF NOT EXISTS replication(origin TEXT PRIMARY KEY,seq INTEGER NOT NULL,base "
        "INTEGER NOT NULL DEFAULT 0)");
    sql("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value INTEGER)");
    // Earlier versions derived the heads from the event log. Catch up with any
    // events such a version wrote to this database.
    sql("INSERT INTO replication(origin,seq) SELECT origin,max(seq) FROM events WHERE true GROUP "
        "BY origin ON CONFLICT(origin) DO UPDATE SET seq=max(seq,excluded.seq)");
    for (auto &r : sql("SELECT origin,seq,base FROM replication")) {
        heads[r[0]] = std::stoll(r[1]);
        bases[r[0]] = std::stoll(r[2]);
    }
    clock = std::stoll(sql("SELECT max(coalesce((SELECT value FROM meta WHERE key='clock'),0),"
                           "coalesce((SELECT max(clock) FROM events),0))")[0][0]);
    forget_user_ids();
    // Earlier versions named extracted memories by their wording alone, so their forgets
    // left only that name. It still blocks anything said before this version started.
    sql("INSERT OR IGNORE INTO meta VALUES('memory_relearn_since',?)", {std::to_string(clock)});
}
// Once per database, erase the raw user IDs earlier versions stored, including those in
// the event log. secure_delete overwrites the freed space, and the checkpoint empties the
// write-ahead log of older copies.
void State::forget_user_ids() {
    if (!sql("SELECT 1 FROM meta WHERE key='users_forgotten'").empty())
        return;
    sql("BEGIN IMMEDIATE");
    try {
        sql("DELETE FROM users");
        sql("DELETE FROM tombstones WHERE kind='users'");
        // Match loosely, then rewrite only the events that held a user row.
        for (auto &r : sql("SELECT origin,seq,ops FROM events WHERE ops LIKE '%\"users\"%'")) {
            auto ops = J::parse(r[2]), kept = without_users(ops);
            if (kept.size() != ops.size())
                sql("UPDATE events SET ops=? WHERE origin=? AND seq=?", {kept.dump(), r[0], r[1]});
        }
        sql("INSERT INTO meta VALUES('users_forgotten',1)");
        sql("COMMIT");
    } catch (...) {
        sql("ROLLBACK");
        throw;
    }
    sql("PRAGMA wal_checkpoint(TRUNCATE)");
}
State::~State() {
    sqlite3_close(db);
}
J State::get(string k, string t, string id, bool required) {
    std::lock_guard l(mu);
    auto rows = sql("SELECT data FROM " + table(k) + " WHERE tenant=? AND id=?", {t, id});
    if (rows.empty()) {
        require(!required, "Object not found", "not_found", 404);
        return nullptr;
    }
    return J::parse(rows.front()[0]);
}
J State::list(string k, string t, string p) {
    std::lock_guard l(mu);
    J out = J::array();
    auto rows = sql("SELECT data FROM " + table(k) +
                        " WHERE tenant=? AND (?='' OR parent=?) ORDER BY stamp,position,id",
                    {t, p, p});
    for (auto &r : rows)
        out.push_back(J::parse(r[0]));
    return out;
}
J State::recent(string k, string t, size_t limit) {
    std::lock_guard l(mu);
    J out = J::array();
    for (auto &r :
         sql("SELECT data FROM " + table(k) +
                 " WHERE tenant=? AND parent='' ORDER BY stamp DESC,position DESC,id DESC "
                 "LIMIT " +
                 std::to_string(limit),
             {t}))
        out.push_back(J::parse(r[0]));
    return out;
}
J State::versions() {
    std::lock_guard l(mu);
    J v = J::object();
    for (auto &[origin, seq] : heads)
        v[origin] = seq;
    return v;
}
bool State::behind(const J &v) {
    std::lock_guard l(mu);
    for (auto &[origin, base] : bases)
        if (base > 0 && v.value(origin, int64_t(0)) < base)
            return true;
    return false;
}
J State::since(const J &v) {
    std::lock_guard l(mu);
    J result = J::array();
    size_t bytes = 0;
    for (auto &[origin, _] : heads) {
        auto start = v.value(origin, int64_t(0));
        if (start < bases[origin])
            continue;
        for (auto &r :
             sql("SELECT seq,clock,ops FROM events WHERE origin=? AND seq>? ORDER BY seq LIMIT 32",
                 {origin, std::to_string(start)})) {
            result.push_back({{"origin", origin},
                              {"seq", std::stoll(r[0])},
                              {"clock", std::stoll(r[1])},
                              {"ops", J::parse(r[2])}});
            bytes += r[2].size();
            if (bytes > 4000000)
                return result;
        }
    }
    return result;
}
// Applies one row change. A newer stamp wins, and a deletion is final.
// Records when a forget or an edit removes a memory's wording, so a statement made before
// then can't teach it again.
void State::note_removal(const string &t, const string &id, const J &next, const string &stamp) {
    auto rows = sql("SELECT parent,stamp,data FROM memories WHERE tenant=? AND id=?", {t, id});
    if (rows.empty())
        return;
    string content = J::parse(rows[0][2]).value("content", "");
    if (!next.is_null() && (rows[0][1] >= stamp || next.value("content", "") == content))
        return;
    sql("INSERT INTO memory_removals VALUES(?,?,?,?) ON CONFLICT(tenant,scope,digest) DO UPDATE "
        "SET stamp=max(stamp,excluded.stamp)",
        {t, rows[0][0], sha(content), stamp});
}
void State::note_images(const string &k, const string &t, const string &id, const J &v) {
    auto folder = sha(t);
    sql("DELETE FROM attachment_uses WHERE folder=? AND kind=? AND id=?", {folder, k, id});
    bool changed = sqlite3_changes(db) > 0;
    if (!v.is_null())
        for (auto &file : image_files(v)) {
            sql("INSERT INTO attachment_uses VALUES(?,?,?,?)", {folder, file, k, id});
            changed = true;
        }
    if (changed)
        ++image_changes;
}
std::vector<std::pair<string, string>> State::attachments() {
    std::lock_guard l(mu);
    std::vector<std::pair<string, string>> out;
    for (auto &r : sql("SELECT DISTINCT folder,file FROM attachment_uses"))
        out.emplace_back(r[0], r[1]);
    return out;
}
bool State::uses_attachment(const string &folder, const string &file) {
    std::lock_guard l(mu);
    return !sql("SELECT 1 FROM attachment_uses WHERE folder=? AND file=? LIMIT 1", {folder, file})
                .empty();
}
void State::store(const J &o, const string &stamp, int64_t &position) {
    string k = table(o.at("kind")), t = o.at("tenant"), id = o.at("id");
    if (k == "users")
        return;
    auto &v = o.at("data");
    if (k == "memories")
        note_removal(t, id, v, stamp);
    if (v.is_null()) {
        sql("INSERT OR IGNORE INTO tombstones VALUES(?,?,?)", {k, t, id});
        sql("DELETE FROM " + k + " WHERE tenant=? AND id=?", {t, id});
        if (k == "items" || k == "responses")
            note_images(k, t, id, nullptr);
        if (k == "items") {
            sql("DELETE FROM content_parts WHERE tenant=? AND item=?", {t, id});
            sql("DELETE FROM tool_calls WHERE tenant=? AND item=?", {t, id});
        }
        if (k == "responses") {
            sql("DELETE FROM extraction WHERE tenant=? AND response=?", {t, id});
            sql("DELETE FROM summaries WHERE tenant=? AND parent=?", {t, id});
        }
        if (k == "memories")
            sql("DELETE FROM provenance WHERE tenant=? AND memory=?", {t, id});
        if (k == "conversations")
            sql("DELETE FROM summaries WHERE tenant=? AND parent=?", {t, id});
        return;
    }
    if (!sql("SELECT 1 FROM tombstones WHERE kind=? AND tenant=? AND id=?", {k, t, id}).empty())
        return;
    sql("INSERT INTO " + k +
            " VALUES(?,?,?,?,?,?) ON CONFLICT(tenant,id) DO UPDATE SET "
            "data=excluded.data,stamp=excluded.stamp,parent=excluded.parent WHERE "
            "excluded.stamp>stamp",
        {t, id, o.at("parent"), stamp, std::to_string(position++), v.dump()});
    if (!sqlite3_changes(db))
        return;
    if (k == "items" || k == "responses")
        note_images(k, t, id, v);
    if (k == "items") {
        int part = 0;
        if (v.contains("content") && v["content"].is_array())
            for (auto &a : v["content"])
                sql("INSERT OR REPLACE INTO content_parts VALUES(?,?,?,?,?)",
                    {t, id, std::to_string(part++), a.at("type"), a.dump()});
        if (v.contains("call_id"))
            sql("INSERT OR REPLACE INTO tool_calls VALUES(?,?,?,?)",
                {t, id, v.at("call_id"), v.at("type")});
    }
    if (k == "memories" && v.contains("source"))
        sql("INSERT OR REPLACE INTO provenance VALUES(?,?,?)", {t, id, v.at("source")});
}
// Persists the logical clock inside the caller's transaction. Pruned events
// cannot restore it, and new stamps must stay above every stamp seen.
void State::advance(int64_t ts) {
    if (ts > clock)
        sql("INSERT INTO meta VALUES('clock',?) ON CONFLICT(key) DO UPDATE SET "
            "value=max(value,excluded.value)",
            {std::to_string(ts)});
}
// Every event is one indivisible mutation. A turn has one stamp and ordered item positions.
void State::apply(const J &e, const J &job, const J *completed) {
    string origin = e.at("origin");
    int64_t seq = e.at("seq"), ts = e.at("clock");
    auto known = heads.find(origin);
    auto head = known == heads.end() ? 0 : known->second;
    if (seq <= head)
        return;
    require(seq == head + 1, "Replication gap", "replication_gap", 409);
    auto stamp = std::to_string(ts) + "-" + origin;
    sql("BEGIN IMMEDIATE");
    try {
        // An older peer may still send user rows. The log keeps the event without them.
        sql("INSERT INTO events VALUES(?,?,?,?)",
            {origin, std::to_string(seq), std::to_string(ts), without_users(e.at("ops")).dump()});
        sql("INSERT INTO replication(origin,seq) VALUES(?,?) ON CONFLICT(origin) DO UPDATE SET "
            "seq=excluded.seq",
            {origin, std::to_string(seq)});
        advance(ts);
        int64_t pos = 0;
        for (auto &o : e.at("ops"))
            store(o, stamp, pos);
        // Only the originating peer extracts. Replicas receive the resulting memories.
        if (!job.is_null()) {
            // A retried extraction may finish after a later correction on another peer.
            auto queued = job;
            queued["source_stamp"] = stamp;
            sql("INSERT INTO extraction(tenant,response,job) VALUES(?,?,?)",
                {job.at("tenant"), job.at("response"), queued.dump()});
        }
        if (completed)
            sql("DELETE FROM extraction WHERE tenant=? AND response=?",
                {completed->at("tenant"), completed->at("response")});
        sql("COMMIT");
    } catch (...) {
        sql("ROLLBACK");
        throw;
    }
    heads[origin] = seq;
    clock = std::max(clock, ts);
}
void State::merge(const J &events) {
    std::lock_guard l(mu);
    for (auto &e : events)
        apply(e);
}
// Pages walk every collection, then the tombstones, in key order. Rows written
// while a copy is in progress may or may not be included. Replication from the
// versions of the first page repeats those changes, and stamps make that idempotent.
J State::export_rows(const J &cursor) {
    std::lock_guard l(mu);
    static const auto tables = [] {
        std::vector<string> names(kinds.begin(), kinds.end());
        names.push_back("tombstones");
        return names;
    }();
    size_t index = cursor.is_null() ? 0 : cursor.at("table").get<size_t>();
    J after = cursor.is_null() ? J(nullptr) : cursor.at("after");
    J rows = J::array();
    size_t bytes = 0;
    for (; index < tables.size(); index++, after = nullptr) {
        bool tomb = tables[index] == "tombstones";
        string k = tomb ? "" : table(tables[index]);
        for (;;) {
            string q = tomb ? "SELECT kind,tenant,id FROM tombstones"
                            : "SELECT tenant,id,parent,stamp,position,data FROM " + k;
            std::vector<string> args;
            if (!after.is_null()) {
                q += tomb ? " WHERE (kind,tenant,id)>(?,?,?)" : " WHERE (tenant,id)>(?,?)";
                for (auto &a : after)
                    args.push_back(a);
            }
            q += tomb ? " ORDER BY kind,tenant,id LIMIT 256" : " ORDER BY tenant,id LIMIT 256";
            auto found = sql(q, args);
            for (auto &r : found) {
                if (tomb) {
                    rows.push_back(
                        {{"kind", r[0]}, {"tenant", r[1]}, {"id", r[2]}, {"data", nullptr}});
                    after = J::array({r[0], r[1], r[2]});
                    bytes += r[1].size() + r[2].size() + 64;
                } else {
                    rows.push_back({{"kind", k},
                                    {"tenant", r[0]},
                                    {"id", r[1]},
                                    {"parent", r[2]},
                                    {"stamp", r[3]},
                                    {"position", r[4].empty() ? 0 : std::stoll(r[4])},
                                    {"data", J::parse(r[5])}});
                    after = J::array({r[0], r[1]});
                    bytes += r[5].size() + 128;
                }
                if (bytes > 4000000)
                    return {{"rows", std::move(rows)},
                            {"next", {{"table", index}, {"after", after}}},
                            {"versions", versions()},
                            {"clock", clock}};
            }
            if (found.size() < 256)
                break;
        }
    }
    return {
        {"rows", std::move(rows)}, {"next", nullptr}, {"versions", versions()}, {"clock", clock}};
}
void State::import_rows(const J &rows) {
    std::lock_guard l(mu);
    int64_t newest = clock;
    sql("BEGIN IMMEDIATE");
    try {
        for (auto &row : rows) {
            string stamp = row.value("stamp", "");
            int64_t position = row.value("position", int64_t(0));
            if (!row.at("data").is_null()) {
                require(!stamp.empty(), "Invalid copied row");
                newest = std::max<int64_t>(newest, std::stoll(stamp));
            }
            store(row, stamp, position);
        }
        advance(newest);
        sql("COMMIT");
    } catch (...) {
        sql("ROLLBACK");
        throw;
    }
    clock = newest;
}
void State::adopt(const J &v, int64_t newest) {
    std::lock_guard l(mu);
    std::vector<std::pair<string, int64_t>> moved;
    sql("BEGIN IMMEDIATE");
    try {
        for (auto &[origin, n] : v.items()) {
            int64_t seq = n;
            auto known = heads.find(origin);
            if (known != heads.end() && seq <= known->second)
                continue;
            // The copy covers everything through seq. This store cannot serve those events.
            auto text = std::to_string(seq);
            sql("INSERT INTO replication VALUES(?,?,?) ON CONFLICT(origin) DO UPDATE SET "
                "seq=excluded.seq,base=excluded.base",
                {origin, text, text});
            sql("DELETE FROM events WHERE origin=? AND seq<=?", {origin, text});
            moved.emplace_back(origin, seq);
        }
        advance(newest);
        sql("COMMIT");
    } catch (...) {
        sql("ROLLBACK");
        throw;
    }
    for (auto &[origin, seq] : moved)
        heads[origin] = bases[origin] = seq;
    clock = std::max(clock, newest);
}
int64_t State::prune(const J &acknowledged, int64_t settled, int64_t expired) {
    std::lock_guard l(mu);
    int64_t removed = 0;
    for (auto &[origin, head] : heads) {
        // Within one origin, sequence numbers and clocks increase together.
        auto last_before = [&](int64_t limit) -> int64_t {
            auto r = sql("SELECT seq FROM events WHERE origin=? AND clock<? ORDER BY clock DESC "
                         "LIMIT 1",
                         {origin, std::to_string(limit)});
            return r.empty() ? 0 : std::stoll(r[0][0]);
        };
        auto &base = bases[origin];
        auto held = acknowledged.value(origin, int64_t(0));
        int64_t cut = std::max(std::min(last_before(settled), held), last_before(expired));
        // Keep the newest event, so an older daemon version can still find the head.
        // Delete in batches so other work is not blocked for long.
        cut = std::min({cut, head - 1, base + 20000});
        if (cut <= base)
            continue;
        auto text = std::to_string(cut);
        sql("BEGIN IMMEDIATE");
        try {
            sql("DELETE FROM events WHERE origin=? AND seq<=?", {origin, text});
            removed += sqlite3_changes(db);
            sql("UPDATE replication SET base=? WHERE origin=?", {text, origin});
            sql("COMMIT");
        } catch (...) {
            sql("ROLLBACK");
            throw;
        }
        base = cut;
    }
    return removed;
}
void State::write(J ops, J job, const J *completed) {
    std::lock_guard l(mu);
    auto known = heads.find(node);
    auto seq = (known == heads.end() ? 0 : known->second) + 1;
    auto ts = std::max(now() * 1000, clock + 1);
    apply({{"origin", node}, {"seq", seq}, {"clock", ts}, {"ops", ops}}, job, completed);
}
J State::put(string k, string t, J v, string p) {
    write(J::array({op(k, t, v, p)}));
    return v;
}
void State::start_routine(const string &agent, const J &routine, const J &run) {
    write(J::array({op("agent_routines", agent, routine), op("agent_runs", agent, run)}));
}
// The deletion isn't replicated. Each daemon applies its own limit to its copy, and a
// finished run receives no further writes that could bring it back.
size_t State::trim_runs(const string &t, size_t keep) {
    std::lock_guard l(mu);
    std::vector<string> stale;
    for (auto &r : sql("SELECT id,data FROM agent_runs WHERE tenant=? AND parent='' ORDER BY "
                       "stamp DESC,position DESC,id DESC LIMIT -1 OFFSET " +
                           std::to_string(keep),
                       {t})) {
        auto run = J::parse(r[1], nullptr, false);
        if (!run.is_object() || run.value("status", "") != "running")
            stale.push_back(r[0]);
    }
    if (stale.empty())
        return 0;
    sql("BEGIN IMMEDIATE");
    try {
        for (auto &id : stale)
            sql("DELETE FROM agent_runs WHERE tenant=? AND id=?", {t, id});
        sql("COMMIT");
    } catch (...) {
        sql("ROLLBACK");
        throw;
    }
    return stale.size();
}
void State::erase(string k, string t, string id) {
    std::lock_guard l(mu);
    get(k, t, id);
    auto o = op(k, t, {{"id", id}});
    o["data"] = nullptr;
    write(J::array({o}));
}
J State::activity(const string &t) {
    std::lock_guard l(mu);
    J out = J::object();
    // A stamp starts with its time in microseconds.
    for (auto &r : sql("SELECT parent,max(stamp) FROM items WHERE tenant=? AND parent<>'' GROUP BY "
                       "parent",
                       {t}))
        out[r[0]] = std::stoll(r[1]) / 1000;
    return out;
}
void State::forget_chat(const string &t, const string &cid) {
    std::lock_guard l(mu);
    get("conversations", t, cid);
    J ops = J::array();
    // The conversation last, so a peer never applies part of this: one event is one change.
    for (string k : {"items", "responses", "memories"})
        for (auto &r : sql("SELECT id FROM " + k + " WHERE tenant=? AND parent=?", {t, cid}))
            ops.push_back(
                {{"kind", k}, {"tenant", t}, {"id", r[0]}, {"parent", cid}, {"data", nullptr}});
    ops.push_back(
        {{"kind", "conversations"}, {"tenant", t}, {"id", cid}, {"parent", ""}, {"data", nullptr}});
    write(ops);
}
void State::forget_tenant(const string &t) {
    std::lock_guard l(mu);
    J ops = J::array();
    auto flush = [&] {
        if (!ops.empty())
            write(std::exchange(ops, J::array()));
    };
    // Conversations last, so an interrupted deletion can be asked for again.
    for (string k : {"items", "responses", "memories", "summaries", "video_jobs", "agent_routines",
                     "agent_runs", "conversations"})
        for (auto &r : sql("SELECT id,parent FROM " + k + " WHERE tenant=?", {t})) {
            ops.push_back(
                {{"kind", k}, {"tenant", t}, {"id", r[0]}, {"parent", r[1]}, {"data", nullptr}});
            if (ops.size() >= 500)
                flush();
        }
    flush();
}
J State::totals(const string &kind) {
    std::lock_guard l(mu);
    J out = J::object();
    for (auto &r : sql("SELECT tenant,count(*) FROM " + table(kind) + " GROUP BY tenant"))
        out[r[0]] = std::stoll(r[1]);
    return out;
}
J State::users() {
    auto rows = list("applications", user_records);
    // A list comes in the order of the latest changes. The first user must stay the first.
    std::sort(rows.begin(), rows.end(), [](const J &a, const J &b) {
        return std::pair(a.at("created_at").get<int64_t>(), a.at("id").get<string>()) <
               std::pair(b.at("created_at").get<int64_t>(), b.at("id").get<string>());
    });
    return rows;
}
void State::append(string t, string cid, J items, J response, J turn, string parent, J job,
                   J background, string memory_conversation) {
    std::lock_guard l(mu);
    J ops = J::array();
    if (!cid.empty()) {
        get("conversations", t, cid);
        for (auto &v : items)
            ops.push_back(op("items", t, v, cid));
    }
    if (!response.is_null()) {
        J record = {{"id", response.at("id")},
                    {"response", response},
                    {"turn", turn},
                    {"cid", cid},
                    {"background", std::move(background)}};
        if (!parent.empty())
            record["parent"] = std::move(parent);
        if (!memory_conversation.empty())
            record["memory_conversation"] = std::move(memory_conversation);
        ops.push_back(op("responses", t, record, cid));
    }
    if (!ops.empty())
        write(ops, job);
}
J State::lineage(string t, string id, bool output) {
    std::lock_guard l(mu);
    std::vector<J> chain;
    J ids = J::array(), items = J::array();
    for (string at = id;;) {
        auto rows = sql("SELECT stamp,data FROM responses WHERE tenant=? AND id=?", {t, at});
        require(!rows.empty() || at != id, "Object not found", "not_found", 404);
        require(!rows.empty(),
                "An earlier response in this chain was deleted, so the chain can't be replayed",
                "chain_broken", 409);
        auto record = J::parse(rows[0][1]);
        ids.push_back(at);
        if (!record.contains("turn")) {
            // Responses stored by older versions hold their complete input.
            items = record.at("input");
            chain.push_back(std::move(record));
            break;
        }
        string parent = record.value("parent", ""), cid = record.value("cid", "");
        chain.push_back(std::move(record));
        if (!parent.empty()) {
            at = parent;
            continue;
        }
        // A conversation turn saw the conversation's earlier items. Items written with the
        // response share its stamp. Items deleted since then are not replayed.
        if (!cid.empty())
            for (auto &row : sql("SELECT data FROM items WHERE tenant=? AND parent=? AND stamp<? "
                                 "ORDER BY stamp,position,id",
                                 {t, cid, rows[0][0]}))
                items.push_back(J::parse(row[0]));
        break;
    }
    for (size_t i = chain.size(); i-- > 0;) {
        auto &record = chain[i];
        if (record.contains("turn"))
            for (auto &item : record.at("turn"))
                items.push_back(item);
        if (i > 0 || output)
            for (auto &item : record.at("response").at("output"))
                items.push_back(item);
    }
    return {{"items", std::move(items)}, {"ids", std::move(ids)}};
}
J State::branch(string t, string cid, string through, string label) {
    std::lock_guard l(mu);
    auto parent = get("conversations", t, cid);
    require(!label.empty() && label.size() <= 512, "Invalid branch title");
    auto id = random_id("conv_");
    J child = {{"id", id},
               {"object", "conversation"},
               {"created_at", now() / 1000},
               {"memory_scope", parent.value("memory_scope", "global")},
               {"metadata", {{"label", label}, {"branched_from", cid}, {"through", through}}}};
    J ops = J::array({op("conversations", t, child)});
    for (auto item : list("items", t, cid)) {
        bool last = item.at("id") == through;
        string type = item.at("type");
        if (last)
            require(type == "message" && item.value("role", "") == "assistant" &&
                        item.value("status", "completed") == "completed",
                    "Choose a completed assistant message");
        // Preserve tool call_id links, but allocate new item identities for independent deletion.
        item["id"] = random_id(type == "message"         ? "msg_"
                               : type == "reasoning"     ? "rs_"
                               : type == "function_call" ? "fc_"
                                                         : "fco_");
        ops.push_back(op("items", t, item, id));
        if (last) {
            write(ops);
            return child;
        }
    }
    require(false, "Unknown branch point", "not_found", 404);
    return nullptr;
}
J State::claim_job() {
    std::lock_guard l(mu);
    // At most claimed.size() eligible rows can already be in flight.
    auto rows = sql("SELECT tenant,response FROM extraction WHERE retry<=? ORDER BY rowid LIMIT ?",
                    {std::to_string(now()), std::to_string(claimed.size() + 1)});
    for (const auto &row : rows) {
        auto key = std::make_pair(row[0], row[1]);
        if (claimed.contains(key))
            continue;
        auto job = J::parse(
            sql("SELECT job FROM extraction WHERE tenant=? AND response=?", row).at(0).at(0));
        claimed.insert(std::move(key));
        return job;
    }
    return nullptr;
}
int State::extracting() {
    std::lock_guard l(mu);
    return static_cast<int>(claimed.size());
}
void State::finish_job(const J &job, Outcome outcome, const J &records) {
    std::lock_guard l(mu);
    string t = job.at("tenant"), rid = job.at("response");
    claimed.erase({t, rid});
    if (outcome == Outcome::Busy) {
        // A full scheduler is not a failed inference. Let other models make progress.
        sql("UPDATE extraction SET retry=? WHERE tenant=? AND response=?",
            {std::to_string(now() + 250), t, rid});
        return;
    }
    if (outcome == Outcome::Retry) {
        sql("UPDATE extraction SET retry=?+min(60000,1000*(1 << "
            "min(attempts,6))),attempts=attempts+1 WHERE tenant=? AND response=?",
            {std::to_string(now()), t, rid});
        return;
    }
    // Revalidate after inference. A concurrent delete, edit or duplicate completion wins.
    if (sql("SELECT 1 FROM extraction WHERE tenant=? AND response=?", {t, rid}).empty())
        return;
    J ops = J::array();
    std::set<string> seen;
    auto forgotten = [&](const string &id) {
        return !sql("SELECT 1 FROM tombstones WHERE kind='memories' AND tenant=? AND id=?", {t, id})
                    .empty();
    };
    auto since = sql("SELECT value FROM meta WHERE key='memory_relearn_since'");
    string relearn = since.empty() ? "" : since[0][0];
    for (const auto &record : records) {
        string id = record.at("id"), scope = record.at("conversation");
        string content = record.at("content"), stated = record.value("source_stamp", "");
        if (!seen.insert(id).second || !get("memories", t, id, false).is_null() || forgotten(id))
            continue;
        if (!scope.empty() && get("conversations", t, scope, false).is_null())
            continue;
        // Nothing said before a forget or an edit removed this wording can bring it back.
        auto removed = sql("SELECT stamp FROM memory_removals WHERE tenant=? AND scope=? AND "
                           "digest=?",
                           {t, scope, sha(content)});
        if (!removed.empty() && removed[0][0] >= stated)
            continue;
        if (stated < relearn && forgotten("mem_" + sha(scope + "|" + content).substr(0, 32)))
            continue;
        // A fact stated again moves its earlier copy to the front. The copy keeps its ID, so
        // branches that saw it still do.
        J again;
        string previous;
        for (auto &row :
             sql("SELECT stamp,data FROM memories WHERE tenant=? AND parent=?", {t, scope})) {
            auto m = J::parse(row[1]);
            if (m.value("content", "") == content) {
                previous = m.value("source_stamp", row[0]);
                again = std::move(m);
                break;
            }
        }
        if (again.is_null()) {
            ops.push_back(op("memories", t, record, scope));
            continue;
        }
        if (previous >= stated || !seen.insert(again.at("id")).second)
            continue;
        again["source_stamp"] = stated;
        if (again.value("source", "") != "manual") {
            again["source"] = record.at("source");
            again["source_conversation"] = record.at("source_conversation");
        }
        ops.push_back(op("memories", t, again, scope));
    }
    if (ops.empty())
        sql("DELETE FROM extraction WHERE tenant=? AND response=?", {t, rid});
    else
        write(std::move(ops), nullptr, &job);
}
int State::backlog() {
    std::lock_guard l(mu);
    return std::stoi(sql("SELECT count(*) FROM extraction")[0][0]);
}
J State::extraction_status(const string &tenant) {
    std::lock_guard l(mu);
    auto rows = sql("SELECT count(*),count(CASE WHEN attempts>0 THEN 1 END) "
                    "FROM extraction WHERE tenant=?",
                    {tenant});
    return {{"pending", std::stoi(rows[0][0])}, {"retrying", std::stoi(rows[0][1])}};
}
J State::snapshot(string t, string cid) {
    std::lock_guard l(mu);
    get("conversations", t, cid);
    auto items = list("items", t, cid);
    auto s = get("summaries", t, cid, false);
    if (!s.is_null()) {
        size_t n = s.at("count");
        if (n > items.size() ||
            sha(J(items.begin(), items.begin() + n).dump()) != s.at("digest").get<string>())
            s = nullptr;
    }
    return {{"items", items}, {"summary", s}};
}
J State::memories(string t, string cid, bool include_global) {
    Rows rows;
    {
        std::lock_guard l(mu);
        rows = sql("SELECT stamp,data FROM memories WHERE tenant=? AND (parent=? OR (parent='' "
                   "AND ?='1')) "
                   "ORDER BY stamp,position,id",
                   {t, cid, include_global ? "1" : "0"});
    }
    // Keep the same stable order on every peer, including old records without a source stamp.
    std::multimap<string, J> ordered;
    for (const auto &row : rows) {
        auto memory = J::parse(row[1]);
        auto stamp = memory.value("source_stamp", row[0]);
        ordered.emplace(std::move(stamp), std::move(memory));
    }
    J out = J::array();
    for (auto &[_, record] : ordered)
        out.push_back(std::move(record));
    return out;
}
J State::issue(const string &name, bool manage, string token, J limits, const string &user) {
    require(!name.empty() && name.size() <= 128, "Invalid application name");
    if (token.empty())
        token = random_id("mc_", 32);
    J a = {{"id", sha(token)}, {"name", name}, {"state", manage}};
    if (!limits.empty())
        a["limits"] = std::move(limits);
    if (!user.empty())
        a["user"] = user;
    put("applications", "", a);
    a["key"] = token;
    return a;
}
J State::limit(const string &id, J limits) {
    auto app = get("applications", "", id, false);
    require(!app.is_null(), "Unknown application", "not_found", 404);
    if (limits.empty())
        app.erase("limits");
    else
        app["limits"] = std::move(limits);
    return put("applications", "", app);
}
J State::credential(const string &key, bool manage) {
    auto app = get("applications", "", sha(key), false);
    require(!app.is_null(), "Invalid application credential", "invalid_api_key", 401);
    require(!manage || app.at("state").get<bool>(), "State scope required", "forbidden", 403);
    return app;
}
string State::lookup(const string &key, bool manage) {
    return credential(key, manage).at("id");
}
} // namespace mc
